// <copyright file="CSharpToGSharpTranslator.Invocations.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.Translator.Loading
import CSharpConditionalExpressionSyntax = Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax
import GSharpIdentifierNameContext = GSharp.Core.CodeAnalysis.Syntax.IdentifierNameContext
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import Microsoft.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis.Syntax
import System.Text.RegularExpressions
import System.Threading

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        private let activeInvocations HashSet[InvocationExpressionSyntax] = HashSet[InvocationExpressionSyntax]()
        private let deferredReceiverAssertions Dictionary[(SemanticModel, InvocationExpressionSyntax), bool] =
        Dictionary[(SemanticModel, InvocationExpressionSyntax), bool]()
        private let byRefSuppressionFailures Dictionary[(SemanticModel, Microsoft.CodeAnalysis.SyntaxNode), string?] =
        Dictionary[(SemanticModel, Microsoft.CodeAnalysis.SyntaxNode), string?]()

        private func TranslateInvocation(invocation InvocationExpressionSyntax) GExpression? {
            if !this.activeInvocations.Add(invocation) {
                this.context.ReportUnsupported(
                    invocation,
                    "Recursive invocation lowering could not preserve evaluation order."
                )
                return this.TranslateInvocationCore(invocation)
            }
            try {
                return this.PreserveInitializedEventRefResult(invocation, this.TranslateInvocationOnce(invocation))
            } finally {
                this.activeInvocations.Remove(invocation)
            }
        }

        private func TranslateInvocationOnce(invocation InvocationExpressionSyntax) GExpression? {
            let needsReceiverSeam = this.CallRequiresDeferredReceiverAssertion(invocation)
            let needsFunctionSeam = this.RequiresFunctionArgumentSpillSeam(invocation)
            let needsHandlerOutSeam = this.CallRequiresHandlerBlockForSyntax(invocation)
            if needsFunctionSeam || needsHandlerOutSeam {
                this.PredeclareBlockCallOutVariables(invocation.ArgumentList)
            }
            if needsFunctionSeam {
                // Keep reordered operands at the call's evaluation point, not
                // ahead of a sibling expression, loop condition or null guard.
                let translated = this.TranslateWithLocalAssignmentSeam(
                    invocation,
                    () -> this.TranslateInvocationWithHandlers(
                        invocation,
                        snapshotDelegateTarget: true,
                        deferReceiverAssertion: needsReceiverSeam
                    )!!
                )
                if translated is BlockExpression block &&
                    this.IsTopLevelEntryPointCall(invocation) &&
                    block
                        .Statements
                        .OfType[LocalDeclarationStatement]()
                        .Any((s LocalDeclarationStatement) -> s.IsRefAlias || s.IsReadOnlyRefAlias) {
                    // G# top-level locals are static fields, even in a block
                    // expression. A managed reference needs a stack frame.
                    let statements = block.Statements.ToList()
                    let returnsVoid = this
                        .context
                        .GetRawCSharpExpressionType(invocation, RawRoslynTypeReason.OverloadResolution)
                        ?.SpecialType == SpecialType.System_Void
                    if let value = block.Value {
                        statements.Add(
                            if returnsVoid {
                                cast[GStatement](ExpressionStatement(value))
                            } else {
                                cast[GStatement](ReturnStatement(value))
                            }
                        )
                    }
                    return InvocationExpression(
                        ParenthesizedExpression(
                            LambdaExpression(Array.Empty[Parameter](), blockBody: BlockStatement(statements))
                        ),
                        Array.Empty[GExpression]()
                    )
                }
                return translated
            }
            return this.TranslateInvocationWithHandlers(invocation)
        }

        private func PredeclareOutVariableArgument(argument ArgumentSyntax) {
            if argument.Expression is DeclarationExpressionSyntax{
                Designation: SingleVariableDesignationSyntax designation
            } &&
                !this.state.PredeclaredOutDesignations.Contains(designation) &&
                this.context.GetDeclaredSymbol(designation) is ILocalSymbol local {
                let type = this.PromoteIfUsedAsNullable(
                    this.typeMapper.Map(
                        TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.OverloadResolution),
                        this.context,
                        argument.GetLocation()
                    ),
                    local
                )
                this.InvalidateLocalPromotedValue(local)
                if type != nil {
                    this.state.EmittedLocalTypeClauses.Add(local)
                }
                this.effectiveTypes.SetEmittedLocalStorageAcceptsNil(local, type != nil && type.IsNullable)
                this.RecordEmittedLocalNullability(local, type, nil, nil)
                (this.state.FunctionArgumentOutDeclarations ?? this.state.PendingSpillPrologue)
                    ?.Add(LocalDeclarationStatement(BindingKind.Var, this.EmittedName(local, local.Name), type))
                this.state.PredeclaredOutDesignations.Add(designation)
            }
        }

        private func PredeclareBlockCallOutVariables(argumentList BaseArgumentListSyntax?) {
            if argumentList == nil {
                return
            }
            for argument in argumentList.Arguments {
                this.PredeclareOutVariableArgument(argument)
            }
        }

        private func PredeclareTopLevelFrameOutVariables(node Microsoft.CodeAnalysis.SyntaxNode?) {
            if node == nil {
                return
            }
            for argument in node
                .DescendantNodesAndSelf(
                    descendIntoChildren: (child Microsoft.CodeAnalysis.SyntaxNode) -> !(
                        child is AnonymousFunctionExpressionSyntax || child is LocalFunctionStatementSyntax
                    )
                )
                .OfType[ArgumentSyntax]() {
                if argument.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.OutKeyword) {
                    this.PredeclareOutVariableArgument(argument)
                }
            }
        }

        private func TranslateInvocationWithHandlers(
            invocation InvocationExpressionSyntax,
            snapshotDelegateTarget bool = false,
            deferReceiverAssertion bool = false
        ) GExpression? {
            if this.TryGetCoordinatedInvocationCall(
                invocation,
                out var coordinatedArguments,
                out var coordinatedReceiver,
                out var isExtensionReceiverInArgs,
                out var nullableThisExtension,
                deferReceiverAssertion
            ) {
                return this.TranslateWithCoordinatedHandlers(
                    invocation,
                    coordinatedReceiver,
                    coordinatedArguments,
                    isExtensionReceiverInArgs,
                    nullableThisExtension,
                    () -> this.TranslateInvocationCore(
                        invocation,
                        snapshotDelegateTarget &&
                            (
                                coordinatedReceiver == nil ||
                                    !this.state.HoistedHandlerReceivers.ContainsKey(coordinatedReceiver)
                            )
                    )!!,
                    deferReceiverAssertion: deferReceiverAssertion
                )
            }
            return this.TranslateInvocationCore(invocation, snapshotDelegateTarget)
        }

        private func TranslateInvocationCore(
            invocation InvocationExpressionSyntax,
            snapshotDelegateTarget bool = false
        ) GExpression? {
            if (invocation.Expression is IdentifierNameSyntax and {Identifier: {ValueText: "nameof"}}) &&
                this.context.SemanticModel.GetConstantValue(invocation) is {HasValue: true, Value: string name} {
                return LiteralExpression.String(name)
            }
            if this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol invokedMethod {
                if invokedMethod.ContainingType.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                    invokedMethod.ContainingType.TypeArguments[0].TypeKind == TypeKind.Enum &&
                    invokedMethod.Name == "ToString" &&
                    invokedMethod.Parameters.Length == 0 &&
                    invocation.Expression is MemberAccessExpressionSyntax nullableEnum &&
                    !this.IsWithinExpressionTreeLambda(invocation) &&
                    !this.IsWithinQuotedQueryClause(invocation) {
                    // A missing value gives the empty string. No local is necessary.
                    return ParenthesizedExpression(
                        BinaryExpression(
                            ConditionalAccessExpression(
                                this.TranslateExpression(nullableEnum.Expression)!!,
                                InvocationExpression(
                                    MemberAccessExpression(ConditionalReceiverExpression(), "ToString")
                                )
                            ),
                            "??",
                            LiteralExpression.String("")
                        )
                    )
                }
                if invokedMethod.IsConditional {
                    this.ConditionalInvocations.Add(invocation)
                }
                if this.MethodMayRequireManagedReferenceArrayProjection(invokedMethod) {
                    this.effectiveTypes.GetProjectedCallable(invocation)
                }
            }
            var target GExpression?
            var typeArguments IReadOnlyList[GTypeReference]? = nil
            // Issue #2351: an extension-method call site (reduced instance
            // form, unreduced static form, or a bare sibling static call)
            // names no type, so it never flows through
            // CSharpTypeMapper.TrackShortenedNamespace (issue #2211's
            // type-import tracking). Track its declaring namespace here so an
            // import is still synthesized when the file relies on an
            // implicit/global `using` for it (e.g. `<ImplicitUsings>enable`
            // supplying `System.Linq`).
            if this
                .context
                .GetSymbolInfo(invocation)
                .Symbol is IMethodSymbol{IsExtensionMethod: true} invocationExtMethod {
                this.typeMapper.TrackExtensionMethodNamespace(invocationExtMethod)
            }
            // ADR-0169 analyzer mode: Roslyn methods whose G# counterpart is
            // not a same-shaped method (e.g. GetLocation() -> .Location).
            if this.InAnalyzerApiMode && this.TryTranslateAnalyzerInvocation(invocation, out var analyzerIdiom) {
                return analyzerIdiom
            }
            // ADR-0169 analyzer mode: the C# switch-section/label walk has no
            // direct G# counterpart (#3536).
            if this.InAnalyzerApiMode &&
                this.TryTranslateAnalyzerSwitchLabelWalk(invocation, out var analyzerSwitchWalk) {
                return analyzerSwitchWalk
            }
            if this.TryTranslateImmutableArrayToNullableArray(invocation, out var castUpToArray) {
                return castUpToArray
            }
            if this.TryTranslateObliviousSequenceMaterializer(invocation, out var narrowedSequence) {
                return narrowedSequence
            }
            if this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol recursiveLocal &&
                recursiveLocal.MethodKind == MethodKind.LocalFunction &&
                this
                    .state
                    .LiftedRecursiveLocalFunctions
                    .TryGetValue(recursiveLocal.OriginalDefinition, out var recursiveLift) {
                let recursiveArguments = this
                    .TranslateCallArguments(invocation, invocation.ArgumentList.Arguments)
                    .ToList()
                for var i = recursiveArguments.Count; i < recursiveLocal.Parameters.Length; i++ {
                    let parameter = recursiveLocal.Parameters[i]
                    let parameterType GTypeReference? = this.typeMapper.Map(
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                        this.context,
                        parameter.Locations.FirstOrDefault()
                    )
                    recursiveArguments.Add(
                        (
                            this.BuildOptionalParameterDefault(parameter, parameterType, invocation) ??
                                LiteralExpression.Null()
                        )
                    )
                }
                for capture in recursiveLift.Captures {
                    if this.state.SharedCaptureCells.TryGetValue(capture.Symbol, out var captureCell) {
                        recursiveArguments.Add(IdentifierExpression(captureCell.CellName))
                    } else {
                        let captureArgument = this.WritableSymbolStorage(capture.Symbol)
                        recursiveArguments.Add(
                            switch capture.RefKind {
                                case RefKind.Ref: cast[GExpression](UnaryExpression("&", captureArgument))
                                case RefKind.In: cast[GExpression](UnaryExpression("in ", captureArgument))
                                default: captureArgument
                            }
                        )
                    }
                }
                let recursiveOwner INamedTypeSymbol? = this.state.CurrentEmittedAggregate ??
                    recursiveLocal.ContainingType
                let recursiveTarget = this.LiftedLocalFunctionReference(
                    recursiveOwner,
                    recursiveLift.Name,
                    recursiveLift.IsStatic,
                    invocation
                )
                let recursiveTypeArguments IReadOnlyList[
                    GTypeReference
                ]? = if invocation.Expression is GenericNameSyntax recursiveGeneric {
                    this.MapTypeArguments(recursiveGeneric)
                } else {
                    default(IReadOnlyList[GTypeReference]?)
                }
                return InvocationExpression(
                    recursiveTarget,
                    recursiveArguments,
                    this.ResolveCallTypeArguments(invocation, recursiveTypeArguments)
                )
            }
            if this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol enumTryParse &&
                enumTryParse.ContainingType.SpecialType == SpecialType.System_Enum &&
                enumTryParse.Name == "TryParse" &&
                enumTryParse.IsGenericMethod &&
                invocation.Expression is MemberAccessExpressionSyntax enumMember {
                target = MemberAccessExpression(this.TranslateExpression(enumMember.Expression), "TryParse")
                typeArguments = enumTryParse
                    .TypeArguments
                    .Select((type ITypeSymbol) -> this.typeMapper.Map(type, this.context, invocation.GetLocation())!!)
                    .ToList()
                return InvocationExpression(
                    target,
                    this.TranslateCallArguments(invocation, invocation.ArgumentList.Arguments),
                    typeArguments
                )
            }
            // C# delegate/event invocation `d.Invoke(args)` / `d?.Invoke(args)` maps
            // to G#'s direct function-call form `d(args)` / `d?(args)`: G# invokes a
            // function-typed value (delegate field or event) directly and has no
            // `.Invoke` member (`.Invoke` would be GS0159). Detected via the
            // delegate's synthesized `Invoke` method (MethodKind.DelegateInvoke).
            if this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol delegateInvoke &&
                delegateInvoke.MethodKind == MethodKind.DelegateInvoke &&
                TryGetDelegateInvokeReceiver(invocation.Expression, out var invokeTarget) {
                if snapshotDelegateTarget && !(invocation.Expression is MemberBindingExpressionSyntax) {
                    invokeTarget = this.SnapshotReorderedDelegateTarget(invokeTarget, invocation)
                }
                let invokeArguments = this.TranslateCallArguments(invocation, invocation.ArgumentList.Arguments)
                return InvocationExpression(invokeTarget, invokeArguments, nil)
            }
            // Extensions emitted as static helpers — by-ref receivers, exact owned
            // signature collisions, or issue #3413 private-nested owners — use
            // positional static-helper calls.
            if invocation.Expression is MemberAccessExpressionSyntax extMember &&
                this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol extMethod &&
                extMethod.MethodKind == MethodKind.ReducedExtension &&
                this.TryGetStaticExtensionHelper(extMethod, out _, out var extName) {
                let receiverPrologue = List[GStatement]()
                let extArgs = List[GExpression]{
                    PassStaticExtensionHelperReceiver(
                        this.BridgeInExtensionReceiver(
                            extMember.Expression,
                            this.TranslateReceiverWithNullForgiveness(extMember.Expression),
                            extMethod,
                            receiverPrologue
                        ),
                        extMethod
                    )!!
                }
                extArgs.AddRange(this.TranslateCallArguments(invocation, invocation.ArgumentList.Arguments))
                let extTypeArgs IReadOnlyList[GTypeReference]? = if extMember.Name is GenericNameSyntax extGeneric {
                    this.MapTypeArguments(extGeneric)
                } else {
                    default(IReadOnlyList[GTypeReference]?)
                }
                let extOwnerType = (extMethod.ReducedFrom ?? extMethod).ContainingType
                let call = InvocationExpression(
                    MemberAccessExpression(
                        this.StaticQualifierReceiver(extOwnerType, invocation.GetLocation()),
                        extName
                    ),
                    extArgs,
                    this.ResolveCallTypeArguments(invocation, extTypeArgs)
                )
                return if receiverPrologue.Count == 0 {
                    cast[GExpression](call)
                } else {
                    cast[GExpression](BlockExpression(receiverPrologue, call))
                }
            }
            // A SOURCE-defined extension method called in STATIC (unreduced) form
            // `Owner.M<T>(recv, args)` — as opposed to the instance form
            // `recv.M<T>(args)` — must be rewritten to the G# receiver-clause call
            // `recv.M[T](args)`. cs2gs lifts source extension methods
            // of a `static class` to a top-level receiver-clause `func (recv R) M[…](…)`
            // (ADR-0115 §B.19), which gsc invokes ONLY through the receiver form; the
            // static-form call site (`JsonSerialization.FromJsonFile<T>(path)`) would
            // otherwise resolve to a non-existent static member (GS0158). The reduced
            // instance form already binds directly, so it is excluded via
            // `MethodKind.ReducedExtension`. Scoped to source-defined extensions
            // to avoid rewriting BCL static-form calls.
            if invocation.Expression is MemberAccessExpressionSyntax staticExtMember &&
                (staticExtMember.Expression is TypeSyntax or IdentifierNameSyntax or MemberAccessExpressionSyntax) &&
                this.context.SemanticModel.GetOperation(invocation) is IInvocationOperation staticExtOperation &&
                staticExtOperation.TargetMethod is IMethodSymbol staticExt &&
                staticExt.IsExtensionMethod &&
                staticExt.MethodKind != MethodKind.ReducedExtension &&
                staticExt.Parameters.Length >= 1 &&
                !(staticExt.ReducedFrom ?? staticExt).DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                !this.IsStaticExtensionHelper(staticExt) &&
                this.context.SemanticModel.GetSymbolInfo(staticExtMember.Expression).Symbol is INamedTypeSymbol &&
                TryGetExplicitExtensionReceiverArgument(
                    staticExtOperation,
                    staticExt,
                    out var staticExtReceiverArgument
                ) {
                let staticExtReceiver GExpression? = this.TranslateStaticExtensionReceiver(staticExtReceiverArgument)
                let staticExtRest = this.TranslateStaticExtensionTrailingArguments(
                    invocation,
                    cast[ArgumentSyntax](staticExtReceiverArgument!!.Syntax)
                )
                let staticExtTypeArgs IReadOnlyList[
                    GTypeReference
                ]? = if staticExtMember.Name is GenericNameSyntax staticExtGeneric {
                    this.MapTypeArguments(staticExtGeneric)
                } else {
                    default(IReadOnlyList[GTypeReference]?)
                }
                return InvocationExpression(
                    MemberAccessExpression(
                        staticExtReceiver,
                        this.EmittedName(staticExt.ReducedFrom ?? staticExt, (staticExt.ReducedFrom ?? staticExt).Name)
                    ),
                    staticExtRest,
                    this.ResolveCallTypeArguments(invocation, staticExtTypeArgs)
                )
            }
            // A SOURCE-defined extension method called through its BARE name
            // (`ApplicableState(book.Conversion)`) — the unqualified static form a
            // sibling member inside the declaring `static class` uses — must be
            // rewritten to the G# receiver-clause call `book.Conversion.ApplicableState()`
            // for the same reason as the `Owner.M(recv, args)` static form above:
            // cs2gs lifts every source extension method to a top-level
            // receiver-clause `func (recv R) M[…](…)` (ADR-0115 §B.19), which gsc
            // invokes ONLY through the receiver form. Without this the bare call
            // falls through to the sibling-static-call branch below and is qualified
            // as `EntityExtensions.ApplicableState(...)`, but the lifted extension
            // leaves no `EntityExtensions` type behind (GS0157). The reduced instance
            // form already binds directly (`MethodKind.ReducedExtension` excluded).
            if invocation.Expression is SimpleNameSyntax bareExtName &&
                (bareExtName is IdentifierNameSyntax || bareExtName is GenericNameSyntax) &&
                this.context.SemanticModel.GetOperation(invocation) is IInvocationOperation bareExtOperation &&
                bareExtOperation.TargetMethod is IMethodSymbol bareExt &&
                bareExt.IsExtensionMethod &&
                bareExt.MethodKind != MethodKind.ReducedExtension &&
                bareExt.Parameters.Length >= 1 &&
                !(bareExt.ReducedFrom ?? bareExt).DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                !this.IsStaticExtensionHelper(bareExt) &&
                TryGetExplicitExtensionReceiverArgument(bareExtOperation, bareExt, out var bareExtReceiverArgument) {
                let bareExtReceiver GExpression? = this.TranslateStaticExtensionReceiver(bareExtReceiverArgument)
                let bareExtRest = this.TranslateStaticExtensionTrailingArguments(
                    invocation,
                    cast[ArgumentSyntax](bareExtReceiverArgument!!.Syntax)
                )
                let bareExtTypeArgs IReadOnlyList[
                    GTypeReference
                ]? = if bareExtName is GenericNameSyntax bareExtGeneric {
                    this.MapTypeArguments(bareExtGeneric)
                } else {
                    default(IReadOnlyList[GTypeReference]?)
                }
                return InvocationExpression(
                    MemberAccessExpression(
                        bareExtReceiver,
                        this.EmittedName(bareExt.ReducedFrom ?? bareExt, (bareExt.ReducedFrom ?? bareExt).Name)
                    ),
                    bareExtRest,
                    this.ResolveCallTypeArguments(invocation, bareExtTypeArgs)
                )
            }
            // A generic call `Foo<T>(...)` carries its type arguments on the name;
            // lift them onto the G# bracket-type-argument form `Foo[T](...)`.
            if this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol localFunction &&
                localFunction.MethodKind == MethodKind.LocalFunction &&
                this
                    .state
                    .LiftedStaticLocalFunctions
                    .TryGetValue(localFunction.OriginalDefinition, out var liftedName) &&
                localFunction.ContainingType is {} containingType {
                let emittedOwner = this.state.CurrentEmittedAggregate ?? containingType
                target = this.LiftedLocalFunctionReference(emittedOwner, liftedName, isStatic: true, invocation)
                if invocation.Expression is GenericNameSyntax liftedGeneric {
                    typeArguments = this.MapTypeArguments(liftedGeneric)
                }
            } else if this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol groupMember &&
                groupMember.MethodKind == MethodKind.LocalFunction &&
                this.state.RecursiveLocalFunctionGroups.TryGetValue(groupMember, out var recursiveGroup) &&
                recursiveGroup.Members.Contains(groupMember, SymbolEqualityComparer.Default) {
                // Issue #3399: a call to a recursive SCC partner from inside a
                // closure body — the partner is a nullable function-typed local,
                // so pass it through a postfix null assertion (`X!!`, ADR-0069)
                // that unwraps the declared local's `nil` default.
                target = NonNullAssertionExpression(IdentifierExpression(recursiveGroup.NameOf(groupMember)))
            } else if invocation.Expression is GenericNameSyntax generic {
                let genericSymbol ISymbol? = this.context.GetSymbolInfo(invocation).Symbol
                // A `using static` generic call whose name a file-scope type
                // claims (`List[string](x)` beside `import
                // System.Collections.Generic`) would bind as that type in gsc,
                // so it keeps its owner qualifier, as the non-generic branch
                // below does. That includes a `using static` INTERFACE owner:
                // C# imports its concrete static methods, and G# spells them
                // as `shared` interface members.
                if genericSymbol is IMethodSymbol genericMethod &&
                    genericMethod.IsStatic &&
                    genericMethod.ContainingType is INamedTypeSymbol genericOwner &&
                    (
                        genericOwner.TypeKind == TypeKind.Class ||
                            genericOwner.TypeKind == TypeKind.Struct ||
                            (genericOwner.TypeKind == TypeKind.Interface && this.IsStaticUsingTarget(genericOwner))
                    ) &&
                    (
                        RequiresQualifiedImportedContextualCall(genericMethod, includeGenericPrefix: true) ||
                            (
                                this.IsStaticUsingTarget(genericOwner) &&
                                    this.typeMapper.ClaimsDocumentScopeName(
                                        this.EmittedName(genericMethod, generic.Identifier.ValueText),
                                        this.context
                                    )
                            )
                    ) {
                    target = MemberAccessExpression(
                        this.StaticQualifierReceiver(genericOwner, generic.GetLocation()),
                        this.EmittedName(genericMethod, generic.Identifier.ValueText)
                    )
                } else {
                    target = IdentifierExpression(this.EmittedName(genericSymbol, generic.Identifier.ValueText))
                }
                typeArguments = this.MapTypeArguments(generic)
            } else if invocation.Expression is MemberAccessExpressionSyntax member &&
                member.Name is GenericNameSyntax memberGeneric {
                // Issue #4287: a generic method call dereferences its receiver
                // exactly as a non-generic one does, so it takes the same
                // receiver forgiveness the ordinary member-access path applies
                // (TranslateMemberAccess), with the same exemption for an
                // extension whose `this` parameter is itself nilable. It used to
                // translate bare, which gsc accepted only because it did not
                // check calls on a `T?` receiver: `expression.FirstAncestorOrSelf[T]()`
                // on a promoted `ExpressionSyntax?` parameter.
                target = MemberAccessExpression(
                    if this.MemberBindsToNullableThisExtension(member) {
                        this.TranslateExpression(member.Expression)
                    } else {
                        this.TranslateReceiverWithNullForgiveness(member.Expression)
                    },
                    this.EmittedName(this.context.GetSymbolInfo(invocation).Symbol, memberGeneric.Identifier.ValueText)
                )
                typeArguments = this.MapTypeArguments(memberGeneric)
            } else if invocation.Expression is MemberBindingExpressionSyntax memberBinding &&
                memberBinding.Name is GenericNameSyntax memberBindingGeneric {
                // A generic call chained after a null-conditional `?.`
                // (`x?.GetChild<HdlrBox>()`) reaches here as a member-binding
                // whose name carries the type arguments. Preserve them on the
                // bracket-type-argument form so the chained call keeps `[T...]`.
                target = MemberAccessExpression(
                    ConditionalReceiverExpression(),
                    this.EmittedName(
                        this.context.GetSymbolInfo(invocation).Symbol,
                        memberBindingGeneric.Identifier.ValueText
                    )
                )
                typeArguments = this.MapTypeArguments(memberBindingGeneric)
            } else if invocation.Expression is IdentifierNameSyntax bareName &&
                this.context.GetSymbolInfo(bareName).Symbol is IMethodSymbol staticMethod &&
                staticMethod.IsStatic &&
                staticMethod.MethodKind != MethodKind.LocalFunction &&
                staticMethod.ContainingType is INamedTypeSymbol owner &&
                (
                    owner.TypeKind == TypeKind.Class ||
                        owner.TypeKind == TypeKind.Struct ||
                        (owner.TypeKind == TypeKind.Interface && this.IsStaticUsingTarget(owner))
                ) &&
                !owner.IsImplicitlyDeclared &&
                (
                    !this.IsStaticUsingTarget(owner) ||
                        RequiresQualifiedImportedContextualCall(staticMethod) ||
                        this.typeMapper.ClaimsDocumentScopeName(
                            this.EmittedName(staticMethod, staticMethod.Name),
                            this.context
                        )
                ) &&
                !SymbolEqualityComparer.Default.Equals(owner.OriginalDefinition, this.entryType?.OriginalDefinition) &&
                !this.IsBareSiblingStaticScope(owner, this.EmittedName(staticMethod, staticMethod.Name), bareName) {
                // A C# bare sibling static call (`Round(value, 2)`) carries an
                // implicit type qualifier only where the emitted body leaves the
                // owner's type scope (issue #3471) — e.g. a lifted extension
                // `func` at file scope — and must then be qualified through the
                // owning type (`Geometry.Round(value, 2)`); see ADR-0115 §B.18.
                // A bare call to a `using static` member is the exception
                // (ADR-0134): gsc brings it into scope through `import Owner`,
                // so it is left unqualified above — UNLESS its name is also
                // claimed at file scope by an imported or source type (or an
                // alias). gsc resolves that name to the type first, so a bare
                // `Project(src)` beside `import Microsoft.CodeAnalysis` binds as
                // a conversion to `Microsoft.CodeAnalysis.Project` (GS0155),
                // where C# chose the `using static` method. Such a call keeps
                // its owner qualifier (`StubTestSupport.Project(src)`), exactly
                // as a colliding sibling static does (issue #3471).
                // Issue #1886: a `static` LOCAL function is NOT a sibling type
                // member — Roslyn still reports its enclosing TYPE as
                // `ContainingType`, but cs2gs already lowers it to a local `let`
                // binding (see TranslateLocalFunction), so its call must stay a
                // bare identifier call, never `Owner.Name(...)`. Excluded above
                // via `MethodKind: not MethodKind.LocalFunction`.
                target = MemberAccessExpression(
                    this.StaticQualifierReceiver(owner, bareName.GetLocation()),
                    this.EmittedName(staticMethod, staticMethod.Name)
                )
            } else {
                target = this.TranslateExpression(invocation.Expression)
            }
            // Directly invoking a nullable delegate value needs the same receiver
            // forgiveness as `.Invoke(...)`: fields/properties retain #1594's
            // behavior, while issue #2506 adds promoted method/property/indexer
            // results such as `FindFactory()()`. Keep the decision receiver-only
            // so callable-return taint is asserted on the produced delegate value,
            // never on a method group.
            if this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol invokedMethod &&
                invokedMethod.MethodKind == MethodKind.DelegateInvoke &&
                !this.PlatformTypedImportNeedsNoBridge(invocation.Expression) &&
                (
                    this.ReceiverNeedsNullForgiveness(invocation.Expression, isDereferenceReceiver: true) ||
                        this.ReceiverIsNullableReferenceFieldOrProperty(invocation.Expression) ||
                        this.ImportedGenericTupleElementRequiresAssertion(invocation.Expression)
                ) &&
                !this.IsWithinExpressionTreeLambda(invocation.Expression) {
                target = NonNullAssertionExpression(target)
            }
            if snapshotDelegateTarget &&
                this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol snapshotMethod &&
                snapshotMethod.MethodKind == MethodKind.DelegateInvoke {
                target = this.SnapshotReorderedDelegateTarget(target, invocation)
            }
            let arguments = this.TranslateCallArguments(invocation, invocation.ArgumentList.Arguments)
            return InvocationExpression(target, arguments, this.ResolveCallTypeArguments(invocation, typeArguments))
        }

        // Issue #4321: the one type-argument decision for every call spelling. Authored
        // type arguments stay as written (MapTypeArguments already promotes them). Inferred
        // type arguments take the nullability that the result's sink needs. Without a
        // promotion they are spelled out only where gsc erasure would bind a colliding
        // sibling (#3501), through the same promotion as authored arguments.
        private func ResolveCallTypeArguments(
            invocation InvocationExpressionSyntax,
            authored IReadOnlyList[GTypeReference]?
        ) IReadOnlyList[GTypeReference]? {
            if authored != nil && authored.Count > 0 {
                return authored
            }
            return this.PromoteInferredGenericCallTypeArguments(invocation) ??
                this.ErasureCollisionTypeArguments(invocation)
        }

        // Issue #6750: the type arguments a call emits, authored or inferred. A coordinated
        // interpolated-string handler spells its method type parameters through this same
        // decision, so the handler and the call agree.
        private func EmittedCallTypeArguments(invocation InvocationExpressionSyntax) IReadOnlyList[GTypeReference]? {
            var name = invocation.Expression
            if name is MemberAccessExpressionSyntax member {
                name = member.Name
            } else if name is MemberBindingExpressionSyntax binding {
                name = binding.Name
            }
            return this.ResolveCallTypeArguments(
                invocation,
                if name is GenericNameSyntax generic { this.MapTypeArguments(generic) } else { nil }
            )
        }

        // Issue #3501 (GS0155): C# inferred a generic overload whose type
        // arguments include a same-compilation user type (e.g.
        // `builder.AddRange(fields)` selecting `AddRange<TDerived>` with
        // `TDerived = FieldSymbol`). gsc's erased inference collapses the
        // user type to `object`, letting an invariant same-name sibling win
        // and fail conversion — spell the type arguments explicitly so the
        // C#-chosen overload binds.
        private func ErasureCollisionTypeArguments(invocation InvocationExpressionSyntax) IReadOnlyList[
            GTypeReference
        ]? {
            if this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol inferredGeneric &&
                inferredGeneric.IsGenericMethod &&
                (
                    inferredGeneric.MethodKind == MethodKind.Ordinary ||
                        inferredGeneric.MethodKind == MethodKind.ReducedExtension
                ) &&
                !inferredGeneric.TypeArguments.IsDefaultOrEmpty &&
                inferredGeneric.TypeArguments.All((t ITypeSymbol) -> t.TypeKind != TypeKind.Error) &&
                inferredGeneric.TypeArguments.Any(
                    (t ITypeSymbol) -> !t.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                        (
                            t.TypeKind == TypeKind.Class ||
                                t.TypeKind == TypeKind.Struct ||
                                t.TypeKind == TypeKind.Interface
                        )
                ) &&
                HasErasureCollidingNonGenericSibling(inferredGeneric) {
                let result = List[GTypeReference](inferredGeneric.TypeArguments.Length)
                for var i = 0; i < inferredGeneric.TypeArguments.Length; i++ {
                    let typeArgument = inferredGeneric.TypeArguments[i]
                    let mapped = this.typeMapper.Map(typeArgument, this.context, invocation.GetLocation())
                    result.Add(this.PromoteObliviousTypeArgument(mapped, typeArgument, invocation, i)!!)
                }
                return result
            }
            return nil
        }

        private func TranslateStaticExtensionReceiver(receiverArgument IArgumentOperation?) GExpression? {
            let expression = (cast[ArgumentSyntax](receiverArgument!!.Syntax)).Expression
            if this.state.HoistedHandlerReceivers.TryGetValue(expression, out var hoistedReceiver) {
                return if hoistedReceiver.AssertNonNull {
                    EnsureNonNullAssertion(hoistedReceiver.Expr)
                } else {
                    hoistedReceiver.Expr
                }
            }
            var translated GExpression? = this.TranslateExpression(expression)
            translated = this.ForgiveNullableReferenceValue(
                expression,
                translated,
                TranslationContext.GetRawCSharpSymbolType(
                    receiverArgument!!.Parameter,
                    RawRoslynTypeReason.OverloadResolution
                ),
                receiverArgument!!.Parameter,
                includePromotedValue: true
            )
            var value IOperation? = receiverArgument!!.Value
            while value is IConversionOperation{IsImplicit: true} implicitConversion {
                value = implicitConversion.Operand
            }
            if value is IConditionalAccessOperation ||
                value is ICoalesceOperation ||
                value is IConditionalOperation ||
                value is IAwaitOperation ||
                value is IConversionOperation &&
                value.IsImplicit == false {
                return if translated is ParenthesizedExpression {
                    translated
                } else {
                    cast[GExpression](ParenthesizedExpression(translated))
                }
            }
            return ParenthesizeIfBareNumericLiteral(translated)
        }

        private func TranslateStaticExtensionTrailingArguments(
            invocation InvocationExpressionSyntax,
            receiverArgument ArgumentSyntax
        ) List[GExpression] {
            let translated = this.TranslateCallArguments(invocation, invocation.ArgumentList.Arguments)
            let receiverIndex = invocation.ArgumentList.Arguments.IndexOf(receiverArgument)
            if receiverIndex >= 0 && receiverIndex < translated.Count {
                translated.RemoveAt(receiverIndex)
            }
            return translated
        }

        // Resolves the receiver of a delegate/event `.Invoke(...)` call to the value
        // that G# invokes directly. `d.Invoke(...)` → `d`; the null-conditional
        // `d?.Invoke(...)` form reaches here as a member-binding whose receiver is the
        // conditional-receiver placeholder (so the enclosing `?.` renders `d?(...)`).
        private func TryGetDelegateInvokeReceiver(
            callee Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            out receiver GExpression?
        ) bool {
            switch callee {
                case member is MemberAccessExpressionSyntax when member.Name.Identifier.ValueText == "Invoke" {
                    // A nullable delegate/event receiver spelled `field.Invoke(...)`
                    // needs the same `!!` the direct-call spelling `field(...)` gets
                    // below (#1598): route through the shared receiver-forgiveness
                    // helper rather than a bare translate, or the `.Invoke` spelling
                    // bypasses the assertion and emits an unforgiven `field(...)`
                    // (GS0131).
                    receiver = this.TranslateReceiverWithNullForgiveness(member.Expression)
                    return true
                }
                case binding is MemberBindingExpressionSyntax when binding.Name.Identifier.ValueText == "Invoke" {
                    receiver = this.state.ConditionalReceiverReplacement ?? ConditionalReceiverExpression()
                    return true
                }
                default {
                    receiver = nil
                    return false
                }
            }
        }

        /// Rewrites a null-conditional call to a static-helper extension method
        /// into the
        /// ternary
        /// `if recv != nil { Owner.M(recv!!, args) } else { default(R?) }`.
        /// The `?.` member-binding form cannot bind to a static helper.
        private func TryTranslateNullConditionalStaticExtensionHelper(
            conditionalAccess ConditionalAccessExpressionSyntax,
            out result GExpression?
        ) bool {
            result = nil
            if !this.TryMatchNullConditionalStaticExtensionHelper(
                conditionalAccess,
                out var invocation,
                out var method,
                out var owner,
                out var name,
                out var helperName,
                out var chainedReceiver
            ) {
                return false
            }
            if DependsOnEnclosingConditionalReceiver(conditionalAccess.Expression) {
                this.ReportUnsupportedNestedConditionalStaticHelperChain(conditionalAccess)
                result = this.PreserveNullConditionalStaticExtensionInvocation(
                    conditionalAccess,
                    invocation,
                    helperName
                )
                return true
            }
            if method!!.ReturnsVoid {
                return false
            }
            if chainedReceiver != nil && !IsSupportedConditionalStaticHelperReceiver(chainedReceiver) {
                this.ReportUnsupportedConditionalStaticHelperChain(conditionalAccess)
                result = this.PreserveNullConditionalStaticExtensionInvocation(
                    conditionalAccess,
                    invocation,
                    helperName
                )
                return true
            }
            if this.context.GetRawCSharpExpressionType(
                conditionalAccess,
                RawRoslynTypeReason.OverloadResolution
            ) is not{} conditionalType {
                return false
            }
            this.BuildNullConditionalStaticExtensionHelper(
                conditionalAccess,
                invocation,
                method,
                this.StaticQualifierReceiver(
                    (method!!.ReducedFrom ?? method)!!.ContainingType,
                    invocation!!.GetLocation()
                ),
                name,
                helperName,
                chainedReceiver,
                out var guard_,
                out var call,
                hostLocalAssignmentSeam: true
            )
            var nullableType GTypeReference? = this.typeMapper.Map(
                conditionalType,
                this.context,
                conditionalAccess.GetLocation()
            )
            if !nullableType!!.IsNullable &&
                CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(conditionalType) {
                nullableType = MakeNullable(nullableType)
            }
            result = ParenthesizedExpression(IfExpression(guard_, call, DefaultValueExpression(nullableType)))
            return true
        }

        private func TryTranslateNullConditionalStaticExtensionHelperStatement(
            conditionalAccess ConditionalAccessExpressionSyntax,
            out result GStatement?
        ) bool {
            result = nil
            if !this.TryMatchNullConditionalStaticExtensionHelper(
                conditionalAccess,
                out var invocation,
                out var method,
                out var owner,
                out var name,
                out var helperName,
                out var chainedReceiver
            ) ||
                !method!!.ReturnsVoid {
                return false
            }
            if DependsOnEnclosingConditionalReceiver(conditionalAccess.Expression) {
                this.ReportUnsupportedNestedConditionalStaticHelperChain(conditionalAccess)
                result = ExpressionStatement(
                    this.PreserveNullConditionalStaticExtensionInvocation(conditionalAccess, invocation, helperName),
                    isVoid: true
                )
                return true
            }
            if chainedReceiver != nil && !IsSupportedConditionalStaticHelperReceiver(chainedReceiver) {
                this.ReportUnsupportedConditionalStaticHelperChain(conditionalAccess)
                result = ExpressionStatement(
                    this.PreserveNullConditionalStaticExtensionInvocation(conditionalAccess, invocation, helperName),
                    isVoid: true
                )
                return true
            }
            let localStatements = List[GStatement]()
            let replacements = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            let embedded = this.HoistAssignmentsInOrder(
                conditionalAccess.WhenNotNull,
                includeSelf: true,
                localStatements,
                replacements
            )
            var guard_ GExpression
            var call GExpression
            try {
                this.BuildNullConditionalStaticExtensionHelper(
                    conditionalAccess,
                    invocation,
                    method,
                    this.StaticQualifierReceiver(
                        (method!!.ReducedFrom ?? method)!!.ContainingType,
                        invocation!!.GetLocation()
                    ),
                    name,
                    helperName,
                    chainedReceiver,
                    out guard_,
                    out call,
                    hostLocalAssignmentSeam: false
                )
            } finally {
                this.ReleaseHoistedAssignments(embedded, replacements)
            }
            localStatements.Add(ExpressionStatement(call, isVoid: true))
            result = IfStatement(guard_, BlockStatement(localStatements))
            return true
        }

        private func TryMatchNullConditionalStaticExtensionHelper(
            conditionalAccess ConditionalAccessExpressionSyntax,
            out invocation InvocationExpressionSyntax?,
            out method IMethodSymbol?,
            out owner string?,
            out name string?,
            out helperName SimpleNameSyntax?,
            out chainedReceiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
        ) bool {
            invocation = conditionalAccess.WhenNotNull as InvocationExpressionSyntax
            method = if invocation == nil {
                default(IMethodSymbol?)
            } else {
                this.context.GetSymbolInfo(invocation).Symbol as IMethodSymbol
            }
            owner = nil
            name = nil
            helperName = nil
            chainedReceiver = nil
            // A by-reference parameter keeps no narrowing across a call (ADR-0208 R12).
            let matched = invocation
            if matched == nil || method == nil || !this.TryGetStaticExtensionHelper(method, out owner, out name) {
                return false
            }
            switch matched.Expression {
                case binding is MemberBindingExpressionSyntax {
                    helperName = binding.Name
                    return true
                }
                case member is MemberAccessExpressionSyntax {
                    helperName = member.Name
                    chainedReceiver = member.Expression
                    return true
                }
                default {
                    return false
                }
            }
        }

        private func BuildNullConditionalStaticExtensionHelper(
            conditionalAccess ConditionalAccessExpressionSyntax,
            invocation InvocationExpressionSyntax?,
            method IMethodSymbol?,
            ownerReceiver GExpression,
            name string?,
            helperName SimpleNameSyntax?,
            chainedReceiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            out $guard GExpression,
            out call GExpression,
            hostLocalAssignmentSeam bool
        ) {
            this.RecordConditionalInvocation(invocation!!)
            let translatedReceiver = this.TranslateExpression(conditionalAccess.Expression)
            let receiver GExpression? = this.CaptureReceiverOnce(
                translatedReceiver,
                conditionalAccess.Expression,
                "a conditional-access helper call here has no enclosing evaluation seam to capture its receiver once."
            )
            var helperReceiver GExpression? = if this.GuardedReceiverIsNarrowed(
                conditionalAccess.Expression,
                translatedReceiver,
                receiver
            ) {
                receiver
            } else {
                cast[GExpression](NonNullAssertionExpression(receiver))
            }
            if chainedReceiver != nil {
                helperReceiver = this.TranslateWithConditionalReceiver(chainedReceiver, helperReceiver)
            }
            let callTypeArgs IReadOnlyList[GTypeReference]? = if helperName is GenericNameSyntax generic {
                this.MapTypeArguments(generic)
            } else {
                default(IReadOnlyList[GTypeReference]?)
            }
            let receiverSyntax = chainedReceiver ?? conditionalAccess.Expression
            let rawReceiverType = this.context.GetRawCSharpExpressionType(
                receiverSyntax,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let sourceType = if chainedReceiver == nil { UnwrapNullable(rawReceiverType) } else { rawReceiverType }
            let TranslateCallWith = func(callReceiver GExpression?) GExpression {
                let prologue = List[GStatement]()
                let bridged = this.BridgeInExtensionReceiver(
                    receiverSyntax,
                    callReceiver,
                    method!!,
                    prologue,
                    sourceType,
                    forceTemporary: chainedReceiver == nil && rawReceiverType?.IsValueType == true
                )
                let callArgs = List[GExpression]{PassStaticExtensionHelperReceiver(bridged, method)!!}
                callArgs.AddRange(this.TranslateCallArguments(invocation!!, invocation!!.ArgumentList.Arguments))
                let translatedCall = InvocationExpression(
                    MemberAccessExpression(ownerReceiver, name),
                    callArgs,
                    callTypeArgs
                )
                return if prologue.Count == 0 {
                    cast[GExpression](translatedCall)
                } else {
                    cast[GExpression](BlockExpression(prologue, translatedCall))
                }
            }
            let TranslateCall = () -> TranslateCallWith(helperReceiver)
            if this.context.SemanticModel.GetOperation(invocation!!) is IInvocationOperation invocationOp &&
                this.CallRequiresHandlerBlock(invocation!!, invocationOp.Arguments) {
                this.PredeclareBlockCallOutVariables(invocation!!.ArgumentList)
                let coordinated = func() GExpression {
                    // Handlers read the receiver, so bridge it inside the guard before they are
                    // constructed and give the handlers and the call the same readonly alias.
                    let bridgePrologue = List[GStatement]()
                    let bridged = this.BridgeInExtensionReceiver(
                        receiverSyntax,
                        helperReceiver,
                        method!!,
                        bridgePrologue,
                        sourceType,
                        forceTemporary: chainedReceiver == nil && rawReceiverType?.IsValueType == true
                    )
                    let bridgedStorage = if bridged is UnaryExpression{Operator: "in ", Operand: {} operand} &&
                        !object.ReferenceEquals(bridged, helperReceiver) {
                        operand
                    } else {
                        default(GExpression?)
                    }
                    if bridgedStorage == nil {
                        return this.TranslateWithCoordinatedHandlers(
                            invocation!!,
                            nil,
                            invocationOp.Arguments,
                            isExtensionReceiverInArgs: true,
                            nullableThisExtension: false,
                            TranslateCall,
                            overrideExtReceiver: helperReceiver,
                            overrideExtReceiverType: TranslationContext.GetRawCSharpOpType(
                                invocationOp.Arguments[0].Value,
                                RawRoslynTypeReason.OverloadResolution
                            )
                        )
                    }
                    let alias = this.NewHandlerTempName()
                    bridgePrologue.Add(
                        LocalDeclarationStatement(
                            BindingKind.Let,
                            alias,
                            type: nil,
                            bridgedStorage,
                            isRefAlias: true,
                            isReadOnlyRefAlias: true
                        )
                    )
                    return this.TranslateWithCoordinatedHandlers(
                        invocation!!,
                        nil,
                        invocationOp.Arguments,
                        isExtensionReceiverInArgs: true,
                        nullableThisExtension: false,
                        () -> TranslateCallWith(UnaryExpression("in ", IdentifierExpression(alias))),
                        overrideExtReceiver: IdentifierExpression(alias),
                        overrideExtReceiverType: TranslationContext.GetRawCSharpParameterType(
                            invocationOp.Arguments[0].Parameter!!,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        overrideExtReceiverIsReadOnlyAlias: true,
                        receiverPrologue: bridgePrologue
                    )
                }
                call = if hostLocalAssignmentSeam && this.RequiresLocalAssignmentSeam(conditionalAccess.WhenNotNull) {
                    this.TranslateWithLocalAssignmentSeam(conditionalAccess.WhenNotNull, coordinated)
                } else {
                    coordinated()
                }
            } else {
                call = if hostLocalAssignmentSeam && this.RequiresLocalAssignmentSeam(conditionalAccess.WhenNotNull) {
                    this.TranslateWithLocalAssignmentSeam(conditionalAccess.WhenNotNull, TranslateCall)
                } else {
                    TranslateCall()
                }
            }
            $guard = BinaryExpression(receiver, "!=", LiteralExpression.Null())
        }

        private func GuardedReceiverIsNarrowed(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            translatedReceiver GExpression?,
            receiver GExpression?
        ) bool {
            if !object.ReferenceEquals(receiver, translatedReceiver) {
                // CaptureReceiverOnce spilled into a fresh `let` local; `if receiver != nil` narrows it.
                return true
            }
            if this.GSharpExpressionIsStaticallyNonNull(expression, translatedReceiver) {
                return true
            }
            if receiver is not IdentifierExpression {
                return false
            }
            let unwrapped = UnwrapParenthesesAndSuppressions(expression)
            if unwrapped is not IdentifierNameSyntax {
                return false
            }
            let symbol ISymbol? = this.context.GetSymbolInfo(unwrapped).Symbol
            return (symbol is ILocalSymbol || symbol is IParameterSymbol) &&
                !this.IsPrimaryConstructorFieldRead(symbol!!, unwrapped) &&
                !this.IsSymbolReassigned(symbol, this.state.CurrentBodyScope)
        }

        private func TranslateWithConditionalReceiver(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            conditionalReceiver GExpression?
        ) GExpression? {
            let previous GExpression? = this.state.ConditionalReceiverReplacement
            this.state.ConditionalReceiverReplacement = conditionalReceiver
            try {
                return this.TranslateExpression(expression)
            } finally {
                this.state.ConditionalReceiverReplacement = previous
            }
        }

        private func PreserveNullConditionalStaticExtensionInvocation(
            conditionalAccess ConditionalAccessExpressionSyntax,
            invocation InvocationExpressionSyntax?,
            helperName SimpleNameSyntax?
        ) GExpression {
            let typeArguments IReadOnlyList[GTypeReference]? = if helperName is GenericNameSyntax generic {
                this.MapTypeArguments(generic)
            } else {
                default(IReadOnlyList[GTypeReference]?)
            }
            return ConditionalAccessExpression(
                this.TranslateExpression(conditionalAccess.Expression),
                InvocationExpression(
                    this.TranslateExpression(invocation!!.Expression),
                    this.TranslateCallArguments(invocation, invocation!!.ArgumentList.Arguments),
                    typeArguments
                )
            )
        }

        private func ReportUnsupportedConditionalStaticHelperChain(
            conditionalAccess ConditionalAccessExpressionSyntax
        ) {
            const message = "a null-conditional static-helper extension call with a non-member receiver chain " +
                "cannot be lowered without losing the conditional receiver; the safe extension form " +
                "is retained instead (issue #2821)."
            this.context.ReportUnsupported(conditionalAccess, message)
        }

        private func ReportUnsupportedNestedConditionalStaticHelperChain(
            conditionalAccess ConditionalAccessExpressionSyntax
        ) {
            const message = "a static-helper extension call nested under another null-conditional receiver " +
                "cannot be lowered without spilling a bare conditional receiver; the safe extension " +
                "form is retained instead (issue #2821)."
            this.context.ReportUnsupported(conditionalAccess, message)
        }

        /// Determines whether [`method`](paramref) is emitted as a plain
        /// static helper rather than a receiver-clause method.
        /// @param method The bound (possibly reduced) call symbol.
        /// @param ownerName The declaring static class name when matched.
        /// @param methodName The helper method name when matched.
        /// @returns `true` when the call targets a static helper.
        private func TryGetStaticExtensionHelper(
            method IMethodSymbol?,
            out ownerName string?,
            out methodName string?
        ) bool {
            ownerName = nil
            methodName = nil
            if method == nil || !method.IsExtensionMethod {
                return false
            }
            if this.HasReceiverCompanion(method) || !this.IsStaticExtensionHelper(method) {
                return false
            }
            let original IMethodSymbol? = method.ReducedFrom ?? method
            ownerName = if original!!.ContainingType is {} containingType {
                this.EmittedName(containingType, containingType.Name)
            } else {
                default(string?)
            }
            methodName = this.EmittedName(original, original!!.Name)
            return ownerName != nil
        }

        private func TryGetStaticExtensionHelperForMethodGroup(
            method IMethodSymbol?,
            out ownerName string?,
            out methodName string?
        ) bool {
            if this.TryGetStaticExtensionHelper(method, out ownerName, out methodName) {
                return true
            }
            let original IMethodSymbol? = method?.ReducedFrom ?? method
            if original == nil ||
                !this.HasReceiverCompanion(original) ||
                !this.IsStaticExtensionHelper(original) ||
                TranslationContext.GetRawCSharpReturnType(
                    original,
                    RawRoslynTypeReason.OverloadResolution
                ) is not INamedTypeSymbol taskLike ||
                taskLike.Name is not("Task" or "ValueTask") ||
                taskLike.ContainingNamespace?.ToDisplayString() != "System.Threading.Tasks" {
                ownerName = nil
                methodName = nil
                return false
            }
            ownerName = if original.ContainingType is {} containingType {
                this.EmittedName(containingType, containingType.Name)
            } else {
                default(string?)
            }
            methodName = this.EmittedName(original, original.Name)
            return ownerName != nil
        }

        private func TranslateStaticExtensionHelperMethodGroup(
            member MemberAccessExpressionSyntax,
            method IMethodSymbol,
            ownerName string?,
            methodName string?
        ) GExpression {
            let receiver GExpression? = this.CaptureMethodGroupReceiver(
                this.TranslateReceiverWithNullForgiveness(member.Expression),
                member.Expression
            )
            let invoke IMethodSymbol? = GetDelegateInvokeMethod(
                this.context.GetRawCSharpConvertedType(member, RawRoslynTypeReason.OverloadResolution)
            )
            let sourceParameters = invoke?.Parameters ?? method.Parameters
            let parameters = List[Parameter](sourceParameters.Length)
            let arguments = List[GExpression](sourceParameters.Length + 1){PassStaticExtensionHelperReceiver(
                    receiver,
                    method
                )!!
            }
            let wrapperParameterNames = HashSet[string](StringComparer.Ordinal)
            ReserveMethodGroupReceiverName(receiver, wrapperParameterNames)
            let helperNameParameters = if invoke != nil {
                MethodGroupWrapperNameParameters(method, invoke)
            } else {
                method.Parameters
            }
            for var i = 0; i < sourceParameters.Length; i++ {
                let mapped = this.MapParameter(sourceParameters[i], member, promoteNullability: false)
                let name string? = MethodGroupWrapperParameterName(
                    this.nameAllocator,
                    helperNameParameters,
                    i,
                    wrapperParameterNames
                )
                parameters.Add(Parameter(name, mapped.Type, mapped.IsVariadic, mapped.RefKind))
                var argument GExpression = IdentifierExpression(name)
                if sourceParameters[i].RefKind == RefKind.Ref || sourceParameters[i].RefKind == RefKind.Out {
                    argument = UnaryExpression("&", argument)
                }
                arguments.Add(argument)
            }
            let original = method.ReducedFrom ?? method
            let typeArguments IReadOnlyList[GTypeReference]? = if original.IsGenericMethod {
                method
                    .TypeArguments
                    .Select((type ITypeSymbol) -> this.typeMapper.Map(type, this.context, member.GetLocation())!!)
                    .ToList()
            } else {
                default(List[GTypeReference]?)
            }
            let call = InvocationExpression(
                MemberAccessExpression(
                    this.StaticQualifierReceiver(original.ContainingType, member.GetLocation()),
                    methodName
                ),
                arguments,
                typeArguments
            )
            return LambdaExpression(parameters, expressionBody: call)
        }

        private func CaptureMethodGroupReceiver(
            receiver GExpression?,
            receiverSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) GExpression? -> this
            .CaptureReceiverOnce(
                receiver,
                receiverSyntax,
                "a static-helper extension method group here has no enclosing evaluation seam to capture its receiver once."
            )

        private func CaptureReceiverOnce(
            receiver GExpression?,
            receiverSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            unsupportedMessage string
        ) GExpression? {
            // Issue #3357/#3360: a trivial, stable receiver needs no temp. A
            // mutable/reassigned local still spills because C# captures the
            // receiver value when the method group is formed, while the
            // synthesized G# lambda would otherwise re-read it when invoked.
            if IsTrivialOperand(receiver!!) && this.IsStableMethodGroupReceiver(receiverSyntax) {
                return receiver
            }
            if this.state.PendingSpillPrologue != nil {
                let temp = this.AllocateCapturedReceiverName(receiverSyntax)
                this
                    .state
                    .PendingSpillPrologue!!
                    .Add(LocalDeclarationStatement(BindingKind.Let, temp, initializer: receiver))
                return IdentifierExpression(temp)
            }
            this.context.ReportUnsupported(receiverSyntax, unsupportedMessage)
            return receiver
        }

        private func AllocateCapturedReceiverName(
            receiverSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) string -> this.AllocateScopedSynthesizedLocalName("receiver", receiverSyntax)

        private func IsStableMethodGroupReceiver(
            receiverSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) bool {
            if receiverSyntax is Microsoft.CodeAnalysis.CSharp.Syntax.LiteralExpressionSyntax {
                return true
            }
            let receiverType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                receiverSyntax,
                RawRoslynTypeReason.OverloadResolution
            )
            if receiverSyntax is ThisExpressionSyntax {
                return receiverType?.IsReferenceType == true
            }
            let symbol ISymbol? = this.context.GetSymbolInfo(receiverSyntax).Symbol
            if symbol is ILocalSymbol && symbol.IsConst == true {
                return true
            }
            if !(symbol is ILocalSymbol) && !(symbol is IParameterSymbol) {
                return false
            }
            if (symbol is ILocalSymbol local && local.RefKind != RefKind.None) ||
                (symbol is IParameterSymbol parameter && parameter.RefKind != RefKind.None) {
                return false
            }
            let stableValueShape = receiverType?.IsReferenceType == true ||
                receiverType?.TypeKind == TypeKind.Enum ||
                receiverType?.SpecialType != SpecialType.None ||
                receiverType is INamedTypeSymbol &&
                receiverType.IsReadOnly == true
            return stableValueShape && !this.IsSymbolReassigned(symbol, this.state.CurrentBodyScope)
        }

        /// Translates a single C# call argument, honoring `out`/`ref`
        /// argument forms (ADR-0115 §B; sample `TryParseOutVar.gs`): an
        /// `out`/`ref` argument naming a pre-declared variable maps to
        /// the address-of form `&x`, an inline `out var x` maps to
        /// `out var x`, and an `out _` discard maps to `out _`.
        private func TranslateArguments(arguments Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax]) List[
            GExpression
        ] -> arguments
            .Select((a ArgumentSyntax) -> this.TranslateArgument(a)!!)
            .ToList()

        private func IsCallerInfoParameter(parameter IParameterSymbol) bool -> parameter
            .GetAttributes()
            .Any(
                (attribute AttributeData) -> attribute
                    .AttributeClass
                    ?.ContainingNamespace
                    ?.ToDisplayString() == "System.Runtime.CompilerServices" &&
                    (
                        attribute.AttributeClass!!.Name is "CallerArgumentExpressionAttribute" or
                            "CallerMemberNameAttribute" or
                            "CallerFilePathAttribute" or
                            "CallerLineNumberAttribute"
                    )
            )

        private func TranslateArgumentsWithCallerInfo(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode?,
            arguments Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax],
            operationArguments ImmutableArray[IArgumentOperation]
        ) List[GExpression] {
            let translated = this.TranslateArguments(arguments)
            if operationArguments.IsDefaultOrEmpty {
                return translated
            }
            for argument in operationArguments {
                if argument.ArgumentKind == ArgumentKind.DefaultValue &&
                    this.IsCallerInfoParameter(argument.Parameter!!) {
                    translated.Add(
                        NamedArgumentExpression(
                            this.EmittedName(argument.Parameter, argument.Parameter!!.Name),
                            this.TranslateOperationDefaultArgument(
                                callSyntax,
                                argument,
                                "caller information",
                                coerceToParameterType: false
                            )
                        )
                    )
                }
            }
            return translated
        }

        private func TranslateCallArguments(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode?,
            arguments Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax]
        ) List[GExpression] {
            let targetMethod IMethodSymbol? = switch this.context.SemanticModel.GetOperation(callSyntax!!) {
                case invocationOp is IInvocationOperation: invocationOp.TargetMethod
                case creationOp is IObjectCreationOperation: creationOp.Constructor
                default: default(IMethodSymbol?)
            }
            var operationArguments = switch this.context.SemanticModel.GetOperation(callSyntax!!) {
                case invocationOp is IInvocationOperation: invocationOp.Arguments
                case creationOp is IObjectCreationOperation: creationOp.Arguments
                default: default(ImmutableArray[IArgumentOperation])
            }
            if targetMethod?.IsExtensionMethod == true &&
                !operationArguments.IsDefaultOrEmpty &&
                operationArguments[0].Syntax is not ArgumentSyntax {
                operationArguments = operationArguments.RemoveAt(0)
            }
            if operationArguments.IsDefaultOrEmpty {
                return this.TranslateArgumentsWithCallerInfo(callSyntax, arguments, operationArguments)
            }
            if this.RequiresFunctionArgumentReassembly(targetMethod, operationArguments) {
                return this.TranslateFunctionTypeArguments(callSyntax, operationArguments)
            }
            let paramsCollectionArg IArgumentOperation? = operationArguments.FirstOrDefault(
                (a IArgumentOperation) -> a.ArgumentKind == ArgumentKind.ParamCollection
            )
            if paramsCollectionArg == nil {
                return this.TranslateArgumentsWithCallerInfo(callSyntax, arguments, operationArguments)
            }
            if arguments.Any((a ArgumentSyntax) -> a.NameColon != nil) {
                // A named argument feeding into (or skipping ahead of) a params
                // collection is rare enough, and interacts with enough of the
                // existing named-argument reordering machinery, that guessing a
                // lowering here risks silently mis-binding. Gap loudly instead
                // (falls through to the ordinary named-argument path, which at
                // least keeps every OTHER argument correct).
                this.context.ReportUnsupported(
                    callSyntax,
                    "a named argument alongside an expanded 'params' collection call has no canonical G# lowering yet."
                )
                return this.TranslateArgumentsWithCallerInfo(callSyntax, arguments, operationArguments)
            }
            // ADR-0173 / issue #3627: a SOURCE-DECLARED callee's params
            // collection now translates as a gsc variadic carrier
            // (`...X[T]`), so the expanded call site stays in its natural
            // form — gsc packs the trailing arguments into the carrier
            // exactly as C# does. Referenced (BCL) callees keep the
            // pre-existing lowerings below: gsc does not yet expand imported
            // [ParamCollection] members.
            let sourceDeclaredCallee = targetMethod?.DeclaringSyntaxReferences.IsEmpty == false
            if sourceDeclaredCallee &&
                IsSupportedParamsCollectionType(
                    TranslationContext.GetRawCSharpParameterType(
                        paramsCollectionArg.Parameter!!,
                        RawRoslynTypeReason.OverloadResolution
                    )
                ) {
                return this.TranslateArgumentsWithCallerInfo(callSyntax, arguments, operationArguments)
            }
            // Referenced span-params callees (e.g. BCL
            // `Task.WhenAll(params ReadOnlySpan<Task>)`) keep the pre-#1901
            // fallback: emit the natural expanded call and let gsc bind the
            // array/IEnumerable sibling overload via [ParamArray] expansion.
            let spanObjectCreation = callSyntax is BaseObjectCreationExpressionSyntax &&
                IsSpanParamsCollectionType(
                    TranslationContext.GetRawCSharpParameterType(
                        paramsCollectionArg.Parameter!!,
                        RawRoslynTypeReason.OverloadResolution
                    )
                )
            if !sourceDeclaredCallee &&
                !spanObjectCreation &&
                IsSpanParamsCollectionType(
                    TranslationContext.GetRawCSharpParameterType(
                        paramsCollectionArg.Parameter!!,
                        RawRoslynTypeReason.OverloadResolution
                    )
                ) {
                return this.TranslateArgumentsWithCallerInfo(callSyntax, arguments, operationArguments)
            }
            if !IsSupportedParamsCollectionType(
                TranslationContext.GetRawCSharpParameterType(
                    paramsCollectionArg.Parameter!!,
                    RawRoslynTypeReason.OverloadResolution
                )
            ) &&
                !spanObjectCreation {
                // gsc can only construct a List[T]{...} literal at the call site
                // (BuildConstruction below has no other collection constructor to
                // reach for). Anything else — HashSet<T>, a
                // [CollectionBuilder] type, or a collection type with other than
                // one type argument — has no gsc construction form. Object
                // creation's Span<T>/ReadOnlySpan<T> case was handled above.
                //
                // Only gap when the callee itself is declared IN SOURCE: MapParameter
                // gaps that same declaration (issue #1901 follow-up), and a half-
                // translated callee with no working caller is what we're guarding
                // against here — so both sides need to stay consistent. A callee from
                // a REFERENCED method (e.g. BCL
                // `Task.WhenAll(params ReadOnlySpan<Task>)`) is never translated
                // as a declaration, so ordinary calls retain the pre-#1901
                // fallback. Object creation must still gap: dropping its implicit
                // params-collection argument invents a nonexistent zero-arg
                // constructor.
                if targetMethod?.DeclaringSyntaxReferences.IsEmpty == false ||
                    callSyntax is BaseObjectCreationExpressionSyntax {
                    this.context.ReportUnsupported(
                        callSyntax,
                        "params collection of type '${TranslationContext.GetRawCSharpParameterType(paramsCollectionArg.Parameter!!, RawRoslynTypeReason.OverloadResolution)}' has no gsc construction form."
                    )
                }
                return this.TranslateArgumentsWithCallerInfo(callSyntax, arguments, operationArguments)
            }
            let translatedArguments = this.TranslateArgumentsBeforeParamsCollection(
                callSyntax,
                arguments,
                operationArguments,
                paramsCollectionArg,
                out var consumedSyntaxArguments
            )
            let callLocation = callSyntax!!.GetLocation()
            let rawParamsElementType = (
                cast[INamedTypeSymbol](
                    TranslationContext.GetRawCSharpParameterType(
                        paramsCollectionArg.Parameter!!,
                        RawRoslynTypeReason.OverloadResolution
                    )
                )
            ).TypeArguments[0]
            let paramsArguments = arguments.Skip(consumedSyntaxArguments).ToList()
            // Same-run source contracts also govern callers bound through emitted reference assemblies.
            let widenPackedElement = rawParamsElementType.IsReferenceType &&
                !NullabilityImportAdapter.IsDeclaredNullable(rawParamsElementType) &&
                (
                    this.ObliviousParamsElementIsPromoted(paramsCollectionArg.Parameter!!) ||
                        paramsArguments.Any(
                            (a ArgumentSyntax) -> this.SinkInfersTypeFromValue(
                                paramsCollectionArg.Parameter,
                                a.Expression
                            ) &&
                                this.EmittedExpandedParamsElementMayBeNull(a.Expression)
                        )
                )
            let paramsElementType = if widenPackedElement {
                NullabilityImportAdapter.WithDeclaredNullable(rawParamsElementType)
            } else {
                rawParamsElementType
            }
            let WidenCollectionTypeArgument = func(typeRef GTypeReference?) GTypeReference? {
                if widenPackedElement && typeRef is NamedTypeReference namedRef && namedRef.TypeArguments.Count == 1 {
                    return NamedTypeReference(
                        namedRef.Name,
                        List[GTypeReference]{MakeNullable(namedRef.TypeArguments[0])!!},
                        namedRef.ContainingType
                    ){IsNullable = namedRef.IsNullable}
                }
                return typeRef
            }
            let paramsCollectionType GTypeReference? = WidenCollectionTypeArgument(
                this.typeMapper.Map(
                    TranslationContext.GetRawCSharpParameterType(
                        paramsCollectionArg.Parameter!!,
                        RawRoslynTypeReason.OverloadResolution
                    ),
                    this.context,
                    callLocation
                )
            )
            var elementType GTypeReference? = this.typeMapper.Map(paramsElementType, this.context, callLocation)
            if widenPackedElement {
                elementType = MakeNullable(elementType)
            }
            let paramsValues = paramsArguments.Select((a ArgumentSyntax) -> this.TranslateArgument(a)!!).ToList()
            if spanObjectCreation {
                translatedArguments.Add(
                    this.CoerceMaterializedArgument(
                        ArrayLiteralExpression(elementType, paramsValues),
                        TranslationContext.GetRawCSharpParameterType(
                            paramsCollectionArg.Parameter!!,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        callLocation
                    )!!
                )
                return translatedArguments
            }
            let collectionElements = paramsValues
                .Select((value GExpression) -> CollectionInitializerElement(value))
                .ToList()
            let exactListParameter = TranslationContext.GetRawCSharpParameterType(
                paramsCollectionArg.Parameter!!,
                RawRoslynTypeReason.OverloadResolution
            ) is INamedTypeSymbol{Name: "List"} listParameter &&
                listParameter.ContainingNamespace?.ToDisplayString() == "System.Collections.Generic"
            let listType GTypeReference? = if exactListParameter {
                paramsCollectionType
            } else {
                WidenCollectionTypeArgument(
                    this.typeMapper.Map(
                        this
                            .context
                            .Compilation
                            .GetTypeByMetadataName("System.Collections.Generic.List`1")
                            ?.Construct(paramsElementType),
                        this.context,
                        callLocation
                    )
                )
            }
            let construction = BuildConstruction(listType, List[GExpression]())
            // A zero-element params-collection call (`Total()`) has no elements to
            // brace — gsc's collection-initializer form requires at least one
            // element (an empty `{ }` fails to bind, GS0157); the bare
            // construction call (`List[int32]()`) is the canonical empty form
            // (mirrors the C# `[]`-collection-expression lowering above).
            let collectionArgument = if collectionElements.Count == 0 {
                construction
            } else {
                cast[GExpression](CollectionInitializerExpression(construction, collectionElements))
            }
            translatedArguments.Add(
                if exactListParameter {
                    collectionArgument
                } else if widenPackedElement {
                    cast[GExpression](
                        ConversionExpression(paramsCollectionType, collectionArgument, isCheckedReferenceCast: true)
                    )
                } else {
                    this.CoerceMaterializedArgument(
                        collectionArgument,
                        TranslationContext.GetRawCSharpParameterType(
                            paramsCollectionArg.Parameter!!,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        callLocation
                    )!!
                }
            )
            return translatedArguments
        }

        private func TranslateArgumentsBeforeParamsCollection(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode?,
            arguments Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax],
            operationArguments ImmutableArray[IArgumentOperation],
            paramsCollectionArgument IArgumentOperation,
            out consumedSyntaxArguments int32
        ) List[GExpression] {
            let result = List[GExpression](arguments.Count)
            consumedSyntaxArguments = 0
            for operationArgument in operationArguments {
                if operationArgument.ArgumentKind == ArgumentKind.ParamCollection {
                    break
                }
                if operationArgument.ArgumentKind == ArgumentKind.DefaultValue {
                    result.Add(
                        this.TranslateOperationDefaultArgument(
                            callSyntax,
                            operationArgument,
                            "parameter",
                            coerceToParameterType: true
                        )!!
                    )
                    continue
                }
                result.Add(this.TranslateArgument(arguments[consumedSyntaxArguments])!!)
                consumedSyntaxArguments++
            }
            return result
        }

        private func ResolveOperationArgumentSyntax(
            argument IArgumentOperation
        ) ArgumentSyntax? -> ResolveOperationSyntaxToArgument(argument)

        private func ResolveOperationSyntaxToArgument(operation IOperation) ArgumentSyntax? {
            for var current Microsoft.CodeAnalysis.SyntaxNode? = operation.Syntax;
                current != nil && current is not BaseArgumentListSyntax;
                current = current!!.Parent {
                if current is ArgumentSyntax argSyntax {
                    return argSyntax
                }
            }
            return nil
        }

        private func RequiresFunctionArgumentReassembly(
            targetMethod IMethodSymbol?,
            operationArguments ImmutableArray[IArgumentOperation]
        ) bool {
            if operationArguments.IsDefaultOrEmpty ||
                !operationArguments.Any(
                    (a IArgumentOperation) -> a.ArgumentKind == ArgumentKind.DefaultValue ||
                        (ResolveOperationArgumentSyntax(a) is {} namedSyntax && namedSyntax.NameColon != nil)
                ) ||
                !operationArguments.All(
                    (a IArgumentOperation) -> a.Parameter != nil &&
                        (
                            a.ArgumentKind == ArgumentKind.DefaultValue ||
                                IsEmptyParamsArgument(a) ||
                                (a.ArgumentKind == ArgumentKind.Explicit && ResolveOperationArgumentSyntax(a) != nil)
                        )
                ) {
                return false
            }
            return targetMethod?.MethodKind == MethodKind.DelegateInvoke ||
                (
                    targetMethod?.MethodKind == MethodKind.LocalFunction &&
                        this.state.RecursiveLocalFunctionGroups.TryGetValue(targetMethod!!, out var claimedGroup) &&
                        claimedGroup.Members.Contains(targetMethod!!, SymbolEqualityComparer.Default)
                )
        }

        private func ContainsFunctionArgumentSpillSeam(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) bool -> expression
            .DescendantNodesAndSelf(
                descendIntoChildren: (node Microsoft.CodeAnalysis.SyntaxNode) -> !(
                    node is AnonymousFunctionExpressionSyntax
                )
            )
            .OfType[InvocationExpressionSyntax]()
            .Any(this.RequiresFunctionArgumentSpillSeam)

        private func RequiresFunctionArgumentSpillSeam(
            invocation InvocationExpressionSyntax
        ) bool -> this.CallRequiresDeferredReceiverAssertion(invocation) ||
            invocation.ArgumentList.Arguments.Any((a ArgumentSyntax) -> a.NameColon != nil) &&
            this.context.SemanticModel.GetOperation(invocation) is IInvocationOperation operation &&
            this.RequiresFunctionArgumentReassembly(operation.TargetMethod, operation.Arguments) &&
            PermutesExplicitArguments(operation.Arguments)

        private func SnapshotReorderedDelegateTarget(
            target GExpression?,
            invocation InvocationExpressionSyntax
        ) GExpression? {
            var target = target
            if this.context.SemanticModel.GetOperation(invocation) is IInvocationOperation operation &&
                operation.Arguments.All(
                    (a IArgumentOperation) -> a.Value.ConstantValue.HasValue || IsEmptyParamsArgument(a)
                ) {
                return target
            }
            // Reading a null delegate succeeds; invoking it throws only AFTER
            // its arguments run. Do not execute G#'s runtime `!!` in the spill.
            var assertTarget = false
            while target is ParenthesizedExpression || target is NonNullAssertionExpression {
                if target is ParenthesizedExpression parenthesized {
                    target = parenthesized.Inner
                } else if target is NonNullAssertionExpression assertion {
                    assertTarget = true
                    target = assertion.Operand
                }
            }
            let snapshot GExpression? = this.SpillOperand(target!!, forceNonTrivial: true)
            return if assertTarget { cast[GExpression](NonNullAssertionExpression(snapshot)) } else { snapshot }
        }

        /// Normalizes delegate and claimed-local-function calls to positional
        /// arguments, including omitted defaults and full-arity named calls.
        /// Roslyn arguments arrive in evaluation order: snapshot permuted
        /// operands in that order, then place each in its parameter's slot.
        private func TranslateFunctionTypeArguments(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode?,
            operationArguments ImmutableArray[IArgumentOperation]
        ) List[GExpression] {
            let permutesExplicitArguments = PermutesExplicitArguments(operationArguments)
            let slots = [operationArguments.Count((a IArgumentOperation) -> !IsEmptyParamsArgument(a))]GExpression?
            for argumentOperation in operationArguments {
                let ordinal = argumentOperation.Parameter!!.Ordinal
                if IsEmptyParamsArgument(argumentOperation) {
                    continue
                }
                if argumentOperation.ArgumentKind == ArgumentKind.DefaultValue {
                    // MapConstantValue already uses the parameter's type.
                    // Keep nullable defaults as `nil`, not a cast envelope.
                    slots[ordinal] = this.TranslateOperationDefaultArgument(
                        callSyntax,
                        argumentOperation,
                        "function parameter",
                        coerceToParameterType: false
                    )
                    continue
                }
                let argumentSyntax = ResolveOperationArgumentSyntax(argumentOperation)!!
                let value GExpression? = this.TranslateArgumentValue(argumentSyntax)
                slots[ordinal] = if permutesExplicitArguments {
                    this.SnapshotPermutedArgument(value, argumentOperation)
                } else {
                    value
                }
            }
            return slots.Select((slot GExpression?) -> slot!!).ToList()
        }

        private func SnapshotPermutedArgument(value GExpression?, argument IArgumentOperation) GExpression? {
            if argument.Parameter!!.RefKind == RefKind.None {
                return this.SnapshotPermutedArgumentOperand(value, argument)
            }
            let isReadOnlyParam = argument.Parameter!!.RefKind == RefKind.In ||
                argument.Parameter!!.RefKind == RefKind.RefReadOnlyParameter
            let argumentSyntax = ResolveOperationArgumentSyntax(argument)
            // Capture an address, never a copy of its pointee. This also runs
            // an array index/getter and its exceptions in source order.
            if value is UnaryExpression{Operator: "&" or "in "} address {
                if address.Operand is ThisExpression {
                    return value
                }
                let needsValueTemporary = isReadOnlyParam &&
                    argumentSyntax != nil &&
                    argumentSyntax.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.None) &&
                    !this.IsReadOnlyAddressableStorageOperation(argument.Value)
                let isReadOnlyAlias = address.Operator == "in " && isReadOnlyParam && !needsValueTemporary
                let temp = this.NewSpillName()
                this
                    .state
                    .PendingSpillPrologue!!
                    .Add(
                        LocalDeclarationStatement(
                            if isReadOnlyAlias { BindingKind.Let } else { BindingKind.Var },
                            temp,
                            this.typeMapper.Map(
                                TranslationContext.GetRawCSharpParameterType(
                                    argument.Parameter!!,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                this.context,
                                argument.Syntax.GetLocation()
                            ),
                            address.Operand,
                            isRefAlias: !needsValueTemporary,
                            isReadOnlyRefAlias: isReadOnlyAlias
                        )
                    )
                return if isReadOnlyAlias {
                    cast[GExpression](OutArgumentExpression("in", temp))
                } else {
                    cast[GExpression](UnaryExpression("&", IdentifierExpression(temp)))
                }
            }
            if value is OutArgumentExpression outArgument {
                return if outArgument.Keyword == "out var" {
                    cast[GExpression](OutArgumentExpression("out", outArgument.Name))
                } else {
                    value
                }
            }
            if isReadOnlyParam &&
                argumentSyntax != nil &&
                argumentSyntax.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.None) &&
                PassesImplicitReadOnlyAliasWithoutConversion(argument) {
                if value is ThisExpression {
                    return value
                }
                let temp = this.NewSpillName()
                this
                    .state
                    .PendingSpillPrologue!!
                    .Add(
                        LocalDeclarationStatement(
                            BindingKind.Let,
                            temp,
                            this.typeMapper.Map(
                                TranslationContext.GetRawCSharpParameterType(
                                    argument.Parameter!!,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                this.context,
                                argument.Syntax.GetLocation()
                            ),
                            value,
                            isRefAlias: true,
                            isReadOnlyRefAlias: true
                        )
                    )
                return OutArgumentExpression("in", temp)
            }
            return this.SnapshotPermutedArgumentOperand(value, argument)
        }

        // Reorder-safety differs from duplication-safety: even a bare local
        // must be read before a later argument can mutate it (#4211).
        private func SnapshotPermutedArgumentOperand(value GExpression?, argument IArgumentOperation) GExpression? {
            if argument.Value.ConstantValue.HasValue && (value is LiteralExpression || value is TypeExpression) {
                return value
            }
            // An implicit conversion (including a user-defined operator) is
            // part of argument evaluation, not something to postpone until the
            // reordered call. A callable/default also needs its target type.
            if (argument.Value is IConversionOperation or IDelegateCreationOperation) ||
                value is DefaultValueExpression {
                let temp = this.NewSpillName()
                let tempType = if this.TryGetEmittedNonNullGenericSlotType(
                    argument.Parameter,
                    argument.Syntax.GetLocation(),
                    out var nonNullSlotType
                ) {
                    nonNullSlotType
                } else {
                    this.typeMapper.Map(
                        TranslationContext.GetRawCSharpParameterType(
                            argument.Parameter!!,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        this.context,
                        argument.Syntax.GetLocation()
                    )
                }
                this.state.PendingSpillPrologue!!.Add(LocalDeclarationStatement(BindingKind.Let, temp, tempType, value))
                return IdentifierExpression(temp)
            }
            return this.SpillOperand(value!!, forceNonTrivial: true)
        }

        private func TranslateOperationDefaultArgument(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode?,
            argumentOperation IArgumentOperation,
            parameterKind string,
            coerceToParameterType bool
        ) GExpression? {
            let parameter = argumentOperation.Parameter!!
            let constant = argumentOperation.Value.ConstantValue
            var defaultValue GExpression? = if constant.HasValue {
                this.MapConstantValue(
                    constant.Value,
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    callSyntax,
                    "parameter '${parameter.Name}''s default value"
                )
            } else {
                let mappedType GTypeReference? = this.typeMapper.Map(
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    this.context,
                    callSyntax?.GetLocation() ?? parameter.Locations.FirstOrDefault()
                )
                this.BuildOptionalParameterDefault(parameter, mappedType, callSyntax)
            }
            if defaultValue == nil {
                let legitimateNull = constant.HasValue && constant.Value == nil
                if !legitimateNull {
                    this.context.ReportUnsupported(
                        callSyntax,
                        "$parameterKind default value of type '${TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)}' has no gsc constant form."
                    )
                }
                defaultValue = if legitimateNull &&
                    callSyntax != nil &&
                    this.TryGetEmittedNonNullGenericSlotType(
                        parameter,
                        callSyntax.GetLocation(),
                        out var nonNullSlotType
                    ) {
                    cast[GExpression](DefaultValueExpression(nonNullSlotType))
                } else {
                    let mappedType GTypeReference? = this.typeMapper.Map(
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                        this.context,
                        callSyntax?.GetLocation() ?? parameter.Locations.FirstOrDefault()
                    )
                    let nonNullableValueType = TranslationContext
                        .GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                        .IsValueType &&
                        TranslationContext
                            .GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                            .OriginalDefinition
                            ?.SpecialType != SpecialType.System_Nullable_T &&
                        !NullabilityImportAdapter.IsDeclaredNullable(
                            TranslationContext.GetRawCSharpParameterType(
                                parameter,
                                RawRoslynTypeReason.OverloadResolution
                            )
                        )
                    if legitimateNull &&
                        (
                            nonNullableValueType ||
                                (
                                    TranslationContext.GetRawCSharpParameterType(
                                        parameter,
                                        RawRoslynTypeReason.OverloadResolution
                                    ) is ITypeParameterSymbol &&
                                        mappedType is not{IsNullable: true}
                                )
                        ) &&
                        mappedType != nil {
                        cast[GExpression](DefaultValueExpression(mappedType))
                    } else {
                        cast[GExpression](IdentifierExpression("nil"))
                    }
                }
            }
            return if coerceToParameterType {
                this.CoerceMaterializedArgument(
                    defaultValue,
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    callSyntax!!.GetLocation()
                )
            } else {
                defaultValue
            }
        }

        private func TranslateArgument(argument ArgumentSyntax) GExpression? {
            let value GExpression? = this.TranslateArgumentValue(argument)
            return if argument.NameColon == nil {
                value
            } else {
                cast[GExpression](
                    NamedArgumentExpression(
                        this.EmittedName(
                            this.context.GetSymbolInfo(argument.NameColon!!.Name).Symbol,
                            argument.NameColon!!.Name.Identifier.ValueText
                        ),
                        value
                    )
                )
            }
        }

        /// Issue #4422: whether [`argument`](paramref) is a by-reference
        /// argument whose C# `!` (`ref base.runstack!`) silenced a
        /// nullability warning that the translation loses. G# has no spelling
        /// for `!` on a variable (`&x!!` is an rvalue), so
        /// (cref:WithoutNonNullAssertion) drops it, and gsc then reports
        /// GS0612 where csc was told not to warn. The storage type is compared
        /// with the parameter's, including nullability; only a difference
        /// needs the suppression, and an operand whose type cannot be read is
        /// assumed to.
        /// @param argument The C# argument.
        /// @returns `true` when the statement must suppress GS0612.
        private func DropsByRefNullabilitySuppression(argument ArgumentSyntax) bool {
            var expression = argument.Expression
            while expression is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax parenthesized {
                expression = parenthesized.Expression
            }
            if expression is not PostfixUnaryExpressionSyntax suppression ||
                !suppression.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression) {
                return false
            }
            var operand = suppression.Operand
            while operand is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax inner {
                operand = inner.Expression
            }
            // gsc reports GS0612 only at a G# callee; an imported (metadata)
            // method's by-ref parameters keep their CLR matching rules, so a
            // suppression there would be dead, and its block could hide a
            // variable the statement declares.
            let boundParameter IParameterSymbol? = this.GetArgumentParameter(argument)
            if boundParameter?.ContainingSymbol is {} callee && callee.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return false
            }
            let parameterType ITypeSymbol? = TranslationContext.GetRawCSharpSymbolType(
                boundParameter,
                RawRoslynTypeReason.OverloadResolution
            )
            let storageType ITypeSymbol? = switch this.context.GetSymbolInfo(operand).Symbol {
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.OverloadResolution
                )
                case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.OverloadResolution
                )
                case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.OverloadResolution
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.OverloadResolution
                )
                default: TranslationContext.GetRawCSharpOpType(
                    (this.context.SemanticModel.GetOperation(operand) as IArrayElementReferenceOperation),
                    RawRoslynTypeReason.OverloadResolution
                )
            }
            return parameterType == nil ||
                storageType == nil ||
                !SymbolEqualityComparer.IncludeNullability.Equals(storageType, parameterType)
        }

        /// Issue #6036: whether [`argument`](paramref) passes a nullable variable
        /// by `ref` or `in` to a non-null parameter of a G#-translated callee at a
        /// point where csc proved the variable non-null but gsc does not narrow it
        /// (a guard through a user-defined `==`, for example). csc does not warn
        /// there, gsc reports GS0612, and G# cannot spell the proof on a variable,
        /// so the statement carries the same suppression as a dropped `!`.
        /// @param argument The C# argument.
        /// @returns `true` when the statement must suppress GS0612.
        private func ByRefErasedGenericSlotNeedsSuppression(argument ArgumentSyntax) bool {
            let boundParameter IParameterSymbol? = this.GetArgumentParameter(argument)
            if boundParameter == nil ||
                !this.TryGetEmittedNonNullGenericSlotType(boundParameter, argument.Expression.GetLocation(), out _) {
                return false
            }
            let operand = Unparenthesize(argument.Expression)
            let symbol ISymbol? = this.context.GetSymbolInfo(operand).Symbol
            let storageType ITypeSymbol? = switch symbol {
                case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.OverloadResolution
                )
                case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.OverloadResolution
                )
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.OverloadResolution
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.OverloadResolution
                )
                default: TranslationContext.GetRawCSharpOpType(
                    (this.context.SemanticModel.GetOperation(operand) as IArrayElementReferenceOperation),
                    RawRoslynTypeReason.OverloadResolution
                ) ??
                    this.context.GetRawCSharpExpressionType(operand, RawRoslynTypeReason.OverloadResolution)
            }
            return storageType != nil &&
                (
                    NullabilityImportAdapter.IsDeclaredNullable(storageType) ||
                        this.IsTranslatorWidenedDeclaration(symbol)
                )
        }

        private func FlowProvenByRefArgumentNeedsSuppression(argument ArgumentSyntax) bool {
            if !argument.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.RefKeyword) &&
                !argument.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.InKeyword) {
                return false
            }
            let operand = Unparenthesize(argument.Expression)
            let symbol ISymbol? = this.context.GetSymbolInfo(operand).Symbol
            let storageType ITypeSymbol? = switch symbol {
                case ILocalSymbol{RefKind: RefKind.None} local: TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.OverloadResolution
                )
                case IParameterSymbol{RefKind: RefKind.None} parameter: TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.OverloadResolution
                )
                default: default(ITypeSymbol?)
            }
            let boundParameter IParameterSymbol? = this.GetArgumentParameter(argument)
            return operand is IdentifierNameSyntax &&
                storageType != nil &&
                storageType.IsReferenceType &&
                (
                    NullabilityImportAdapter.IsDeclaredNullable(storageType) ||
                        this.IsTranslatorWidenedDeclaration(symbol)
                ) &&
                boundParameter != nil &&
                !boundParameter.ContainingSymbol.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                TranslationContext
                    .GetRawCSharpParameterType(boundParameter, RawRoslynTypeReason.OverloadResolution)
                    .IsReferenceType &&
                NullabilityImportAdapter.IsDeclaredNonNull(
                    TranslationContext.GetRawCSharpParameterType(boundParameter, RawRoslynTypeReason.OverloadResolution)
                ) &&
                // GS0612 also reports nested differences, which the top-level flow state does not prove away.
            SymbolEqualityComparer.IncludeNullability.Equals(
                NullabilityImportAdapter.WithDeclaredNonNull(storageType),
                TranslationContext.GetRawCSharpParameterType(boundParameter, RawRoslynTypeReason.OverloadResolution)
            ) &&
                this.context.IsFlowNonNull(operand) &&
                !this.GSharpExpressionIsStaticallyNonNull(operand)
        }

        /// The parameter a call argument binds to, read from the called
        /// method's symbol (the argument's own operation is not always
        /// available for a `ref x!` operand).
        /// @param argument The C# argument.
        /// @returns The parameter, or `null`.
        private func GetArgumentParameter(argument ArgumentSyntax) IParameterSymbol? {
            let operationParameter IParameterSymbol? = (
                this.context.SemanticModel.GetOperation(argument) as IArgumentOperation
            )?.Parameter
            if argument.Parent is not BaseArgumentListSyntax list || list.Parent == nil {
                return operationParameter
            }
            let symbol ISymbol? = this.context.GetSymbolInfo(list.Parent).Symbol ??
                (this.context.SemanticModel.GetOperation(list.Parent) as IPropertyReferenceOperation)?.Property
            if symbol is IPropertySymbol property {
                return GetArgumentParameter(
                    argument,
                    property.Parameters,
                    isReducedExtension: false,
                    operationParameter
                )
            }
            if symbol is not IMethodSymbol method {
                return operationParameter
            }
            let parameter IParameterSymbol? = this.GetArgumentParameter(argument, method, operationParameter)
            if parameter != nil &&
                this.MethodMayRequireManagedReferenceArrayProjection(method) &&
                argument.Parent?.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax call &&
                this.effectiveTypes.GetProjectedCallable(call).ProjectedMethod is {} projected &&
                parameter.Ordinal < projected.Parameters.Length &&
                projected.Parameters[parameter.Ordinal].RefKind == parameter.RefKind {
                return projected.Parameters[parameter.Ordinal]
            }
            if parameter != nil &&
                argument.Parent?.Parent is ConstructorInitializerSyntax baseInitializer &&
                baseInitializer.ThisOrBaseKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.BaseKeyword) &&
                baseInitializer.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ConstructorDeclarationSyntax ctorDecl &&
                this.context.GetDeclaredSymbol(ctorDecl) is IMethodSymbol ctorSymbol &&
                this.GetProjectedBaseType(ctorSymbol.ContainingType) is {} projectedBase &&
                this.GetProjectedMember(projectedBase, method) is IMethodSymbol projectedBaseCtor &&
                parameter.Ordinal < projectedBaseCtor.Parameters.Length &&
                projectedBaseCtor.Parameters[parameter.Ordinal].RefKind == parameter.RefKind {
                return projectedBaseCtor.Parameters[parameter.Ordinal]
            }
            if parameter != nil &&
                argument.Parent?.Parent is PrimaryConstructorBaseTypeSyntax primaryBase &&
                primaryBase.Parent?.Parent is TypeDeclarationSyntax ownerDecl &&
                this.context.GetDeclaredSymbol(ownerDecl) is INamedTypeSymbol ownerType &&
                this.GetProjectedBaseType(ownerType) is {} projectedPrimaryBase &&
                this.GetProjectedMember(projectedPrimaryBase, method) is IMethodSymbol projectedPrimaryCtor &&
                parameter.Ordinal < projectedPrimaryCtor.Parameters.Length &&
                projectedPrimaryCtor.Parameters[parameter.Ordinal].RefKind == parameter.RefKind {
                return projectedPrimaryCtor.Parameters[parameter.Ordinal]
            }
            return parameter
        }

        private func GetArgumentParameter(argument ArgumentSyntax, method IMethodSymbol?) IParameterSymbol? {
            let operationParameter IParameterSymbol? = (
                this.context.SemanticModel.GetOperation(argument) as IArgumentOperation
            )?.Parameter
            return this.GetArgumentParameter(argument, method, operationParameter)
        }

        private func GetArgumentParameter(
            argument ArgumentSyntax,
            method IMethodSymbol?,
            operationParameter IParameterSymbol?
        ) IParameterSymbol? -> GetArgumentParameter(
            argument,
            method!!.Parameters,
            method!!.MethodKind == MethodKind.ReducedExtension,
            operationParameter
        )

        private func GetArgumentParameter(
            argument ArgumentSyntax,
            parameters ImmutableArray[IParameterSymbol],
            isReducedExtension bool,
            operationParameter IParameterSymbol?
        ) IParameterSymbol? {
            if operationParameter != nil && isReducedExtension {
                let reducedParameter IParameterSymbol? = parameters.FirstOrDefault(
                    (parameter IParameterSymbol) -> parameter.Name == operationParameter.Name &&
                        parameter.RefKind == operationParameter.RefKind
                )
                if reducedParameter != nil {
                    return reducedParameter
                }
            }
            if operationParameter != nil &&
                operationParameter.Ordinal >= 0 &&
                operationParameter.Ordinal < parameters.Length &&
                parameters[operationParameter.Ordinal].RefKind == operationParameter.RefKind {
                return parameters[operationParameter.Ordinal]
            }
            if argument.NameColon is {} nameColon {
                return parameters.FirstOrDefault(
                    (parameter IParameterSymbol) -> parameter.Name == nameColon.Name.Identifier.ValueText
                )
            }
            if argument.Parent is not BaseArgumentListSyntax list {
                return nil
            }
            let index = list.Arguments.IndexOf(argument)
            if index >= 0 && index < parameters.Length {
                return parameters[index]
            }
            return if index >= parameters.Length && parameters.LastOrDefault() is {IsParams: true} paramsParameter {
                paramsParameter
            } else {
                default(IParameterSymbol?)
            }
        }

        private func GetIndexerArgumentParameter(argument ArgumentSyntax, property IPropertySymbol?) IParameterSymbol? {
            if property == nil {
                return nil
            }
            let operationParameter IParameterSymbol? = (
                this.context.SemanticModel.GetOperation(argument) as IArgumentOperation
            )?.Parameter
            return GetArgumentParameter(argument, property.Parameters, isReducedExtension: false, operationParameter)
        }

        private func ResolveIndexerArgumentTargetType(
            argument ArgumentSyntax,
            boundParameter IParameterSymbol,
            targetParameter IParameterSymbol
        ) ITypeSymbol {
            var parameterType = TranslationContext.GetRawCSharpParameterType(
                targetParameter,
                RawRoslynTypeReason.OverloadResolution
            )
            if this.TryGetExpandedParamsElementTarget(argument, boundParameter, out _, out _) {
                parameterType = switch parameterType {
                    case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                    case INamedTypeSymbol{TypeArguments: {Length: 1}} paramsCollection: paramsCollection.TypeArguments[
                        0
                    ]
                    default: parameterType
                }
            }
            return parameterType
        }

        private func EffectiveByRefOperandType(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            convertedTemporary bool = false
        ) GTypeReference? {
            if convertedTemporary {
                return this.effectiveTypes.GetConvertedType(expression).EmittedGSharpType
            }
            let unwrapped = Unparenthesize(expression)
            if unwrapped is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression) {
                return this.EffectiveByRefOperandType(suppression.Operand)
            }
            if unwrapped is ElementAccessExpressionSyntax element &&
                this.context.SemanticModel.GetOperation(element) is IArrayElementReferenceOperation {
                return (this.EffectiveByRefOperandType(element.Expression) as ArrayTypeReference)?.ElementType
            }
            return this
                .effectiveTypes
                .GetDeclarationType(this.context.GetSymbolInfo(unwrapped).Symbol)
                .EmittedGSharpType
        }

        private func ByRefOperandMatchesParameter(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            parameter IParameterSymbol?,
            convertedTemporary bool = false,
            hasSourceSuppression bool = false
        ) bool {
            // A conditional ref aliases one of its branches, so each branch must match (#6682).
            if !convertedTemporary &&
                Unparenthesize(expression) is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ConditionalExpressionSyntax conditional &&
                Unparenthesize(conditional.WhenTrue) is RefExpressionSyntax whenTrue &&
                Unparenthesize(conditional.WhenFalse) is RefExpressionSyntax whenFalse {
                return this.ByRefOperandMatchesParameter(
                    whenTrue.Expression,
                    parameter,
                    hasSourceSuppression: hasSourceSuppression
                ) &&
                    this.ByRefOperandMatchesParameter(
                        whenFalse.Expression,
                        parameter,
                        hasSourceSuppression: hasSourceSuppression
                    )
            }
            let storage = this.EffectiveByRefOperandType(expression, convertedTemporary)
            let target = this.effectiveTypes.GetDeclarationType(parameter).EmittedGSharpType
            if storage == nil || target == nil || parameter == nil {
                return false
            }
            let rawTarget = TranslationContext.GetRawCSharpParameterType(
                parameter,
                RawRoslynTypeReason.OverloadResolution
            )
            if storage.IsNullable != target.IsNullable && rawTarget.IsValueType {
                return false
            }
            var storageNullable = false
            var targetNullable = false
            if !ClassifyByRefStorage(
                CSharpTypeMapper.WithNullable(storage, false)!!,
                CSharpTypeMapper.WithNullable(target, false)!!,
                rawTarget,
                ref storageNullable,
                ref targetNullable
            ) {
                return false
            }
            // GS0612 is directional for the top level and for value-tuple leaves, which live in the
            // passed storage; other nested positions are shared objects and must match exactly.
            let readable = (!storageNullable || hasSourceSuppression) &&
                (
                    !storage.IsNullable ||
                        target.IsNullable ||
                        hasSourceSuppression ||
                        this.GSharpExpressionIsStaticallyNonNull(expression)
                )
            let writable = !targetNullable && (!target.IsNullable || storage.IsNullable)
            return switch parameter.RefKind {
                case RefKind.Out: writable
                case RefKind.In or RefKind.RefReadOnlyParameter: readable
                default: readable && writable
            }
        }

        private func CanSuppressByRefWarning(argument ArgumentSyntax) bool {
            let enclosingNode = argument
                .Ancestors()
                .FirstOrDefault(
                    (node Microsoft.CodeAnalysis.SyntaxNode) ->
                    node is Microsoft.CodeAnalysis.CSharp.Syntax.StatementSyntax or
                        MemberDeclarationSyntax or
                        ConstructorInitializerSyntax
                )
            if enclosingNode == nil {
                return false
            }
            let key = (this.context.SemanticModel, enclosingNode)
            if !this.byRefSuppressionFailures.TryGetValue(key, out var failure) {
                failure = this.FindByRefSuppressionFailure(enclosingNode)
                this.byRefSuppressionFailures[key] = failure
            }
            if failure != nil {
                this.context.ReportUnsupported(argument, failure)
                return false
            }
            return true
        }

        private func FindByRefSuppressionFailure(enclosingNode Microsoft.CodeAnalysis.SyntaxNode) string? {
            for other in enclosingNode.DescendantNodes().OfType[ArgumentSyntax]() {
                if other.Parent is not ArgumentListSyntax ||
                    (
                        IsNameOfArgument(other) &&
                            other.Parent?.Parent is InvocationExpressionSyntax nameOf &&
                            this.context.SemanticModel.GetConstantValue(nameOf) is {HasValue: true, Value: string}
                    ) {
                    continue
                }
                if other.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.OutKeyword) &&
                    (
                        other.Expression is DeclarationExpressionSyntax{Designation: DiscardDesignationSyntax} ||
                            Unparenthesize(other.Expression) is IdentifierNameSyntax{
                                Identifier: {ValueText: "_"}
                            } discard &&
                            this.IsTrueDiscard(discard)
                    ) {
                    continue
                }
                let parameter = this.GetArgumentParameter(other)
                if other.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.None) &&
                    parameter != nil &&
                    parameter.RefKind == RefKind.None {
                    continue
                }
                let otherExpression = Unparenthesize(other.Expression)
                let implicitInTemporary = other.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.None) &&
                    (parameter?.RefKind == RefKind.In || parameter?.RefKind == RefKind.RefReadOnlyParameter) &&
                    !this.IsReadOnlyAddressableStorageOperation(
                        (this.context.SemanticModel.GetOperation(other) as IArgumentOperation)?.Value
                    )
                if this.ByRefOperandMatchesParameter(
                    otherExpression,
                    parameter,
                    implicitInTemporary,
                    this.DropsByRefNullabilitySuppression(other) ||
                        this.FlowProvenByRefArgumentNeedsSuppression(other) ||
                        this.ByRefErasedGenericSlotNeedsSuppression(other)
                ) {
                    continue
                }
                return "Cannot suppress GS0612: a by-reference argument in this scope may have a nullability mismatch (issue #6084)."
            }
            for call in enclosingNode.DescendantNodes().OfType[InvocationExpressionSyntax]() {
                let extension = (this.context.GetSymbolInfo(call).Symbol as IMethodSymbol)?.ReducedFrom
                if call.Expression is not MemberAccessExpressionSyntax member ||
                    extension == nil ||
                    extension.Parameters.Length == 0 ||
                    extension.Parameters[0].RefKind == RefKind.None {
                    continue
                }
                let receiver = Unparenthesize(member.Expression)
                let readonlyTemporary = (
                    extension.Parameters[0].RefKind == RefKind.In ||
                        extension.Parameters[0].RefKind == RefKind.RefReadOnlyParameter
                ) &&
                    !this.IsReadOnlyAddressableStorageOperation(this.context.SemanticModel.GetOperation(receiver))
                if !this.ByRefOperandMatchesParameter(receiver, extension.Parameters[0], readonlyTemporary) {
                    return "Cannot suppress GS0612: a by-reference extension receiver in this scope may have a nullability mismatch (issue #6084)."
                }
            }
            return nil
        }

        private func TranslateArgumentValue(argument ArgumentSyntax) GExpression? {
            let refKind = argument.RefKindKeyword.Kind()
            if refKind != Microsoft.CodeAnalysis.CSharp.SyntaxKind.None &&
                (
                    this.DropsByRefNullabilitySuppression(argument) ||
                        this.FlowProvenByRefArgumentNeedsSuppression(argument) ||
                        this.ByRefErasedGenericSlotNeedsSuppression(argument)
                ) &&
                this.CanSuppressByRefWarning(argument) {
                // Issues #4422 and #6036: carry a dropped `!`, or a csc flow proof that
                // gsc does not narrow, across as a statement-scoped suppression of GS0612.
                this.state.PendingStatementSuppressions?.Add("GS0612")
            }
            if this.state.HoistedHandlerArguments.TryGetValue(argument, out var hoistedHandlerArgument) {
                return hoistedHandlerArgument
            }
            if refKind == Microsoft.CodeAnalysis.CSharp.SyntaxKind.None &&
                this.TryTranslateExplicitCoordinatedHandlerArgument(argument) is {} coordinated {
                return coordinated
            }
            if UnwrapParenthesesAndSuppressions(argument.Expression) is CSharpConditionalExpressionSyntax conditional &&
                conditional.WhenTrue is RefExpressionSyntax &&
                conditional.WhenFalse is RefExpressionSyntax &&
                (
                    refKind == Microsoft.CodeAnalysis.CSharp.SyntaxKind.InKeyword ||
                        this.IsImplicitReadOnlyConditionalArgument(argument, conditional)
                ) {
                return UnaryExpression("in ", this.TranslateConditionalLocation(conditional))
            }
            if refKind == Microsoft.CodeAnalysis.CSharp.SyntaxKind.OutKeyword {
                if argument.Expression is DeclarationExpressionSyntax declaration {
                    return switch declaration.Designation {
                        case _ is DiscardDesignationSyntax: cast[GExpression](OutArgumentExpression("out", "_"))
                        case single is SingleVariableDesignationSyntax: this.TranslateOutVarDesignation(single)
                        default: AddressOf(this.TranslateExpression(argument.Expression))
                    }
                }
                if argument.Expression is IdentifierNameSyntax{Identifier: {ValueText: "_"}} discard &&
                    this.IsTrueDiscard(discard) {
                    return OutArgumentExpression("out", "_")
                }
                let translatedExisting GExpression? = WithoutNonNullAssertion(
                    this.TranslateExpression(argument.Expression)
                )
                if translatedExisting is IdentifierExpression identifier && identifier.Name != "_" {
                    return OutArgumentExpression("out", identifier.Name)
                }
                if translatedExisting is ThisExpression {
                    return OutArgumentExpression("out", "this")
                }
                // A real `_` is storage, not an out discard; keep its address like other lvalues.
                return AddressOf(translatedExisting)
            }
            if refKind == Microsoft.CodeAnalysis.CSharp.SyntaxKind.RefKeyword {
                let translatedRef GExpression? = WithoutNonNullAssertion(this.TranslateExpression(argument.Expression))
                if translatedRef is ThisExpression {
                    return OutArgumentExpression("ref", "this")
                }
                return AddressOf(translatedRef)
            }
            // ADR-0060: an explicit C# `in x` argument keeps its keyword, and
            // an implicit one naming a variable that targets a source-declared
            // `in` or `ref readonly` parameter gains it. Explicit non-identifier
            // lvalues keep `in <expr>` so readonly storage (`in this`, `in x.Value`)
            // is addressed without copying or failing GS9005. Issue #4400: any other
            // implicit argument stays a plain value — gsc now binds it like C#,
            // taking an lvalue's address or spilling an rvalue to a readonly temp.
            if refKind == Microsoft.CodeAnalysis.CSharp.SyntaxKind.InKeyword ||
                this.TargetsSourceDeclaredInParameter(argument) {
                let translatedValue GExpression? = this.TranslateExpression(argument.Expression)
                if refKind != Microsoft.CodeAnalysis.CSharp.SyntaxKind.InKeyword {
                    let pinned = this.PreserveWideConstantArgument(argument, translatedValue)
                    if !object.ReferenceEquals(pinned, translatedValue) {
                        return pinned
                    }
                }
                let translatedIn GExpression? = WithoutNonNullAssertion(translatedValue)
                if translatedIn is IdentifierExpression inIdentifier &&
                    (
                        refKind == Microsoft.CodeAnalysis.CSharp.SyntaxKind.InKeyword ||
                            this.PassesInArgumentWithoutConversion(argument)
                    ) {
                    return OutArgumentExpression("in", inIdentifier.Name)
                }
                return if refKind == Microsoft.CodeAnalysis.CSharp.SyntaxKind.InKeyword {
                    ReadOnlyAddressOf(translatedIn)
                } else {
                    translatedValue
                }
            }
            // A declared-nullable reference argument that C# flow analysis has
            // narrowed to non-null (e.g. a `string?` field read inside an
            // `if (field == null) … else …` guard) is passed by value, but G#
            // smart-casts narrow only LOCALS — the field/property keeps its `T?`
            // type, so a non-null `T` parameter rejects it (GS0156). The existing
            // receiver null-forgiveness pass already gates on flow-proven non-null
            // AND a declared-nullable reference symbol, so asserting `!!` here is
            // always runtime-safe and widens cleanly to a `T?` parameter too.
            // `nameof(x)` takes a name reference, not a value, so `nameof(x!!)`
            // is rejected (GS0190) — never assert inside a `nameof` argument.
            let isXunitNullAssertion = this.IsXunitNullAssertionArgument(argument)
            let argumentOperation IArgumentOperation? = this
                .context
                .SemanticModel
                .GetOperation(argument) as IArgumentOperation
            let argumentParameter IParameterSymbol? = this.GetArgumentParameter(argument)
            var paramsElementType ITypeSymbol? = nil
            var paramsParameter IParameterSymbol? = nil
            let expandedParamsArgument = argumentOperation == nil &&
                this.TryGetExpandedParamsElementTarget(
                    argument,
                    argumentParameter,
                    out paramsElementType,
                    out paramsParameter
                )
            let targetType ITypeSymbol? = if expandedParamsArgument {
                paramsElementType
            } else {
                TranslationContext.GetRawCSharpSymbolType(argumentParameter, RawRoslynTypeReason.OverloadResolution)
            }
            let targetParameter IParameterSymbol? = if expandedParamsArgument {
                paramsParameter
            } else {
                argumentParameter
            }
            let argumentLocal ILocalSymbol? = this.context.GetSymbolInfo(argument.Expression).Symbol as ILocalSymbol ??
                GetReferencedLocal(argumentOperation?.Value)
            let isFlowNarrowedLocal = argumentLocal != nil &&
                this.IsDominatedByNullCheckGuard(argument.Expression, argumentLocal)
            let targetIsPromotedMigratedSibling = targetParameter is {} siblingParameter &&
                this.FindMigratedSiblingOwnerCompilation(siblingParameter) != nil &&
                this.ShouldPromoteToNullableReference(siblingParameter)
            // Issue #4356: a `T?`-only-in-G# analyzer value passed where the
            // EMITTED parameter type is certainly non-null (a struct SyntaxToken,
            // or a reference parameter cs2gs does not promote to `T?`). Roslyn
            // sees the same non-null type on both sides, so the reference-type
            // test cannot tell; ForgiveNullableReferenceValue bridges it. An
            // expanded `params` argument has no IArgumentOperation of its own:
            // decide from the params ELEMENT target, and assert nothing when that
            // cannot be resolved — a missing `!!` fails to bind loudly, a wrong
            // one turns a legal nil into a throw.
            let analyzerNullableArgument = this.IsGSharpNullableAnalyzerExpression(argument.Expression)
            var targetRequiresNonNull bool
            if targetParameter != nil && targetType != nil {
                targetRequiresNonNull = (
                    this.TargetWillRemainNonNullableReference(targetType, targetParameter, argument.Expression) &&
                        !targetIsPromotedMigratedSibling &&
                        !this.IsObliviousImportedInferredTypeParameterTarget(targetParameter, argument.Expression)
                ) ||
                    (
                        analyzerNullableArgument &&
                            !targetIsPromotedMigratedSibling &&
                            this.AnalyzerBridgeTargetIsNonNull(targetType, targetParameter, argument.Expression)
                    )
            } else {
                targetRequiresNonNull = !analyzerNullableArgument
            }
            let hasUserDefinedConversion = this.GetUserDefinedConversionInputOperator(
                argument.Expression,
                targetType,
                out _
            ) != nil
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                !expandedParamsArgument &&
                this.TryBridgeStringArrayNullabilityArgument(
                    argument,
                    targetType,
                    targetParameter,
                    out var bridgedStringArray
                ) {
                return bridgedStringArray
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                !expandedParamsArgument &&
                this.TryBridgeMethodBaseInvokeParametersArgument(
                    argument,
                    targetType,
                    targetParameter,
                    out var bridgedMethodInvokeParameters
                ) {
                return bridgedMethodInvokeParameters
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                !expandedParamsArgument &&
                this.TryBridgePromotedParamsArrayArgument(
                    argument,
                    targetType,
                    targetParameter,
                    out var bridgedPromotedParamsArray
                ) {
                return bridgedPromotedParamsArray
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                !expandedParamsArgument &&
                this.TryBridgeAnnotatedGenericReferenceArgument(
                    argument,
                    targetType,
                    targetParameter,
                    out var bridgedAnnotatedGeneric
                ) {
                return bridgedAnnotatedGeneric
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                !expandedParamsArgument &&
                this.TryBridgeConstrainedNullableEnumerableArgument(
                    argument,
                    targetType,
                    targetParameter,
                    out var bridgedConstrainedEnumerable
                ) {
                return bridgedConstrainedEnumerable
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                !expandedParamsArgument &&
                this.TryBridgeObliviousNullableSequenceArgument(
                    argument,
                    targetType,
                    targetParameter,
                    out var bridgedObliviousSequence
                ) {
                return bridgedObliviousSequence
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                targetRequiresNonNull &&
                !isFlowNarrowedLocal &&
                !hasUserDefinedConversion &&
                this.ReceiverNeedsNullForgiveness(
                    argument.Expression,
                    widenedSinkNeedsNonNull: true,
                    widenedSinkInfersType: this.SinkInfersTypeFromValue(targetParameter, argument.Expression)
                ) {
                let unbridged GExpression? = this.TranslateExpression(argument.Expression)
                let reported GExpression? = this.ReportStoreBridge(
                    argument.Expression,
                    unbridged,
                    EnsureNonNullAssertion(unbridged),
                    targetParameter
                )
                if targetType != nil &&
                    this.TryWrapReadOnlyNotNullIfNotNullDelegateLocal(
                        argument.Expression,
                        reported,
                        targetType,
                        targetParameter
                    ) is {} wrappedAssertedDelegate {
                    return wrappedAssertedDelegate
                }
                return this.BridgeWidenedImplicitArrayConsumer(
                    argument.Expression,
                    reported,
                    targetType,
                    targetParameter
                )
            }
            // A C# argument whose declared numeric type differs from the type C#
            // implicitly converted it to at the call site (e.g. a `ushort` constant
            // passed where generic inference selected `int`, or a signed literal
            // passed to an unsigned parameter) may need that conversion made
            // explicit: gsc applies the implicit lossless-widening lattice and the
            // constant-expression narrowing at fixed parameters, but NOT a
            // non-constant narrowing/cross-sign value, nor a widening-only argument
            // to a generic CLR parameter (whose inference would fail — GS0159).
            // CoerceNumericArgumentToConverted (issue #1281) emits the bare operand
            // when gsc accepts the conversion on its own and keeps the explicit
            // `T(x)` wrap only where gsc still needs it.
            let exactCallable GExpression? = this.TranslateExactCallableArgument(argument)
            var translated GExpression? = this.CoerceCovariantArrayConversion(
                argument.Expression,
                this.CoercePointerConversion(
                    argument.Expression,
                    this.TranslateNumericCallArgument(
                        argument,
                        exactCallable ?? this.TranslateExpression(argument.Expression)
                    )
                )
            )
            if IsNullOrSuppressedNull(argument.Expression) &&
                targetParameter is IParameterSymbol{IsParams: true} pinnedParams &&
                ObliviousNullabilityAnalyzer.IsNullArgumentHierarchyPinned(
                    this.context.Compilation,
                    pinnedParams,
                    this.context.RepositoryCompilations ?? this.context.SiblingCompilations
                ) &&
                this.TryGetExpandedParamsElementTarget(argument, pinnedParams, out var pinnedElement, out _) &&
                pinnedElement != nil &&
                pinnedElement.IsReferenceType &&
                !NullabilityImportAdapter.IsDeclaredNullable(pinnedElement) {
                return DefaultValueExpression(this.typeMapper.Map(pinnedElement, this.context, argument.GetLocation()))
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                targetParameter is {} tupleParameter &&
                this.TryBridgeTupleValue(
                    argument.Expression,
                    translated,
                    targetType,
                    tupleParameter,
                    out var bridgedArgumentTuple
                ) {
                return bridgedArgumentTuple
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                this.TryBridgeImmutableArrayToNullableElement(
                    argument.Expression,
                    translated,
                    targetType,
                    targetParameter,
                    out var bridgedArgumentImmutableArray
                ) {
                return bridgedArgumentImmutableArray
            }
            if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                (targetRequiresNonNull || hasUserDefinedConversion) &&
                targetParameter is {} parameter &&
                targetType != nil {
                // A warning-level C# null passed through a substituted generic
                // slot needs the target's static type without a runtime check.
                translated = if IsNullOrSuppressedNull(argument.Expression) &&
                    targetType.IsReferenceType &&
                    (
                        parameter.ContainingAssembly?.Name == "Gsharp.Runtime.Values" ||
                            ContainsTypeParameter(
                                TranslationContext.GetRawCSharpParameterType(
                                    parameter.OriginalDefinition,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                            )
                    ) {
                    cast[GExpression](
                        DefaultValueExpression(
                            this.typeMapper.Map(
                                NullabilityImportAdapter.WithDeclaredNonNull(targetType),
                                this.context,
                                argument.Expression.GetLocation()
                            )
                        )
                    )
                } else {
                    this.ForgiveNullableReferenceValue(
                        argument.Expression,
                        translated,
                        targetType,
                        parameter,
                        includePromotedValue: true
                    )
                }
            } else if !IsNameOfArgument(argument) &&
                !isXunitNullAssertion &&
                targetParameter is {} nullableTargetParam &&
                targetType != nil {
                if this.TryGetEmittedNonNullGenericSlotType(
                    nullableTargetParam,
                    argument.Expression.GetLocation(),
                    out var nonNullGenericSlotType,
                    argument.Expression
                ) {
                    if IsNullOrSuppressedNull(argument.Expression) {
                        if translated is not DefaultValueExpression {
                            translated = DefaultValueExpression(nonNullGenericSlotType)
                        }
                    } else if !this.SinkInfersTypeFromValue(nullableTargetParam, argument.Expression) &&
                        !this.GSharpExpressionIsStaticallyNonNull(argument.Expression, translated) {
                        translated = ParenthesizedExpression(
                            BinaryExpression(translated, "??", DefaultValueExpression(nonNullGenericSlotType))
                        )
                    }
                }
                translated = this.BridgeWidenedImplicitArrayConsumer(
                    argument.Expression,
                    translated,
                    targetType,
                    nullableTargetParam
                )
            }
            return translated
        }

        private func IsImplicitReadOnlyConditionalArgument(
            argument ArgumentSyntax,
            conditional CSharpConditionalExpressionSyntax
        ) bool {
            // Roslyn can omit the argument operation. Compare the location type before conversion.
            let parameter = this.GetArgumentParameter(argument)
            return argument.RefKindKeyword.RawKind == 0 &&
                parameter != nil &&
                (parameter.RefKind == RefKind.In || parameter.RefKind == RefKind.RefReadOnlyParameter) &&
                SymbolEqualityComparer.Default.Equals(
                    this.context.GetRawCSharpExpressionType(conditional, RawRoslynTypeReason.OverloadResolution),
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                )
        }

        private func TranslateConditionalLocation(conditional CSharpConditionalExpressionSyntax) GExpression {
            return ConditionalLocationExpression(
                this.TranslateExpression(conditional.Condition)!!,
                this.TranslateConditionalLocationBranch(conditional.WhenTrue),
                this.TranslateConditionalLocationBranch(conditional.WhenFalse)
            )
        }

        private func TranslateConditionalLocationBranch(
            branch Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) GExpression {
            let location = (branch as RefExpressionSyntax)!!.Expression
            let (value, prologue) = this.TranslateConditionalValueBranch(
                location,
                () -> if UnwrapParenthesesAndSuppressions(location) is CSharpConditionalExpressionSyntax nested {
                    this.TranslateConditionalLocation(nested)
                } else {
                    WithoutNonNullAssertion(this.TranslateExpression(location))!!
                }
            )
            return if prologue.Count == 0 { value!! } else { cast[GExpression](BlockExpression(prologue, value)) }
        }

        // Issue #3644: resolves the element contract an argument binds to when
        // it sits in the EXPANDED tail of a `params T[]` /
        // `params ReadOnlySpan<T>` parameter. The single-argument DIRECT collection form
        // (`Path.Combine(paths)`) binds the parameter itself and is excluded.
        private func TryGetExpandedParamsElementTarget(
            argument ArgumentSyntax,
            parameter IParameterSymbol?,
            out elementType ITypeSymbol?,
            out paramsParameter IParameterSymbol?
        ) bool {
            elementType = nil
            paramsParameter = nil
            if argument.NameColon != nil ||
                argument.Parent is not BaseArgumentListSyntax argumentList ||
                parameter?.IsParams != true {
                return false
            }
            let candidateElementType ITypeSymbol? = GetParamsElementType(parameter)
            if candidateElementType == nil || argumentList.Arguments.IndexOf(argument) < parameter.Ordinal {
                return false
            }
            if (
                this.context.SemanticModel.GetOperation(argument) is IArgumentOperation and
                    {ArgumentKind: ArgumentKind.Explicit}
            ) {
                return false
            }
            let callArguments = switch this.context.SemanticModel.GetOperation(argumentList.Parent!!) {
                case invocation is IInvocationOperation: invocation.Arguments
                case creation is IObjectCreationOperation: creation.Arguments
                case propertyReference is IPropertyReferenceOperation: propertyReference.Arguments
                default: default(ImmutableArray[IArgumentOperation])
            }
            if !callArguments.IsDefaultOrEmpty &&
                callArguments.FirstOrDefault(
                    (candidate IArgumentOperation) -> candidate.Parameter?.Name == parameter.Name
                ) is {} paramsArgument {
                if paramsArgument.ArgumentKind is not(ArgumentKind.ParamArray or ArgumentKind.ParamCollection) {
                    return false
                }
                elementType = candidateElementType
                paramsParameter = parameter
                return true
            }
            if argumentList.Arguments.Count == parameter.Ordinal + 1 {
                let sourceTypeType = this.context.GetRawCSharpExpressionType(
                    argument.Expression,
                    RawRoslynTypeReason.OverloadResolution
                )
                let sourceTypeConvertedType = this.context.GetRawCSharpConvertedType(
                    argument.Expression,
                    RawRoslynTypeReason.OverloadResolution
                )
                if SymbolEqualityComparer.Default.Equals(
                    sourceTypeType,
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                ) ||
                    SymbolEqualityComparer.Default.Equals(
                        sourceTypeConvertedType,
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                    ) {
                    return false
                }
            }
            elementType = candidateElementType
            paramsParameter = parameter
            return true
        }

        private func TryGetCollectionInitializerArgumentTarget(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            index int32,
            projectedMethod IMethodSymbol?,
            boundMethod IMethodSymbol?,
            out targetType ITypeSymbol?,
            out targetParameter IParameterSymbol?
        ) bool {
            targetType = nil
            // Issue #5563: the property reads in the condition kill a fact on the `out` parameter (ADR-0208 R16).
            // A local keeps the fact.
            let parameter IParameterSymbol? = if index < projectedMethod!!.Parameters.Length {
                projectedMethod!!.Parameters[index]
            } else {
                projectedMethod!!.Parameters.LastOrDefault()
            }
            targetParameter = parameter
            if parameter == nil || (index >= projectedMethod!!.Parameters.Length && !parameter.IsParams) {
                return false
            }
            targetType = TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
            let boundParameter IParameterSymbol? = if index < boundMethod!!.Parameters.Length {
                boundMethod!!.Parameters[index]
            } else {
                boundMethod!!.Parameters.LastOrDefault()
            }
            let paramsElementType ITypeSymbol? = GetParamsElementType(parameter)
            let valueTypeType = this.context.GetRawCSharpExpressionType(value, RawRoslynTypeReason.OverloadResolution)
            let valueTypeConvertedType = this.context.GetRawCSharpConvertedType(
                value,
                RawRoslynTypeReason.OverloadResolution
            )
            let sourceType ITypeSymbol? = valueTypeType ?? valueTypeConvertedType
            let directCollectionForm = sourceType != nil &&
                boundParameter != nil &&
                this
                    .context
                    .Compilation
                    .ClassifyConversion(
                        sourceType,
                        TranslationContext.GetRawCSharpParameterType(
                            boundParameter,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
                    .IsImplicit
            if paramsElementType != nil && (index >= boundMethod!!.Parameters.Length || !directCollectionForm) {
                targetType = paramsElementType
            }
            return true
        }

        // ADR-0060: whether this argument binds (implicitly, in C#) to an `in`
        // parameter of a SOURCE-declared method — one that migrates to a G#
        // func, where a variable argument keeps the explicit `in` spelling.
        // Metadata-imported targets are excluded: like any plain argument
        // (issue #4400), gsc passes them by implicit readonly reference.
        private func TargetsSourceDeclaredInParameter(argument ArgumentSyntax) bool -> this
            .context
            .SemanticModel
            .GetOperation(argument) is IArgumentOperation{Parameter: {} parameter} &&
            (parameter.RefKind == RefKind.In || parameter.RefKind == RefKind.RefReadOnlyParameter) &&
            !parameter.ContainingSymbol.DeclaringSyntaxReferences.IsDefaultOrEmpty

        // Issue #5582: whether `TranslateArgumentValue` passes this argument's storage with no `!!`: a `ref`,
        // `out` or `in` argument (an author's `!` is dropped), or an implicit argument at a source-declared
        // `in` parameter, unless it keeps an author's `!` (only a variable that takes the `in` spelling drops it).
        private func PassesArgumentStorageUnasserted(argument ArgumentSyntax) bool {
            if argument.RefKindKeyword.RawKind != 0 {
                return true
            }
            if !this.TargetsSourceDeclaredInParameter(argument) {
                return false
            }
            return Unparenthesize(argument.Expression) is not PostfixUnaryExpressionSyntax suppression ||
                !suppression.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression) ||
                Unparenthesize(suppression.Operand) is IdentifierNameSyntax &&
                this.PassesInArgumentWithoutConversion(argument)
        }

        // Issue #4400: C# passes an implicit `in` argument by reference only
        // when it is variable storage that already has the parameter's type
        // (nullability included: `string` at `in string?` is not an exact
        // pointee for an explicit G# `in`).
        // A converted argument (`int` local at an `in long` parameter) is
        // converted and spilled, and a property or constant is an rvalue, so
        // each must stay a plain value: an explicit G# `in` demands an lvalue
        // of the parameter type (GS0154 / GS9001).
        private func PassesInArgumentWithoutConversion(argument ArgumentSyntax) bool -> this
            .context
            .SemanticModel
            .GetOperation(argument) is IArgumentOperation operation &&
            this.PassesInArgumentWithoutConversion(operation)

        private func PassesInArgumentWithoutConversion(argument IArgumentOperation) bool ->
        argument is {Parameter: {} parameter, Value: {} value} &&
            IsVariableStorageOperation(value) &&
            SymbolEqualityComparer.IncludeNullability.Equals(
                TranslationContext.GetRawCSharpOpType(value, RawRoslynTypeReason.OverloadResolution),
                TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
            )

        private func PassesImplicitReadOnlyAliasWithoutConversion(argument IArgumentOperation) bool ->
        argument is {Parameter: {} parameter, Value: {} value} &&
            IsReadOnlyAddressableStorageOperation(value) &&
            SymbolEqualityComparer.IncludeNullability.Equals(
                TranslationContext.GetRawCSharpOpType(value, RawRoslynTypeReason.OverloadResolution),
                TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
            )

        private func IsReadOnlyAddressableStorageOperation(value IOperation?) bool -> switch value {
            case local is ILocalReferenceOperation: !local.Local.IsConst
            case _ is IParameterReferenceOperation or
                _ is IArrayElementReferenceOperation or
                _ is IInstanceReferenceOperation: true
            case invocation is IInvocationOperation: invocation.TargetMethod.ReturnsByRef ||
                invocation.TargetMethod.ReturnsByRefReadonly
            case property is IPropertyReferenceOperation: property.Property.ReturnsByRef ||
                property.Property.ReturnsByRefReadonly
            case conditional is IConditionalOperation: conditional.IsRef &&
                SymbolEqualityComparer.IncludeNullability.Equals(
                    TranslationContext.GetRawCSharpOpType(conditional.WhenTrue, RawRoslynTypeReason.OverloadResolution),
                    TranslationContext.GetRawCSharpOpType(conditional.WhenFalse, RawRoslynTypeReason.OverloadResolution)
                ) &&
                this.IsReadOnlyAddressableStorageOperation(conditional.WhenTrue) &&
                this.IsReadOnlyAddressableStorageOperation(conditional.WhenFalse)
            case field is IFieldReferenceOperation: !field.Field.IsConst &&
                (
                    field.Instance == nil ||
                        TranslationContext
                            .GetRawCSharpOpType(field.Instance!!, RawRoslynTypeReason.OverloadResolution)
                            ?.IsReferenceType == true ||
                        TranslationContext.GetRawCSharpOpType(
                            field.Instance!!,
                            RawRoslynTypeReason.OverloadResolution
                        ) is IPointerTypeSymbol ||
                        this.IsPointerStorageSyntax(field.Syntax) ||
                        this.IsReadOnlyAddressableStorageOperation(field.Instance)
                )
            default: value != nil && value.Kind == OperationKind.None && this.IsPointerStorageSyntax(value.Syntax)
        }

        private func IsPointerStorageSyntax(syntax Microsoft.CodeAnalysis.SyntaxNode?) bool {
            let unwrapped = Unparenthesize(syntax as Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax)
            return (
                unwrapped is PrefixUnaryExpressionSyntax ptr &&
                    ptr.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.PointerIndirectionExpression)
            ) ||
                (
                    unwrapped is MemberAccessExpressionSyntax ptrMember &&
                        ptrMember.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.PointerMemberAccessExpression)
                ) ||
                (
                    unwrapped is ElementAccessExpressionSyntax ptrElem &&
                        this.context.GetRawCSharpExpressionType(
                            ptrElem.Expression,
                            RawRoslynTypeReason.OverloadResolution
                        ) is IPointerTypeSymbol
                )
        }

        private func IsVariableStorageOperation(value IOperation?) bool ->
        value is ILocalReferenceOperation &&
            value.Local.IsConst == false ||
            value is IParameterReferenceOperation ||
            value is IFieldReferenceOperation &&
            value.Field.IsConst == false

        // Issue #3414: Roslyn has already fixed the converted delegate signature
        // at a direct argument. Preserve it when the callable's natural signature
        // differs, instead of leaving gsc to materialize the wrong delegate ABI.
        private func TranslateExactCallableArgument(argument ArgumentSyntax) GExpression? {
            let expression Microsoft
                .CodeAnalysis
                .CSharp
                .Syntax
                .ExpressionSyntax? = StripParentheses(argument.Expression)
            this.TryGetEffectiveArgumentDelegateInvoke(argument, out var effectiveInvoke)
            if expression is AnonymousFunctionExpressionSyntax lambda &&
                (effectiveInvoke != nil || this.TryGetConvertedDelegateInvoke(lambda, out effectiveInvoke)) {
                return this.typeMapper.WithMetadataImportCollisionQualification(
                    () -> if this.LambdaNeedsExactTarget(lambda, effectiveInvoke) {
                        this.TranslateLambdaWithDelegateType(lambda, effectiveInvoke)
                    } else {
                        this.TranslateLambdaWithDelegateType(lambda)
                    }
                )
            }
            if this.TryGetMethodGroupArgument(
                argument,
                out var method,
                out var methodGroupInvoke,
                out var isImplicitGroupConversion
            ) &&
                (if effectiveInvoke == nil { (effectiveInvoke = methodGroupInvoke) } else { effectiveInvoke }) != nil {
                method = this.ProjectMethodGroupThroughInvoke(
                    argument,
                    method,
                    effectiveInvoke,
                    out var projectedMethodGroup
                )
                let needsPromotedSelectorReturnBridge = this.MethodGroupNeedsPromotedSelectorReturnBridge(
                    argument,
                    method,
                    effectiveInvoke
                )
                if method == nil ||
                    (
                        !projectedMethodGroup &&
                            !needsPromotedSelectorReturnBridge &&
                            !MethodGroupNeedsExactTarget(method, effectiveInvoke, isImplicitGroupConversion)
                    ) {
                    return nil
                }
                return this.typeMapper.WithMetadataImportCollisionQualification(
                    () -> this.TranslateExactMethodGroupArgument(
                        expression,
                        method,
                        effectiveInvoke,
                        assertNonNullResult: needsPromotedSelectorReturnBridge
                    )
                )
            }
            if effectiveInvoke != nil && expression is IdentifierNameSyntax {
                let targetParam IParameterSymbol? = this.GetArgumentParameter(argument)
                if this.TryWrapReadOnlyNotNullIfNotNullDelegateLocal(
                    argument.Expression,
                    this.TranslateExpression(argument.Expression),
                    effectiveInvoke.ContainingType,
                    targetParam
                ) is {} wrappedLocal {
                    return wrappedLocal
                }
            }
            return nil
        }

        private func TryGetEffectiveArgumentDelegateInvoke(argument ArgumentSyntax, out invoke IMethodSymbol?) bool {
            invoke = nil
            let parameter IParameterSymbol? = this.GetArgumentParameter(argument)
            var targetType ITypeSymbol? = TranslationContext.GetRawCSharpSymbolType(
                parameter,
                RawRoslynTypeReason.OverloadResolution
            )
            if parameter != nil &&
                this.TryGetExpandedParamsElementTarget(argument, parameter, out var paramsElementType, out _) {
                targetType = paramsElementType
            }
            if parameter != nil {
                targetType = this.TryProjectErasedGenericDelegateType(parameter, targetType) ?? targetType
            }
            invoke = GetDelegateInvokeMethod(targetType)
            return invoke != nil
        }

        private func ProjectMethodGroupThroughInvoke(
            argument ArgumentSyntax,
            method IMethodSymbol?,
            invoke IMethodSymbol?,
            out changed bool
        ) IMethodSymbol? {
            changed = false
            if method!!.Parameters.Length != invoke!!.Parameters.Length {
                return method
            }
            var projectedMethod IMethodSymbol? = method
            if method!!.ContainingType is {} containingType {
                let containingTypes = NamedTypeAndContainingTypes(containingType).ToImmutableArray()
                let containingArguments = containingTypes
                    .SelectMany(
                        func(type INamedTypeSymbol) IEnumerable[ITypeSymbol] {
                            return type.TypeArguments
                        }
                    )
                    .ToImmutableArray()
                let containingParameters = containingTypes
                    .SelectMany(
                        func(type INamedTypeSymbol) IEnumerable[ITypeParameterSymbol] {
                            return type.OriginalDefinition.TypeParameters
                        }
                    )
                    .ToImmutableArray()
                let replacements = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                for var typeIndex = 0; typeIndex < containingParameters.Length; typeIndex++ {
                    let typeParameter = containingParameters[typeIndex]
                    var observedProjection ITypeSymbol? = nil
                    for var parameterIndex = 0; parameterIndex < method!!.Parameters.Length; parameterIndex++ {
                        let hasProjectedArgument = TryGetProjectedTypeArgument(
                            TranslationContext.GetRawCSharpParameterType(
                                method!!.OriginalDefinition.Parameters[parameterIndex],
                                RawRoslynTypeReason.OverloadResolution
                            ),
                            TranslationContext.GetRawCSharpParameterType(
                                invoke!!.Parameters[parameterIndex],
                                RawRoslynTypeReason.OverloadResolution
                            ),
                            typeParameter,
                            this.context.Compilation,
                            out var projectedArgument,
                            out var conflictingProjection
                        )
                        if conflictingProjection {
                            this.context.ReportUnsupported(
                                argument,
                                "projected delegate adaptation found conflicting types for type parameter '${typeParameter.Name}'."
                            )
                            return nil
                        }
                        if !hasProjectedArgument {
                            continue
                        }
                        if observedProjection != nil &&
                            !SymbolEqualityComparer.IncludeNullability.Equals(observedProjection, projectedArgument) {
                            this.context.ReportUnsupported(
                                argument,
                                "projected delegate adaptation found conflicting types for type parameter '${typeParameter.Name}'."
                            )
                            return nil
                        }
                        observedProjection = projectedArgument
                    }
                    let hasProjectedReturn = TryGetProjectedTypeArgument(
                        TranslationContext.GetRawCSharpReturnType(
                            method!!.OriginalDefinition,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        TranslationContext.GetRawCSharpReturnType(invoke!!, RawRoslynTypeReason.OverloadResolution),
                        typeParameter,
                        this.context.Compilation,
                        out var projectedReturn,
                        out var conflictingReturn
                    )
                    if conflictingReturn ||
                        (
                            hasProjectedReturn &&
                                observedProjection != nil &&
                                !SymbolEqualityComparer.IncludeNullability.Equals(observedProjection, projectedReturn)
                        ) {
                        this.context.ReportUnsupported(
                            argument,
                            "projected delegate adaptation found conflicting types for type parameter '${typeParameter.Name}'."
                        )
                        return nil
                    }
                    if hasProjectedReturn {
                        observedProjection = projectedReturn
                    }
                    if observedProjection == nil ||
                        SymbolEqualityComparer.IncludeNullability.Equals(
                            containingArguments[typeIndex],
                            observedProjection
                        ) {
                        continue
                    }
                    if NullabilityImportAdapter.IsDeclaredNullable(observedProjection) &&
                        NullableTypeArgumentViolatesTranslatedConstraints(typeParameter) {
                        this.context.ReportUnsupported(
                            argument,
                            "projected delegate adaptation requires nullable type parameter '${typeParameter.Name}', but its translated constraints do not admit nullable type arguments."
                        )
                        return nil
                    }
                    replacements.Add(typeParameter, observedProjection)
                    changed = true
                }
                if changed {
                    let projectedContainingType = ProjectNamedType(containingType, replacements)
                    projectedMethod = this.GetProjectedMember(projectedContainingType, method) as IMethodSymbol
                    if projectedMethod == nil {
                        this.context.ReportUnsupported(
                            argument,
                            "could not project method group '${method!!.Name}' through translated containing type '$projectedContainingType'."
                        )
                        return nil
                    }
                }
            }
            if !method!!.IsGenericMethod {
                return projectedMethod
            }
            let typeArguments = method!!.TypeArguments.ToArray()
            for var typeIndex = 0; typeIndex < method!!.TypeParameters.Length; typeIndex++ {
                let typeParameter = projectedMethod!!.ConstructedFrom.TypeParameters[typeIndex]
                var observedProjection ITypeSymbol? = nil
                for var parameterIndex = 0; parameterIndex < method!!.Parameters.Length; parameterIndex++ {
                    let hasProjectedArgument = TryGetProjectedTypeArgument(
                        TranslationContext.GetRawCSharpParameterType(
                            projectedMethod!!.ConstructedFrom.Parameters[parameterIndex],
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        TranslationContext.GetRawCSharpParameterType(
                            invoke!!.Parameters[parameterIndex],
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        typeParameter,
                        this.context.Compilation,
                        out var projectedArgument,
                        out var conflictingProjection
                    )
                    if conflictingProjection {
                        this.context.ReportUnsupported(
                            argument,
                            "projected delegate adaptation found conflicting types for type parameter '${typeParameter.Name}'."
                        )
                        return nil
                    }
                    if !hasProjectedArgument {
                        continue
                    }
                    if observedProjection != nil &&
                        !SymbolEqualityComparer.IncludeNullability.Equals(observedProjection, projectedArgument) {
                        this.context.ReportUnsupported(
                            argument,
                            "projected delegate adaptation found conflicting types for type parameter '${typeParameter.Name}'."
                        )
                        return nil
                    }
                    observedProjection = projectedArgument
                }
                let hasProjectedReturn = TryGetProjectedTypeArgument(
                    TranslationContext.GetRawCSharpReturnType(
                        projectedMethod!!.ConstructedFrom,
                        RawRoslynTypeReason.OverloadResolution
                    ),
                    TranslationContext.GetRawCSharpReturnType(invoke!!, RawRoslynTypeReason.OverloadResolution),
                    typeParameter,
                    this.context.Compilation,
                    out var projectedReturn,
                    out var conflictingReturn
                )
                if conflictingReturn ||
                    (
                        hasProjectedReturn &&
                            observedProjection != nil &&
                            !SymbolEqualityComparer.IncludeNullability.Equals(observedProjection, projectedReturn)
                    ) {
                    this.context.ReportUnsupported(
                        argument,
                        "projected delegate adaptation found conflicting types for type parameter '${typeParameter.Name}'."
                    )
                    return nil
                }
                if hasProjectedReturn {
                    observedProjection = projectedReturn
                }
                if observedProjection == nil ||
                    SymbolEqualityComparer.IncludeNullability.Equals(typeArguments[typeIndex], observedProjection) {
                    continue
                }
                if NullabilityImportAdapter.IsDeclaredNullable(observedProjection) &&
                    NullableTypeArgumentViolatesTranslatedConstraints(typeParameter) {
                    this.context.ReportUnsupported(
                        argument,
                        "projected delegate adaptation requires nullable type parameter '${typeParameter.Name}', but its translated constraints do not admit nullable type arguments."
                    )
                    return nil
                }
                typeArguments[typeIndex] = observedProjection
                changed = true
            }
            return if changed { projectedMethod!!.ConstructedFrom.Construct(typeArguments) } else { method }
        }

        private func TryGetMethodGroupArgument(
            argument ArgumentSyntax,
            out method IMethodSymbol?,
            out invoke IMethodSymbol?,
            out isImplicitConversion bool
        ) bool {
            method = nil
            invoke = nil
            isImplicitConversion = false
            if this.context.SemanticModel.GetOperation(argument) is not IArgumentOperation argumentOperation ||
                argumentOperation.Value is not IDelegateCreationOperation delegateCreation ||
                delegateCreation.Target is not IMethodReferenceOperation methodReference ||
                TranslationContext.GetRawCSharpOpType(
                    delegateCreation,
                    RawRoslynTypeReason.OverloadResolution
                ) is not INamedTypeSymbol delegateType {
                return false
            }
            // Issue #3505 (fixed): gsc now binds reference-variant method
            // groups AT native function-type slots too (the resolved group is
            // built at the target type, so emit is a plain target-typed
            // ldftn+newobj), and rejects the unsound value-type variance C#
            // never allowed either. Variance-direct emission is therefore
            // safe for imported and source-defined callees alike; the A5
            // imported-callee carve-out is retired.
            isImplicitConversion = delegateCreation.IsImplicit
            method = methodReference.Method
            invoke = delegateType.DelegateInvokeMethod
            return method != nil && invoke != nil
        }

        private func TryGetConvertedDelegateInvoke(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            out invoke IMethodSymbol?
        ) bool {
            invoke = GetDelegateInvokeMethod(
                this.context.GetRawCSharpConvertedType(expression, RawRoslynTypeReason.OverloadResolution)
            )
            return invoke != nil
        }

        private func LambdaResultNeedsExactTarget(
            lambda AnonymousFunctionExpressionSyntax,
            invoke IMethodSymbol?
        ) bool {
            if invoke!!.ReturnsVoid {
                return false
            }
            let targetResult ITypeSymbol? = GetLambdaResultTargetType(lambda, invoke)
            if targetResult == nil {
                return false
            }
            return GetLambdaResultExpressions(lambda).Any(
                (result Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) -> {
                    if IsNullOrDefaultLiteral(result) &&
                        this.TryGetEmittedNonNullLambdaReturnSlotType(lambda, result.GetLocation(), out _) {
                        return true
                    }
                    let resultType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        result,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    return resultType != nil &&
                        (
                            !SymbolEqualityComparer.Default.Equals(resultType, targetResult) ||
                                (
                                    !SymbolEqualityComparer.IncludeNullability.Equals(resultType, targetResult) &&
                                        this.SlotTypeIsDeclared(invoke, result)
                                )
                        )
                }
            )
        }

        private func LambdaNeedsExactTarget(lambda AnonymousFunctionExpressionSyntax, invoke IMethodSymbol?) bool {
            let parameters IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.ParameterSyntax] = switch lambda {
                case simple is SimpleLambdaExpressionSyntax: cast[
                    IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.ParameterSyntax]
                ]([]Microsoft.CodeAnalysis.CSharp.Syntax.ParameterSyntax{simple.Parameter})
                case parenthesized is ParenthesizedLambdaExpressionSyntax: parenthesized.ParameterList.Parameters
                case anonymous is AnonymousMethodExpressionSyntax when anonymous.ParameterList != nil: anonymous
                    .ParameterList!!
                    .Parameters
                default: cast[IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.ParameterSyntax]](
                    Array.Empty[Microsoft.CodeAnalysis.CSharp.Syntax.ParameterSyntax]()
                )
            }
            if parameters.Count != invoke!!.Parameters.Length {
                return true
            }
            for var index = 0; index < parameters.Count; index++ {
                if this.context.GetDeclaredSymbol(parameters[index]) is not IParameterSymbol parameter ||
                    parameter.RefKind != invoke!!.Parameters[index].RefKind ||
                    !SymbolEqualityComparer.IncludeNullability.Equals(
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                        TranslationContext.GetRawCSharpParameterType(
                            invoke!!.Parameters[index],
                            RawRoslynTypeReason.OverloadResolution
                        )
                    ) {
                    return true
                }
            }
            if !this.IsExpressionTreeLambda(lambda) {
                return this.LambdaResultNeedsExactTarget(lambda, invoke)
            }
            return GetLambdaResultExpressions(lambda).Any(
                (result Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) -> {
                    let projected ITypeSymbol? = this
                        .effectiveTypes
                        .GetExpressionType(result)
                        .StructuralProjectedRoslynType
                    let original ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        result,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    return projected != nil && !SymbolEqualityComparer.IncludeNullability.Equals(projected, original)
                }
            )
        }

        private func TranslateExactMethodGroupArgument(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            method IMethodSymbol?,
            invoke IMethodSymbol?,
            assertNonNullResult bool = false
        ) GExpression {
            let wrapperParameterNames = HashSet[string](StringComparer.Ordinal)
            let parameters = List[Parameter](invoke!!.Parameters.Length)
            let arguments = List[GExpression](invoke!!.Parameters.Length + 1)
            var target GExpression? = nil
            let original IMethodSymbol? = method!!.ReducedFrom ?? method
            if original!!.IsExtensionMethod {
                this.typeMapper.TrackExtensionMethodNamespace(original)
            }
            if expression is MemberAccessExpressionSyntax extensionMember &&
                original!!.IsExtensionMethod &&
                !(this.context.GetSymbolInfo(extensionMember.Expression).Symbol is INamedTypeSymbol) &&
                (
                    method!!.MethodKind == MethodKind.ReducedExtension ||
                        original!!.Parameters.Length == invoke!!.Parameters.Length +
                        1
                ) {
                // Target the emitted G# shape: migrated source extensions use
                // receiver syntax unless only a static helper survives.
                let sourceDefined = !original!!.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                    this
                        .KnownCompilations()
                        .Any(
                            (compilation CSharpCompilation) -> SameAssembly(
                                compilation.Assembly,
                                original!!.ContainingAssembly
                            )
                        )
                let topLevelGSharpExtension = original!!.ContainingType?.Name == "<Program>"
                let useStaticHelper = this.TryGetStaticExtensionHelper(original, out _, out var helperName) ||
                    (!sourceDefined && !topLevelGSharpExtension)
                var receiver GExpression?
                if useStaticHelper {
                    receiver = this.ForgiveNullableReferenceValue(
                        extensionMember.Expression,
                        this.TranslateExpression(extensionMember.Expression),
                        TranslationContext.GetRawCSharpParameterType(
                            original!!.Parameters[0],
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        original!!.Parameters[0],
                        includePromotedValue: true
                    )
                    receiver = this.CaptureMethodGroupReceiver(receiver, extensionMember.Expression)
                    arguments.Add(PassStaticExtensionHelperReceiver(receiver, original)!!)
                    target = MemberAccessExpression(
                        this.StaticQualifierReceiver(original!!.ContainingType, expression.GetLocation()),
                        helperName ?? this.EmittedName(original, original!!.Name)
                    )
                } else {
                    let translatedReceiver GExpression? = if this.MemberBindsToNullableThisExtension(extensionMember) {
                        this.TranslateExpression(extensionMember.Expression)
                    } else {
                        this.TranslateReceiverWithNullForgiveness(extensionMember.Expression)
                    }
                    receiver = this.CaptureMethodGroupReceiver(translatedReceiver, extensionMember.Expression)
                    target = MemberAccessExpression(receiver, this.EmittedName(original, original!!.Name))
                }
            }
            target ??= this.TranslateMethodGroupInvocationTarget(expression, method)
            ReserveMethodGroupReceiverName(target, wrapperParameterNames)
            // At this point `arguments` holds only a captured receiver (the
            // static-extension-helper shape); reserve its root identifier too.
            for receiverArgument in arguments {
                ReserveMethodGroupReceiverName(receiverArgument, wrapperParameterNames)
            }
            let wrapperNameParameters = MethodGroupWrapperNameParameters(method, invoke)
            for var index = 0; index < invoke!!.Parameters.Length; index++ {
                let invokeParameter = invoke!!.Parameters[index]
                let mapped = this.MapParameter(invokeParameter, expression, promoteNullability: false)
                let name string? = MethodGroupWrapperParameterName(
                    this.nameAllocator,
                    wrapperNameParameters,
                    index,
                    wrapperParameterNames
                )
                parameters.Add(Parameter(name, mapped.Type, mapped.IsVariadic, mapped.RefKind))
                var forwarded GExpression = IdentifierExpression(name)
                if invokeParameter.RefKind == RefKind.Ref || invokeParameter.RefKind == RefKind.Out {
                    forwarded = UnaryExpression("&", forwarded)
                }
                arguments.Add(forwarded)
            }
            let typeArguments IReadOnlyList[GTypeReference]? = if method!!.IsGenericMethod {
                method!!
                    .TypeArguments
                    .Select((type ITypeSymbol) -> this.typeMapper.Map(type, this.context, expression!!.GetLocation())!!)
                    .ToList()
            } else {
                default(List[GTypeReference]?)
            }
            let call = InvocationExpression(target, arguments, typeArguments)
            let returnType GTypeReference? = this.MapDelegateLikeReturnType(
                invoke,
                isAsync: false,
                expression!!.GetLocation()
            )
            // Issue #3468: the surrounding output uses arrow lambdas, so a
            // wrapper whose result type needs no pinning renders as the
            // concise arrow form `(path string) -> Target(path)`. Only two
            // shapes still need a body that fixes the delegate's result type:
            // a non-void delegate whose result differs from the method's
            // return (the explicit-return-type function literal widens the
            // returned value), and a void delegate wrapping a value-returning
            // method (the block statement discards the value). By-ref
            // parameters also keep the literal form.
            let hasByRefParameter = invoke!!.Parameters.Any(
                (parameter IParameterSymbol) -> parameter.RefKind == RefKind.Ref || parameter.RefKind == RefKind.Out
            )
            let resultMatches = if invoke!!.ReturnsVoid {
                method!!.ReturnsVoid
            } else {
                !method!!.ReturnsVoid &&
                    SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpReturnType(method!!, RawRoslynTypeReason.OverloadResolution),
                        TranslationContext.GetRawCSharpReturnType(invoke!!, RawRoslynTypeReason.OverloadResolution)
                    )
            }
            let callExpr GExpression = if assertNonNullResult {
                this.ReportStoreBridge(
                    expression,
                    call,
                    NonNullAssertionExpression(call),
                    invoke,
                    justification: InsertedNullAssertionJustification.TranslatorWidened
                )!!
            } else {
                call
            }
            if !hasByRefParameter && resultMatches {
                return LambdaExpression(parameters, expressionBody: callExpr)
            }
            let statements = if returnType == nil {
                []GStatement{ExpressionStatement(callExpr)}
            } else {
                []GStatement{ReturnStatement(callExpr)}
            }
            return LambdaExpression(
                parameters,
                blockBody: BlockStatement(statements),
                returnType: returnType,
                isFunctionLiteral: true
            )
        }

        private func TranslateMethodGroupInvocationTarget(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            method IMethodSymbol?
        ) GExpression? {
            if expression is SimpleNameSyntax simpleName &&
                this.TryTranslateLiftedLocalFunctionReference(simpleName, out var liftedReference) {
                return liftedReference
            }
            if method!!.IsStatic &&
                method!!.MethodKind != MethodKind.LocalFunction &&
                method!!.ContainingType is {IsImplicitlyDeclared: false} owner &&
                !SymbolEqualityComparer.Default.Equals(owner.OriginalDefinition, this.entryType?.OriginalDefinition) {
                return MemberAccessExpression(
                    this.StaticQualifierReceiver(owner, expression!!.GetLocation()),
                    this.EmittedName(method, method!!.Name)
                )
            }
            if expression is IdentifierNameSyntax identifier &&
                !method!!.IsStatic &&
                method!!.MethodKind == MethodKind.Ordinary {
                return MemberAccessExpression(
                    ThisExpression(),
                    this.EmittedName(method, identifier.Identifier.ValueText)
                )
            }
            if expression is MemberAccessExpressionSyntax member &&
                !method!!.IsStatic &&
                !this.TryGetStaticExtensionHelper(method, out _, out _) {
                if member.Expression is BaseExpressionSyntax {
                    if method!!.Name == "Deconstruct" &&
                        this.TryGetImportedBaseDeconstructHelperName(member, method!!, out var baseHelperName) {
                        return MemberAccessExpression(ThisExpression(), baseHelperName)
                    }
                    return MemberAccessExpression(
                        IdentifierExpression("base"),
                        this.EmittedName(method, member.Name.Identifier.ValueText)
                    )
                }
                let receiver GExpression? = this.CaptureMethodGroupReceiver(
                    this.TranslateReceiverWithNullForgiveness(member.Expression),
                    member.Expression
                )
                return MemberAccessExpression(receiver, this.EmittedName(method, member.Name.Identifier.ValueText))
            }
            return this.TranslateExpression(expression)
        }

        private func IsXunitNullAssertionArgument(argument ArgumentSyntax) bool {
            if argument.Parent?.Parent is not InvocationExpressionSyntax invocation {
                return false
            }
            // Issue #4116: `Assert.Equal<T>(T, T)`/`Assert.NotEqual<T>(T, T)`
            // carry no non-null constraint on `T` in xunit's own signature —
            // comparing a value against a legitimately-null expected/actual
            // result (e.g. a reflected `ParameterInfo.DefaultValue` for a
            // nilable-defaulted parameter) is exactly what they exist to do.
            // Before this, only `Assert.Null`/`Assert.NotNull` were exempted
            // here, so gsc's oblivious-forwarding bridge treated `Equal`'s
            // arguments as flowing into a non-null sink and forced a G# `!!`
            // runtime assertion on a value that is null by design — throwing
            // an NRE instead of comparing the legitimate `nil`.
            // The namespace check must pin the EXACT top-level `Xunit`
            // namespace (`global::Xunit`), not merely a namespace whose last
            // segment happens to be named "Xunit" (e.g. `Company.Xunit`,
            // some other vendor's assertion library). Matching by leaf
            // `.Name` alone would exempt an unrelated imported
            // `Company.Xunit.Assert.Equal`'s non-null parameter from the
            // forced-bridge, silently leaving a nullable G# value passed to
            // whatever real non-null sink that method has. Mirrors the same
            // "outer namespace is global" check CSharpTypeMapper already
            // applies for an exact `System` match.
            return (
                this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol and
                    {
                        Name: "Null" or "NotNull" or "Equal" or "NotEqual",
                        ContainingType: {Name: "Assert"},
                        ContainingNamespace: {Name: "Xunit", ContainingNamespace: {IsGlobalNamespace: true}}
                    }
            )
        }

        // Coerce an argument expression to the numeric type C# implicitly converted
        // it to at the call site, when that converted type differs from the
        // expression's own numeric type AND gsc would not perform that conversion
        // implicitly. Issue #1281: gsc already widens (ADR-0044) and constant-narrows
        // (C# §10.2.11) at a concrete numeric parameter, so the explicit G# wrap is
        // emitted only for the residual cases gsc still rejects — a non-constant
        // narrowing/cross-sign value, or a widening argument bound to a generic
        // (type-parameter) parameter.
        private func CoerceNumericArgumentToConverted(argument ArgumentSyntax, translated GExpression?) GExpression? {
            let expression = argument.Expression
            let sourceType = this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.OverloadResolution)
            let convertedType = this.context.GetRawCSharpConvertedType(
                expression,
                RawRoslynTypeReason.OverloadResolution
            )
            if sourceType != nil &&
                convertedType != nil &&
                EnumUnderlying(sourceType) != nil &&
                this.context.Compilation.ClassifyConversion(sourceType, convertedType).IsBoxing &&
                this.HasNumericEnumOverload(argument) {
                // G# can rank a numeric overload ahead of the boxing conversion that C# selected.
                return ConversionExpression(
                    this.typeMapper.Map(convertedType, this.context, expression.GetLocation()),
                    translated,
                    isCheckedReferenceCast: convertedType.SpecialType != SpecialType.System_Object
                )
            }
            return this.CoerceNumericArgumentToConverted(
                expression,
                translated,
                convertedType,
                this.TargetsConcreteNumericParameter(argument)
            )
        }

        private func HasNumericEnumOverload(argument ArgumentSyntax) bool {
            if argument.Parent is not BaseArgumentListSyntax list {
                return false
            }
            let call = list.Parent
            let selected = this.context.GetSymbolInfo(call).Symbol
            if selected == nil {
                return false
            }
            let candidates IEnumerable[ISymbol] = switch call {
                case invocation is InvocationExpressionSyntax:
                this.context.SemanticModel.GetMemberGroup(invocation.Expression)
                case BaseObjectCreationExpressionSyntax when selected is IMethodSymbol ctor:
                ctor.ContainingType.InstanceConstructors
                case ConstructorInitializerSyntax or
                    PrimaryConstructorBaseTypeSyntax when selected is IMethodSymbol ctor:
                ctor.ContainingType.InstanceConstructors
                case ElementAccessExpressionSyntax or ElementBindingExpressionSyntax when selected is
                IPropertySymbol{IsIndexer: true} indexer:
                indexer.ContainingType.GetMembers(indexer.Name).OfType[IPropertySymbol]()
                default: Enumerable.Empty[ISymbol]()
            }
            for candidate in candidates {
                if candidate.IsStatic != selected.IsStatic ||
                    !this.context.SemanticModel.IsAccessible(argument.SpanStart, candidate) {
                    continue
                }
                let parameters = switch candidate {
                    case method is IMethodSymbol: method.Parameters
                    case item is IPropertySymbol: item.Parameters
                    default: ImmutableArray[IParameterSymbol].Empty
                }
                let count = list.Arguments.Count
                if count < parameters.Count(
                    (parameter IParameterSymbol) -> !parameter.IsOptional && !parameter.IsParams
                ) ||
                    (count > parameters.Length && parameters.LastOrDefault()?.IsParams != true) {
                    continue
                }
                let slot = GetArgumentParameter(argument, parameters, false, nil)
                if slot == nil || slot.RefKind != RefKind.None {
                    continue
                }
                let type = TranslationContext.GetRawCSharpParameterType(slot, RawRoslynTypeReason.OverloadResolution)
                let argumentType = if slot.IsParams && type is IArrayTypeSymbol array {
                    array.ElementType
                } else {
                    type
                }
                if TryGetNumericKind(argumentType, out _) {
                    return true
                }
            }
            return false
        }

        private func CoerceNumericArgumentToConverted(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            translated GExpression?,
            convertedType ITypeSymbol?,
            targetsConcrete bool
        ) GExpression? {
            let sourceType = this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.OverloadResolution)
            let changesNumericType = TryGetNumericKind(sourceType, out var source) &&
                TryGetNumericKind(convertedType, out var target) &&
                source != target
            if changesNumericType && GSharpAcceptsImplicitNumericArgument(expression, source, target, targetsConcrete) {
                return translated
            }
            // A numeric literal is already retyped to its C# converted type by the
            // literal-translation path (a float-promoted literal becomes a float
            // literal `30.0`, ADR-0115 §B.12), so re-wrapping it here would double
            // up the conversion. Constant signed→unsigned literal retyping is still
            // applied below for integer targets.
            if expression is Microsoft.CodeAnalysis.CSharp.Syntax.LiteralExpressionSyntax literal &&
                literal.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.NumericLiteralExpression) {
                if changesNumericType && !targetsConcrete {
                    return this.CoerceOperandTo(translated, convertedType, expression.GetLocation())
                }
                return this.CoerceConstantToUnsigned(expression, translated)
            }
            if changesNumericType {
                return this.CoerceOperandTo(translated, convertedType, expression.GetLocation())
            }
            return translated
        }

        // Issue #1281: reports whether gsc applies, on its own, the implicit numeric
        // conversion C# performed on this argument — so the explicit G# conversion
        // wrap is redundant. True only when the source and C#-converted types are
        // differing numeric primitives, the argument binds to a CONCRETE numeric
        // parameter (a generic/type-parameter target still needs the wrap because
        // CLR-method inference does not unify widening-only numeric args), and the
        // conversion is either a gsc lossless widening (ADR-0044) or a constant
        // integer LITERAL whose value C# already proved fits the target type
        // (matching gsc's literal-only call-site constant folding, ADR-0129).
        private func GSharpAcceptsImplicitNumericArgument(argument ArgumentSyntax) bool {
            let expression = argument.Expression
            let infoType = this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.OverloadResolution)
            let infoConvertedType = this.context.GetRawCSharpConvertedType(
                expression,
                RawRoslynTypeReason.OverloadResolution
            )
            if !TryGetNumericKind(infoType, out var source) ||
                !TryGetNumericKind(infoConvertedType, out var converted) ||
                source == converted {
                return false
            }
            return GSharpAcceptsImplicitNumericArgument(
                expression,
                source,
                converted,
                this.TargetsConcreteNumericParameter(argument)
            )
        }

        private func GSharpAcceptsImplicitNumericArgument(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            source SpecialType,
            target SpecialType,
            targetsConcrete bool
        ) bool -> targetsConcrete &&
            (IsGSharpImplicitNumericWidening(source, target) || IsFoldableIntegerLiteral(expression))

        // Reports whether the argument binds to a parameter whose ORIGINAL-definition
        // type is a concrete numeric primitive. For a generic method the constructed
        // parameter type is the inferred concrete type, but the original is the type
        // parameter `T` — which is excluded so a widening argument to a generic CLR
        // method keeps its explicit conversion (issue #1281).
        private func TargetsConcreteNumericParameter(argument ArgumentSyntax) bool {
            if this.context.SemanticModel.GetOperation(argument) is not IArgumentOperation argumentOperation {
                return false
            }
            let parameter IParameterSymbol? = argumentOperation.Parameter
            if parameter == nil {
                return false
            }
            return TryGetNumericKind(
                TranslationContext.GetRawCSharpParameterType(
                    parameter.OriginalDefinition,
                    RawRoslynTypeReason.OverloadResolution
                ),
                out _
            )
        }

        private func TranslateObjectCreation(
            creation Microsoft.CodeAnalysis.CSharp.Syntax.ObjectCreationExpressionSyntax
        ) GExpression? {
            if this.context.SemanticModel.GetOperation(creation) is IObjectCreationOperation creationOp &&
                this.CallRequiresHandlerBlock(creation, creationOp.Arguments) {
                this.PredeclareBlockCallOutVariables(creation.ArgumentList)
                return this.TranslateWithCoordinatedHandlers(
                    creation,
                    nil,
                    creationOp.Arguments,
                    isExtensionReceiverInArgs: false,
                    nullableThisExtension: false,
                    () -> this.TranslateObjectCreationUnwrapped(creation)!!
                )
            }
            return this.TranslateObjectCreationUnwrapped(creation)
        }

        private func TranslateObjectCreationUnwrapped(
            creation Microsoft.CodeAnalysis.CSharp.Syntax.ObjectCreationExpressionSyntax
        ) GExpression? {
            let (typeSymbol, type) = this.MapConstructionType(creation)
            let arguments = this.TranslateCallArguments(
                creation,
                creation.ArgumentList?.Arguments ?? default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
            )
            // A C# delegate creation `new SomeDelegate(target)` wraps a method
            // group, lambda, or another delegate in a named delegate type. G# has
            // no delegate wrapper type: a delegate value IS a function value
            // (ADR-0115 function types). The wrapping constructor is therefore
            // redundant — unwrap it to the sole target expression. Constructing the
            // mapped delegate type directly would fail because a delegate maps to an
            // `ArrowTypeReference` (a structural function type), not a callable named
            // type, and would otherwise leak the AST node's CLR type name.
            if typeSymbol is INamedTypeSymbol namedType &&
                namedType.TypeKind == TypeKind.Delegate &&
                arguments.Count == 1 {
                return UnwrapNamedArgument(arguments[0])
            }
            return this.BuildObjectCreationCore(creation, typeSymbol, type, arguments, creation.Initializer)
        }

        private func MapConstructionType(creation BaseObjectCreationExpressionSyntax)(ITypeSymbol?, GTypeReference?) {
            var symbol ITypeSymbol? = this
                .effectiveTypes
                .GetProjectedCallable(creation)
                .ProjectedMethod
                ?.ContainingType ??
                this.context.GetRawCSharpExpressionType(creation, RawRoslynTypeReason.OverloadResolution)
            symbol = this.TryProjectErasedGenericType(this.ResolveValueSink(creation), symbol) ?? symbol
            var type = if symbol != nil {
                this.typeMapper.Map(symbol, this.context, creation.GetLocation())
            } else {
                cast[GTypeReference](
                    NamedTypeReference(
                        (creation as Microsoft.CodeAnalysis.CSharp.Syntax.ObjectCreationExpressionSyntax)
                            ?.Type
                            .ToString() ?? CSharpTypeMapper.UnsupportedPlaceholderType
                    )
                )
            }
            if creation is ImplicitObjectCreationExpressionSyntax {
                type = this.PromoteCreationTupleArguments(type, symbol, creation)
            }
            return (symbol, this.PromoteObliviousContainerCreation(type, symbol, creation))
        }

        /// Shared core for (cref:TranslateObjectCreation) and
        /// (cref:TranslateImplicitObjectCreation) (issue #1728): both entry
        /// points map the same C# constructor-call-plus-initializer shapes to the
        /// same G# forms, and had already drifted apart before this method
        /// existed (a struct-zip guard present on only one path; a verbatim
        /// re-inline of (cref:BuildConstruction)). Routing both through
        /// one method makes that drift structurally impossible.
        private func BuildObjectCreationCore(
            creationNode BaseObjectCreationExpressionSyntax,
            typeSymbol ITypeSymbol?,
            type GTypeReference?,
            arguments IReadOnlyList[GExpression],
            initializer InitializerExpressionSyntax?
        ) GExpression? {
            var type = this.PromoteCreationTupleArguments(type, typeSymbol, creationNode)
            if typeSymbol is INamedTypeSymbol primitive &&
                type is NamedTypeReference &&
                (
                    primitive.SpecialType == SpecialType.System_Object ||
                        primitive.SpecialType == SpecialType.System_String ||
                        primitive.SpecialType == SpecialType.System_IntPtr ||
                        primitive.SpecialType == SpecialType.System_UIntPtr
                ) {
                type = NamedTypeReference(
                    this.typeMapper.GetOrCreateImportedTypeAlias(primitive, this.context, creationNode.GetLocation())
                )
            }
            let hasCtorArgs = arguments.Count > 0
            if type is NativeSliceTypeReference && !hasCtorArgs && initializer == nil {
                return DefaultValueExpression(type)
            }
            // A C# collection initializer maps to the canonical G# collection
            // initializer `Target{ ... }` (ADR-0117, issue #479). This covers
            // `new List<int>{1, 2, 3}` (bare elements), `new Dictionary<K,V>{ {k, v} }`
            // (complex element initializers → `k: v` pairs), and
            // `new Dictionary<K,V>{ ["k"] = v }` (indexer entries). The construction
            // target carries any constructor arguments, matching
            // `new(StringComparer.OrdinalIgnoreCase){ ... }`.
            if initializer != nil &&
                this.TryTranslateCollectionInitializer(
                    initializer,
                    typeSymbol as INamedTypeSymbol,
                    type,
                    arguments,
                    out var collectionInitializer
                ) {
                return collectionInitializer
            }
            let valueType INamedTypeSymbol? = typeSymbol as INamedTypeSymbol
            let isSourceValueStruct = valueType != nil &&
                valueType.TypeKind == TypeKind.Struct &&
                valueType.SpecialType == SpecialType.None &&
                !valueType.IsTupleType &&
                !valueType.DeclaringSyntaxReferences.IsEmpty
            var structUnsupportedReason string? = nil
            if isSourceValueStruct &&
                (
                    initializer == nil ||
                        initializer.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ObjectInitializerExpression)
                ) {
                if valueType != nil &&
                    GetPrimaryConstructorParameterList(valueType) != nil &&
                    this
                        .context
                        .GetSymbolInfo(creationNode)
                        .Symbol is IMethodSymbol{Parameters: {Length: 0}, DeclaringSyntaxReferences: {IsEmpty: true}} &&
                    this.LiteralWouldRunStructMemberInitializer(valueType, initializer) {
                    return this.BuildZeroedPrimaryStructInitializer(initializer, valueType, type)
                }
                let builtStructFields = this.TryBuildSourceStructConstructorFields(
                    creationNode,
                    valueType,
                    arguments,
                    out var constructorFields,
                    out var usesCallablePrimaryConstructor,
                    out var primaryArguments,
                    out structUnsupportedReason
                )
                if builtStructFields && !usesCallablePrimaryConstructor {
                    if initializer != nil {
                        let initializerFields = this.TranslateObjectInitializerFields(initializer, valueType)
                        let initializedNames = HashSet[string](
                            constructorFields!!.Select((field FieldInitializer) -> field.Name),
                            StringComparer.Ordinal
                        )
                        let duplicate FieldInitializer? = initializerFields.FirstOrDefault(
                            (field FieldInitializer) -> initializedNames.Contains(field.Name)
                        )
                        if duplicate != nil {
                            let message = "object initializer overwrites constructor-initialized struct member '${duplicate.Name}'. " +
                                "Collapsing both writes into one G# struct-literal field could drop constructor evaluation " +
                                "or side effects (issue #2435)."
                            this.context.ReportUnsupported(initializer, message)
                        } else {
                            constructorFields!!.AddRange(initializerFields)
                        }
                    }
                    // A lifted constructor has primary-constructor members. Call that
                    // constructor, and assign the other members in the suffix.
                    if primaryArguments != nil {
                        let construction = BuildConstruction(type, primaryArguments)
                        return if constructorFields!!.Count == 0 {
                            construction
                        } else {
                            ObjectCreationInitializerExpression(construction, constructorFields!!)
                        }
                    }
                    return CompositeLiteralExpression(type, constructorFields)
                } else if !builtStructFields && structUnsupportedReason != nil {
                    this.context.ReportUnsupported(creationNode, structUnsupportedReason)
                }
            }
            if initializer != nil &&
                initializer.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ObjectInitializerExpression) {
                if typeSymbol?.SpecialType == SpecialType.System_Object && initializer.Expressions.Count == 0 {
                    return BuildConstruction(type, arguments)
                }
                // Use a literal only when it preserves the selected construction.
                if !hasCtorArgs &&
                    !this.InitializerAssignsImportedBaseField(initializer, typeSymbol as INamedTypeSymbol) &&
                    (
                        typeSymbol is ITypeParameterSymbol ||
                            this.CanUseParameterlessObjectInitializerLiteral(creationNode)
                    ) {
                    return this.BuildObjectInitializerLiteral(initializer, typeSymbol as INamedTypeSymbol, type)
                }
                // Issue #1728: `new T(a, b) { Field = value, ... }` combines
                // constructor arguments WITH an object initializer. Neither the
                // colon struct literal above nor a bare construction call has a
                // slot for both a positional constructor call and member
                // assignments — falling through to a bare `BuildConstruction`
                // here (the original bug) silently drops every assignment. gsc's
                // construction-with-initializer-suffix form (issue #522,
                // `Target(args) { Field = value, ... }`) is built for exactly
                // this: it lowers to a synthetic local, the assignments, then a
                // trailing value, so it composes at any expression position —
                // no hoisted-temp workaround is needed.
                return this.BuildConstructionWithInitializerSuffix(
                    initializer,
                    typeSymbol as INamedTypeSymbol,
                    type,
                    this.MaterializeOmittedConstructorArguments(creationNode, arguments)
                )
            }
            // A source-defined value aggregate (`struct` / `data struct`) has no
            // callable constructor surface in G#: it is constructed with a struct
            // literal `T{Field: value, ...}` (spec §Struct literals). Map the
            // positional C# `new T(a, b)` to that literal by zipping the arguments
            // with the members the actual invoked constructor assigns them to
            // (issue #1739 — NOT the type's members in bare declaration order,
            // which silently swaps/misassigns values whenever a struct's member
            // declaration order differs from its constructor's parameter order).
            // Imported/BCL structs (e.g. `Guid`, `DateTime`,
            // `Span<T>` — all `SpecialType.None`) DO expose real constructors that
            // G# can call directly (`Guid(bytes, true)`), so they must fall through
            // to a constructor call rather than be zipped into a bogus literal over
            // the type's *properties*. An initializer here (reachable only when it
            // wasn't a plain object initializer, e.g. an unsupported collection
            // initializer shape) has no field to zip into either, so it must NOT
            // be silently absorbed into a bogus zip — skip straight to
            // `BuildConstruction` and let the initializer's own diagnostic stand.
            return BuildConstruction(type, arguments)
        }

        private func CanUseParameterlessObjectInitializerLiteral(creationNode BaseObjectCreationExpressionSyntax) bool {
            if this.context.GetSymbolInfo(creationNode).Symbol is not IMethodSymbol{Parameters: {Length: 0}} ctor ||
                ctor.ContainingType.SpecialType == SpecialType.System_Object {
                return false
            }
            // Imported literals already call the CLR constructor. Source literals can bypass an explicit init.
            if ctor.DeclaringSyntaxReferences.IsEmpty ||
                ctor.DeclaringSyntaxReferences[0].GetSyntax() is not Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ConstructorDeclarationSyntax {
                return true
            }
            return ctor.ContainingType.TypeKind != TypeKind.Struct &&
                GetPrimaryConstructorParameterList(ctor.ContainingType) == nil
        }

        private func LiteralWouldRunStructMemberInitializer(
            type INamedTypeSymbol,
            initializer InitializerExpressionSyntax?
        ) bool {
            let assigned = HashSet[ISymbol](SymbolEqualityComparer.Default)
            if initializer != nil {
                for element in initializer.Expressions {
                    if element is Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .AssignmentExpressionSyntax{Right: not InitializerExpressionSyntax} assignment &&
                        this.context.GetSymbolInfo(assignment.Left).Symbol is {} member {
                        assigned.Add(member.OriginalDefinition)
                    }
                }
            }
            return type.GetMembers().Any(
                (member ISymbol) ->
                !member.IsStatic &&
                    member.DeclaringSyntaxReferences.Any(
                        (reference SyntaxReference) -> {
                            let value = switch reference.GetSyntax() {
                                case field is Microsoft.CodeAnalysis.CSharp.Syntax.VariableDeclaratorSyntax:
                                field.Initializer?.Value
                                case property is Microsoft.CodeAnalysis.CSharp.Syntax.PropertyDeclarationSyntax:
                                property.Initializer?.Value
                                default: default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
                            }
                            if value == nil {
                                return false
                            }
                            let compilation = this.context.Compilation
                            if !compilation.ContainsSyntaxTree(value.SyntaxTree) {
                                return true
                            }
                            let model = TranslationContext.GetSemanticModel(compilation, value.SyntaxTree)
                            if model.GetSymbolInfo(value).Symbol is IParameterSymbol parameter {
                                let conversion = model.GetConversion(value)
                                let preservesZero = conversion.IsIdentity ||
                                    conversion.IsNumeric ||
                                    conversion.IsReference
                                return !preservesZero ||
                                    (
                                        !assigned.Contains(member.OriginalDefinition) &&
                                            PrimaryParameterHasNonzeroDefault(parameter)
                                    )
                            }
                            // An overwritten initializer can still run user code before the write.
                            return !assigned.Contains(member.OriginalDefinition) ||
                                !model.GetConstantValue(value).HasValue
                        }
                    )
            )
        }

        private func PrimaryParameterHasNonzeroDefault(parameter IParameterSymbol) bool {
            if !parameter.HasExplicitDefaultValue || parameter.ExplicitDefaultValue is not{} value {
                return false
            }
            let type = TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.SyntaxDispatch)
            if !type.IsValueType || type.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T {
                return true
            }
            return switch value {
                case f is float32: BitConverter.SingleToInt32Bits(f) != 0
                case d is float64: BitConverter.DoubleToInt64Bits(d) != 0L
                default: !value.Equals(Activator.CreateInstance(value.GetType()))
            }
        }

        private func BuildZeroedPrimaryStructInitializer(
            initializer InitializerExpressionSyntax?,
            constructedType INamedTypeSymbol?,
            type GTypeReference?
        ) GExpression? {
            let zero = DefaultValueExpression(type)
            if initializer == nil || initializer.Expressions.Count == 0 {
                return zero
            }
            let record = constructedType?.IsRecord == true
            if this.IsWithinExpressionTreeLambda(initializer) {
                this.context.ReportUnsupported(
                    initializer,
                    "this expression tree requires zero-initialized struct storage and member writes (issue #6991)."
                )
                return zero
            }
            let name = this.NewSpillName()
            let local = IdentifierExpression(name)
            let statements = List[GStatement]{LocalDeclarationStatement(BindingKind.Var, name, nil, zero)}
            let fields = this.TranslateObjectInitializerFields(initializer, constructedType)
            if fields.Count != initializer.Expressions.Count {
                return zero
            }
            for var i = 0; i < fields.Count; i++ {
                let field = fields[i]
                let assignment = cast[Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax](
                    initializer.Expressions[i]
                )
                let member = this.GetProjectedInitializerMember(assignment, constructedType)
                if field.Value is CollectionInitializerExpression{Target: nil} nested {
                    this.AppendZeroedInitializerMembers(statements, MemberAccessExpression(local, field.Name), nested)
                } else if member is IPropertySymbol property &&
                    (
                        property.SetMethod?.IsInitOnly == true ||
                            record &&
                            GetPrimaryConstructorParameterList(constructedType)?.Parameters.Any(
                                (parameter Microsoft.CodeAnalysis.CSharp.Syntax.ParameterSyntax) ->
                                parameter.Identifier.ValueText == property.Name
                            ) == true
                    ) {
                    if !record {
                        this.context.ReportUnsupported(
                            assignment,
                            "this init-only property cannot be assigned after zero-initialization (issue #6991)."
                        )
                        return zero
                    }
                    statements.Add(AssignmentStatement(local, WithExpression(local, []FieldInitializer{field})))
                } else {
                    statements.Add(AssignmentStatement(MemberAccessExpression(local, field.Name), field.Value))
                }
            }
            return BlockExpression(statements, local)
        }

        private func AppendZeroedInitializerMembers(
            statements List[GStatement],
            receiver GExpression,
            nested CollectionInitializerExpression
        ) {
            for element in nested.Elements {
                if element.Kind == CollectionInitializerElementKind.Assignment {
                    let target = MemberAccessExpression(receiver, element.MemberName)
                    if element.Value is CollectionInitializerExpression{Target: nil} child {
                        this.AppendZeroedInitializerMembers(statements, target, child)
                    } else {
                        statements.Add(AssignmentStatement(target, element.Value))
                    }
                } else if element.Kind == CollectionInitializerElementKind.Indexed {
                    statements.Add(
                        AssignmentStatement(IndexExpression(receiver, []GExpression{element.Key}), element.Value)
                    )
                } else {
                    let arguments = if element.Kind == CollectionInitializerElementKind.Keyed {
                        []GExpression{element.Key, element.Value}
                    } else {
                        []GExpression{element.Value}
                    }
                    statements.Add(
                        ExpressionStatement(InvocationExpression(MemberAccessExpression(receiver, "Add"), arguments))
                    )
                }
            }
        }

        private func InitializerAssignsImportedBaseField(
            initializer InitializerExpressionSyntax,
            constructedType INamedTypeSymbol?
        ) bool {
            if constructedType == nil || constructedType.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return false
            }
            for element in initializer.Expressions {
                if element is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                    this.context.GetSymbolInfo(assignment.Left).Symbol is IFieldSymbol field &&
                    field.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                    !SymbolEqualityComparer.Default.Equals(
                        field.ContainingType.OriginalDefinition,
                        constructedType.OriginalDefinition
                    ) {
                    return true
                }
            }
            return false
        }

        private func MaterializeOmittedConstructorArguments(
            creationNode BaseObjectCreationExpressionSyntax,
            arguments IReadOnlyList[GExpression]
        ) IReadOnlyList[GExpression] {
            if arguments.Count != 0 ||
                this.context.GetSymbolInfo(creationNode).Symbol is not IMethodSymbol constructor ||
                constructor.Parameters.Length == 0 {
                return arguments
            }
            let materialized = List[GExpression](constructor.Parameters.Length)
            for parameter in constructor.Parameters {
                if parameter.IsParams &&
                    TranslationContext.GetRawCSharpParameterType(
                        parameter,
                        RawRoslynTypeReason.OverloadResolution
                    ) is IArrayTypeSymbol paramsArray {
                    materialized.Add(
                        ArrayLiteralExpression(
                            this.typeMapper.Map(paramsArray.ElementType, this.context, creationNode.GetLocation())
                        )
                    )
                    continue
                }
                let parameterType GTypeReference? = this.typeMapper.Map(
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    this.context,
                    creationNode.GetLocation()
                )
                let defaultValue GExpression? = this.BuildOptionalParameterDefault(
                    parameter,
                    parameterType,
                    creationNode
                )
                if defaultValue == nil {
                    return arguments
                }
                materialized.Add(
                    this.CoerceMaterializedArgument(
                        defaultValue,
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                        creationNode.GetLocation()
                    )!!
                )
            }
            return materialized
        }

        private func CoerceMaterializedArgument(
            value GExpression?,
            parameterType ITypeSymbol,
            location Location
        ) GExpression? {
            if value is DefaultValueExpression {
                return value
            }
            if !parameterType.IsReferenceType {
                return this.CoerceOperandTo(value, parameterType, location)
            }
            let mappedType GTypeReference? = this.typeMapper.Map(
                NullabilityImportAdapter.WithDeclaredNonNull(parameterType),
                this.context,
                location
            )
            if value is LiteralExpression &&
                value.Kind == LiteralKind.Null ||
                value is IdentifierExpression &&
                value.Name == "nil" {
                return DefaultValueExpression(mappedType)
            }
            if parameterType.SpecialType == SpecialType.System_String &&
                value is LiteralExpression &&
                value.Kind == LiteralKind.String {
                return value
            }
            return ConversionExpression(mappedType, value, isCheckedReferenceCast: true)
        }

        private func TryBuildSourceStructConstructorFields(
            creationNode BaseObjectCreationExpressionSyntax,
            valueType INamedTypeSymbol?,
            arguments IReadOnlyList[GExpression],
            out fieldInitializers List[FieldInitializer]?,
            out usesCallablePrimaryConstructor bool,
            out primaryArguments IReadOnlyList[GExpression]?,
            out unsupportedReason string?
        ) bool {
            fieldInitializers = nil
            primaryArguments = nil
            usesCallablePrimaryConstructor = false
            let ctorSymbol IMethodSymbol? = this.context.GetSymbolInfo(creationNode).Symbol as IMethodSymbol
            if ctorSymbol == nil {
                unsupportedReason = "the invoked source struct constructor could not be resolved; " +
                    "a G# struct literal cannot be built safely (issue #2435)."
                return false
            }
            if ctorSymbol.DeclaringSyntaxReferences.IsEmpty && arguments.Count == 0 {
                fieldInitializers = List[FieldInitializer]()
                unsupportedReason = nil
                return true
            }
            if ctorSymbol.DeclaringSyntaxReferences.Length == 1 &&
                (
                    ctorSymbol.DeclaringSyntaxReferences[0].GetSyntax() is TypeDeclarationSyntax and
                        {ParameterList: not nil}
                ) {
                usesCallablePrimaryConstructor = true
                unsupportedReason = nil
                return true
            }
            // Issue #2766: plain structs now preserve source constructors as
            // callable G# init members. Keep the call itself instead of replaying
            // assignments into a literal; record structs retain their separate
            // data-struct lowering path (#2744).
            if !valueType!!.IsRecord &&
                ctorSymbol.DeclaringSyntaxReferences.Length == 1 &&
                ctorSymbol.DeclaringSyntaxReferences[0].GetSyntax() is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ConstructorDeclarationSyntax {
                usesCallablePrimaryConstructor = true
                unsupportedReason = nil
                return true
            }
            if !this.TryAnalyzeStructConstructor(ctorSymbol, valueType, out var plan, out unsupportedReason) {
                return false
            }
            let loweredArguments = this.NormalizeLoweredConstructorArguments(creationNode, ctorSymbol, arguments)
            if !this.TryInstantiateStructConstructorPlan(
                plan,
                loweredArguments,
                out fieldInitializers,
                out unsupportedReason
            ) {
                return false
            }
            if !valueType!!.IsRecord {
                return true
            }
            if !this.CheckRecordStructLiteral(
                creationNode,
                valueType!!,
                plan!!,
                out var primaryNames,
                out unsupportedReason
            ) {
                return false
            }
            if primaryNames!!.Count > 0 {
                // The first fields come from the arguments, one for each. Named
                // arguments keep the C# evaluation order where it is not the
                // parameter order.
                let calls = List[GExpression]()
                var previous = -1
                var named = false
                for var i = 0; i < loweredArguments.Count; i++ {
                    let ordinal = loweredArguments[i].ParameterOrdinal
                    if primaryNames!!.ContainsKey(ordinal) {
                        named = named || ordinal < previous
                        previous = ordinal
                    }
                }
                let suffix = List[FieldInitializer]()
                for var i = 0; i < fieldInitializers!!.Count; i++ {
                    var ordinal = -1
                    if i < loweredArguments.Count {
                        ordinal = loweredArguments[i].ParameterOrdinal
                    }
                    if !primaryNames!!.TryGetValue(ordinal, out var name) {
                        suffix.Add(fieldInitializers!![i])
                    } else if named {
                        calls.Add(NamedArgumentExpression(name, fieldInitializers!![i].Value))
                    } else {
                        calls.Add(fieldInitializers!![i].Value)
                    }
                }
                primaryArguments = calls
                fieldInitializers = suffix
            }
            return true
        }

        // Issues #7459, #7464: a struct literal sets the primary-constructor members
        // first, and then the other members in the listed order. The C# constructor
        // runs its statements in order, after every argument was evaluated in order.
        private func CheckRecordStructLiteral(
            creationNode BaseObjectCreationExpressionSyntax,
            valueType INamedTypeSymbol,
            plan StructConstructorPlan,
            out primaryNames Dictionary[int32, string]?,
            out unsupportedReason string?
        ) bool {
            primaryNames = Dictionary[int32, string]()
            unsupportedReason = nil
            let constructor = plan.Constructor!!
            let definition = valueType.OriginalDefinition
            let targets = plan
                .Initializations
                .Select(
                    (initialization StructMemberInitialization) -> (
                        Member: definition.GetMembers(initialization.MemberName!!).First(),
                        Ordinal: initialization.ParameterOrdinal
                    )
                )
                .ToList()
            // Only a lifted constructor makes primary-constructor members.
            let primary = HashSet[int32]()
            if GetPrimaryConstructorParameterList(definition) == nil &&
                definition.InstanceConstructors.Count((c IMethodSymbol) -> !c.DeclaringSyntaxReferences.IsEmpty) == 1 &&
                constructor.DeclaringSyntaxReferences.Length == 1 &&
                constructor.DeclaringSyntaxReferences[0].GetSyntax() is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ConstructorDeclarationSyntax source &&
                this.MatchConstructorLift(source, definition) is {} match {
                let lifting = match.Constructor.Parameters
                let members = lifting
                    .Select(
                        (parameter IParameterSymbol) -> definition.GetMembers(match.Targets[parameter].Name).First()
                    )
                    .ToList()
                let anyDeclared = members.Any((member ISymbol) -> this.NeedsDeclaredForm(member))
                for var i = 0; i < members.Count; i++ {
                    if this.IsPrimaryLiftMember(members[i], anyDeclared) {
                        primary.Add(i)
                        primaryNames!![i] = this.EmittedName(
                            members[i],
                            match.Targets[lifting[i]].Name,
                            GSharpIdentifierNameContext.Parameter
                        )!!
                    }
                }
            }
            // A member that is not a primary-constructor parameter is assigned from
            // outside the type, except a fixed value that the type declares.
            if targets.Any(
                (target(Member ISymbol, Ordinal int32?)) -> !(
                    if target.Ordinal == nil {
                        plan.FixedInitializersAreDeclaredOnType
                    } else {
                        primary.Contains(target.Ordinal!!)
                    }
                ) &&
                    !this
                        .context
                        .SemanticModel
                        .IsAccessible(
                            creationNode.SpanStart,
                            (target.Member as IPropertySymbol)?.SetMethod ?? target.Member
                        )
            ) {
                unsupportedReason = "this construction would assign a member of the struct that is not accessible here " +
                    "(GS0472, issue #7459)."
                return false
            }
            let syntaxArguments = creationNode.ArgumentList?.Arguments ??
                default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
            let argumentOrdinals = List[int32]()
            for argument in syntaxArguments {
                if argument.NameColon == nil {
                    argumentOrdinals.Add(argumentOrdinals.Count)
                } else {
                    let named = argument.NameColon!!.Name.Identifier.ValueText
                    argumentOrdinals.Add(constructor.Parameters.First((p IParameterSymbol) -> p.Name == named).Ordinal)
                }
            }
            // A setter with a body can read the other members. Each one must run after
            // the same members as in the C# constructor. The literal sets the fixed
            // values of the type first, then the primary-constructor members, then the
            // other members in argument order, then the other fixed values.
            let literalOrder = List[int32]()
            if plan.FixedInitializersAreDeclaredOnType {
                for var i = 0; i < targets.Count; i++ {
                    if targets[i].Ordinal == nil {
                        literalOrder.Add(i)
                    }
                }
            }
            let ordinals = argumentOrdinals
                .Concat(Enumerable.Range(0, constructor.Parameters.Length).Except(argumentOrdinals))
                .ToList()
            for isPrimary in[]bool{true, false} {
                for ordinal in ordinals {
                    if primary.Contains(ordinal) == isPrimary {
                        for var i = 0; i < targets.Count; i++ {
                            if targets[i].Ordinal == ordinal {
                                literalOrder.Add(i)
                            }
                        }
                    }
                }
            }
            for var i = 0; i < targets.Count; i++ {
                if targets[i].Ordinal == nil && !plan.FixedInitializersAreDeclaredOnType {
                    literalOrder.Add(i)
                }
            }
            for var i = 0; i < targets.Count; i++ {
                if targets[i].Member is not IPropertySymbol property || this.IsEmittedAsAutoProperty(property) {
                    continue
                }
                let before = literalOrder.TakeWhile((index int32) -> index != i).ToList()
                if before.Count != i || before.Any((index int32) -> index > i) {
                    unsupportedReason = "a struct literal cannot run the property setters of this struct constructor in " +
                        "the order of its statements (issue #7459)."
                    return false
                }
            }
            // C# evaluates every argument before the constructor runs. The literal
            // evaluates the primary-constructor members first, and runs a setter
            // before it evaluates the next member.
            let declared = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            var setterArgumentSeen = false
            var position = 0
            for argument in syntaxArguments {
                let ordinal = argumentOrdinals[position++]
                var value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax? = argument.Expression
                // A constant gives the same value at any time.
                if this.context.SemanticModel.GetConstantValue(value!!).HasValue {
                    value = nil
                }
                if !primary.Contains(ordinal) {
                    if setterArgumentSeen && value != nil && !this.IsInert(value) {
                        unsupportedReason = "a struct literal runs a property setter of this struct before it " +
                            "evaluates a later constructor argument (issue #7459)."
                        return false
                    }
                    if value != nil {
                        declared.Add(value)
                    }
                    setterArgumentSeen = setterArgumentSeen ||
                        targets.Any(
                            (target(Member ISymbol, Ordinal int32?)) -> target.Ordinal == ordinal &&
                                target.Member is IPropertySymbol property &&
                                !this.IsEmittedAsAutoProperty(property)
                        )
                } else if value != nil &&
                    declared.Any(
                        (earlier Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) -> !this.CanSwapEvaluation(
                            earlier,
                            value!!
                        )
                    ) {
                    unsupportedReason = "a struct literal sets the primary-constructor members first, which would " +
                        "evaluate the constructor arguments in a different order (issue #7464)."
                    return false
                }
            }
            return true
        }

        // Two expressions can swap places when neither can run code, or when one of
        // them cannot be affected by the code that the other runs.
        private func CanSwapEvaluation(
            first Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            second Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) bool -> (this.RunsNoCode(first) && this.RunsNoCode(second)) ||
            (this.IsInert(first) && !this.MentionsValueOf(second, first)) ||
            (this.IsInert(second) && !this.MentionsValueOf(first, second))

        // A read of a local, of a parameter or of an instance field, or a value that
        // needs no read. Object creation, operators, indexers, properties and
        // user-defined conversions can all run code.
        private func RunsNoCode(expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) bool {
            if this.context.SemanticModel.GetConversion(expression).IsUserDefined {
                return false
            }
            if expression is Microsoft.CodeAnalysis.CSharp.Syntax.DefaultExpressionSyntax ||
                expression is ThisExpressionSyntax ||
                expression is Microsoft.CodeAnalysis.CSharp.Syntax.LiteralExpressionSyntax ||
                this.context.SemanticModel.GetConstantValue(expression).HasValue {
                return true
            }
            if expression is MemberAccessExpressionSyntax access {
                return this.context.GetSymbolInfo(access).Symbol is IFieldSymbol{IsStatic: false} &&
                    this.RunsNoCode(access.Expression)
            }
            if expression is not IdentifierNameSyntax {
                return false
            }
            let symbol = this.context.GetSymbolInfo(expression).Symbol
            return symbol is ILocalSymbol{IsRef: false} ||
                symbol is IParameterSymbol{RefKind: RefKind.None} ||
                symbol is IFieldSymbol{IsStatic: false}
        }

        // A value that no other code can change: `default`, or a local or a value
        // parameter that nothing changes behind the back of another expression.
        private func IsInert(expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) bool {
            if this.context.SemanticModel.GetConversion(expression).IsUserDefined {
                return false
            }
            if expression is Microsoft.CodeAnalysis.CSharp.Syntax.DefaultExpressionSyntax ||
                expression is Microsoft.CodeAnalysis.CSharp.Syntax.LiteralExpressionSyntax {
                return true
            }
            if expression is not IdentifierNameSyntax {
                return false
            }
            let symbol = this.context.GetSymbolInfo(expression).Symbol
            if !(symbol is ILocalSymbol{IsRef: false} || symbol is IParameterSymbol{RefKind: RefKind.None}) {
                return false
            }
            // Top-level statements share their locals across the whole file.
            var enclosing Microsoft
                .CodeAnalysis
                .SyntaxNode? = expression
                .Ancestors()
                .LastOrDefault(
                    (node Microsoft.CodeAnalysis.SyntaxNode) -> node is MemberDeclarationSyntax &&
                        node is not BaseNamespaceDeclarationSyntax &&
                        node is not BaseTypeDeclarationSyntax
                )
            if enclosing is Microsoft.CodeAnalysis.CSharp.Syntax.GlobalStatementSyntax {
                enclosing = enclosing.Parent
            }
            // A primary-constructor parameter is declared outside, and methods share it.
            if enclosing == nil ||
                !symbol!!.DeclaringSyntaxReferences.All(
                    (reference SyntaxReference) -> reference.SyntaxTree == enclosing!!.SyntaxTree &&
                        enclosing!!.Span.Contains(reference.Span)
                ) {
                return false
            }
            for name in enclosing.DescendantNodes().OfType[IdentifierNameSyntax]() {
                if name.Identifier.ValueText == symbol!!.Name &&
                    SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(name).Symbol, symbol) &&
                    (
                        // A `ref` local, a `ref` argument or an address can change it later.
                        (
                            name.Parent is ArgumentSyntax argument &&
                                !argument.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.None)
                        ) ||
                            name
                                .Ancestors()
                                .Any(
                                    (node Microsoft.CodeAnalysis.SyntaxNode) -> node is RefExpressionSyntax ||
                                        node.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddressOfExpression)
                                ) ||
                            name
                                .Ancestors()
                                .Any(
                                    (
                                        node Microsoft.CodeAnalysis.SyntaxNode
                                    ) -> node is AnonymousFunctionExpressionSyntax ||
                                        node is LocalFunctionStatementSyntax
                                )
                    ) {
                    return false
                }
            }
            return true
        }

        private func MentionsValueOf(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            local Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) bool -> this.Mentions(expression, this.context.GetSymbolInfo(local).Symbol!!)

        private func Mentions(node Microsoft.CodeAnalysis.SyntaxNode, symbol ISymbol) bool -> node
            .DescendantNodesAndSelf()
            .OfType[IdentifierNameSyntax]()
            .Any(
                (name IdentifierNameSyntax) -> name.Identifier.ValueText == symbol.Name &&
                    SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(name).Symbol, symbol)
            )

        private func NormalizeLoweredConstructorArguments(
            creationNode BaseObjectCreationExpressionSyntax,
            constructor IMethodSymbol,
            arguments IReadOnlyList[GExpression]
        ) IReadOnlyList[(ParameterOrdinal int32, Value GExpression?)] {
            let syntaxArguments = switch creationNode {
                case explicitCreation is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ObjectCreationExpressionSyntax: explicitCreation
                    .ArgumentList
                    ?.Arguments ??
                    default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
                case implicitCreation is ImplicitObjectCreationExpressionSyntax: implicitCreation
                    .ArgumentList
                    ?.Arguments ??
                    default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
                default: default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
            }
            if syntaxArguments.Count != arguments.Count || constructor.Parameters.Length < arguments.Count {
                return BuildPositionalLoweredArguments(arguments)
            }
            let lowered = List[(ParameterOrdinal int32, Value GExpression?)](constructor.Parameters.Length)
            let suppliedOrdinals = HashSet[int32]()
            for var sourceIndex = 0; sourceIndex < syntaxArguments.Count; sourceIndex++ {
                if !(
                    this
                        .context
                        .SemanticModel
                        .GetOperation(syntaxArguments[sourceIndex]) is IArgumentOperation{Parameter: {} parameter}
                ) {
                    return BuildPositionalLoweredArguments(arguments)
                }
                lowered.Add((parameter.Ordinal, UnwrapNamedArgument(arguments[sourceIndex])))
                suppliedOrdinals.Add(parameter.Ordinal)
            }
            for var ordinal = 0; ordinal < constructor.Parameters.Length; ordinal++ {
                if suppliedOrdinals.Contains(ordinal) {
                    continue
                }
                let parameter = constructor.Parameters[ordinal]
                let parameterType GTypeReference? = this.typeMapper.Map(
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    this.context,
                    creationNode.GetLocation()
                )
                let defaultValue GExpression? = this.BuildOptionalParameterDefault(
                    parameter,
                    parameterType,
                    creationNode
                )
                if defaultValue == nil {
                    return BuildPositionalLoweredArguments(arguments)
                }
                lowered.Add((ordinal, defaultValue))
            }
            return lowered
        }

        // Issue #2429 (oblivious sink, shared bridge): an object/struct-literal
        // member value, a collection-initializer element/Add-argument, or an
        // indexer-initializer value is a sink just like an argument, return, or
        // plain-assignment RHS (issues #2202/#2425/#2427). Two DISTINCT shapes
        // trip the same `T? -> T` GS0156 once gsc's strict nullability sees the
        // value's true `T?` type:
        //  - a same/sibling-SOURCE symbol the whole-program taint fixpoint proved
        //    nullable (`IsNullablePromotedValue`, issue #1072/#2259's shape,
        //    e.g. `Alias = account.Alias` where `Account.Alias` was tainted
        //    elsewhere), and
        //  - a value READ from a GENUINELY EXTERNAL oblivious (metadata, no
        //    nullable context, no source ANYWHERE we can analyze) member the
        //    fixpoint can't see at all (`IsImportedObliviousNullableMember`,
        //    issue #2113 follow-up, e.g. `Asin: author.Asin` where `author` is
        //    an external oblivious type).
        // Both are forgiven identically here: the TARGET position (member/
        // Add-parameter/indexer-value) is what decides whether forgiveness is
        // needed. Issue #2521 requires that decision to use the EFFECTIVE
        // emitted contract: a same-compilation declaration may genuinely widen
        // to `T?`, but consumer-side taint cannot retroactively widen a project-
        // reference or CLR-metadata member that was already emitted as `T`.
        // An already-nullable target and a nullable-enabled compilation remain
        // byte-identical.
        //
        // Deliberately NOT narrowed to exclude PREBUILT SIBLING projects (an
        // earlier version of this bridge tried exactly that, gating
        // `IsImportedObliviousNullableMember` on the value symbol's assembly
        // not matching one of `this.context.SiblingCompilations`): empirically,
        // against the real Oahu.Core corpus, that guard silently un-fixed the
        // exact two diagnostics this issue targets
        // (`BookLibrary.AccountAliasContext.Alias = account.Alias`,
        // `Series.Asin`) because `Account.Alias`/`Series.Asin` are plain
        // auto-properties in a sibling project (`Oahu.Data`) with NO taint
        // evidence anywhere (`IsNullablePromotedValue` is `false`) — their
        // ONLY nullability signal is the same blind
        // "oblivious external reference-returning member is `T?`" rule. This
        // mirrors the identical, already-documented precedent on the
        // RECEIVER-position rule (`ReceiverNeedsNullForgiveness`'s own
        // `IsImportedObliviousNullableMember` check): a prior attempt to
        // exclude sibling-project members from THAT blind rule was proven,
        // against the same real corpus, to regress 47 -> 90 compile errors.
        // Accepting the same harmless over-forgiveness here (a sibling member
        // provably non-null by construction, e.g. an expression-bodied
        // property returning a literal, gets a superfluous but
        // still-compiling `!!`) is consistent with that established,
        // corpus-validated policy.
        private func ForgiveInitializerElementValue(
            valueExpression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            translatedValue GExpression?,
            targetType ITypeSymbol?,
            targetSymbolForPromotionCheck ISymbol?
        ) GExpression? -> this
            .BridgeWidenedImplicitArrayConsumer(
                valueExpression,
                this.ForgiveInitializerElementValueCore(
                    valueExpression,
                    translatedValue,
                    targetType,
                    targetSymbolForPromotionCheck
                ),
                targetType,
                targetSymbolForPromotionCheck
            )

        private func ForgiveInitializerElementValueCore(
            valueExpression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            translatedValue GExpression?,
            targetType ITypeSymbol?,
            targetSymbolForPromotionCheck ISymbol?
        ) GExpression? {
            var targetType = targetType
            var targetSymbolForPromotionCheck = targetSymbolForPromotionCheck
            let conversionOperator = this.GetUserDefinedConversionInputOperator(valueExpression, targetType, out _)
            if conversionOperator != nil {
                let parameter = conversionOperator.Parameters[0]
                targetType = TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.OverloadResolution
                )
                targetSymbolForPromotionCheck = parameter
            }
            // ADR-0186 step 6 (PR 0): a `T!` element or member value is checked
            // by gsc at the non-null target.
            if translatedValue is NonNullAssertionExpression ||
                IsNullOrSuppressedNull(valueExpression) ||
                this.PlatformTypedImportNeedsNoBridge(valueExpression) ||
                !this.TargetWillRemainNonNullableReference(
                    targetType,
                    targetSymbolForPromotionCheck,
                    valueExpression
                ) ||
                // A member whose arms are already asserted (issue #5516) is non-null as a whole.
            this.GSharpExpressionIsStaticallyNonNull(valueExpression, translatedValue) {
                return translatedValue
            }
            // Issue #3676: in a nullable-ENABLED compilation the promoted value
            // to bridge is a generated-code declaration this translator
            // repainted `T?` on direct null evidence — the LSP
            // `Location { Uri = DocumentUri.FromFileSystemPath(path) }` shape,
            // where the callee's `return null` branch is real but the target
            // property has no null evidence of its own and stays non-null. The
            // C# accepted the initializer only by trusting the generated
            // annotation, so asserting restores the contract it assumed.
            let emittedNilableValue = this.SlotTypeIsDeclared(targetSymbolForPromotionCheck, valueExpression) &&
                this.YieldsValueNilableBeyondItsCSharpType(valueExpression)
            return if (
                emittedNilableValue ||
                    this.ExplicitOutLocalStorageAcceptsNil(valueExpression) == true ||
                    this.NullableReferenceValueMayBeNull(
                        valueExpression,
                        respectDeclaredAnnotations: conversionOperator != nil,
                        respectDeclaredCallResults: true
                    ) ||
                    (
                        if this.IsObliviousCompilation() {
                            this.IsNullablePromotedValue(valueExpression)
                        } else {
                            this.IsGeneratedDeclarationPromotedValue(valueExpression)
                        }
                    )
            ) {
                let assertionOperand GExpression? = if (
                    valueExpression is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax or
                        Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax or
                        ConditionalAccessExpressionSyntax
                ) {
                    cast[GExpression](ParenthesizedExpression(translatedValue))
                } else {
                    translatedValue
                }
                this.ReportStoreBridge(
                    valueExpression,
                    translatedValue,
                    EnsureNonNullAssertion(assertionOperand),
                    targetSymbolForPromotionCheck,
                    targetType
                )
            } else if this.IsClosureAssignedVariable(this.context.GetSymbolInfo(valueExpression).Symbol) &&
                this.IsFlowNarrowedInCSharpOnly(valueExpression, translatedValue) {
                EnsureNonNullAssertion(translatedValue)
            } else {
                translatedValue
            }
        }

        // Object-initializer member assignment (`Field = value` inside `T{ ... }`
        // / `T(args){ ... }`): routes the field/property target's type/promotion
        // state and the assignment's RHS value expression through the shared
        // <see cref="ForgiveInitializerElementValue"/> bridge above.
        private func ForgiveObjectInitializerValue(
            assignment Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax,
            translatedValue GExpression?,
            constructedType INamedTypeSymbol?
        ) GExpression? {
            let target ISymbol? = this.GetProjectedInitializerMember(assignment, constructedType)
            if !((target is IFieldSymbol || target is IPropertySymbol)) {
                return translatedValue
            }
            let targetType ITypeSymbol? = switch target {
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.OverloadResolution
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.OverloadResolution
                )
                default: default(ITypeSymbol?)
            }
            return this.ForgiveInitializerElementValue(assignment.Right, translatedValue, targetType, target)
        }

        private func GetProjectedInitializerMember(
            assignment Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax,
            constructedType INamedTypeSymbol?
        ) ISymbol? {
            let target ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
            return if constructedType == nil || target == nil {
                target
            } else {
                this.GetProjectedMember(constructedType, target) ?? target
            }
        }

        private func GetProjectedInitializerMemberType(
            assignment Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax,
            constructedType INamedTypeSymbol?
        ) ITypeSymbol? {
            return switch this.GetProjectedInitializerMember(assignment, constructedType) {
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.OverloadResolution
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.OverloadResolution
                )
                default: default(ITypeSymbol?)
            }
        }

        /// Builds the canonical G# struct literal `T{Field: value, ...}` from a
        /// C# object initializer (`{ Field = value, ... }`), used by both the
        /// explicit (`new T { ... }`) and target-typed (`new() { ... }`)
        /// construction paths (spec §Struct literals; ADR-0115 §B.11).
        private func BuildObjectInitializerLiteral(
            initializer InitializerExpressionSyntax,
            constructedType INamedTypeSymbol?,
            type GTypeReference?
        ) GExpression {
            return CompositeLiteralExpression(type, this.TranslateObjectInitializerFields(initializer, constructedType))
        }

        private func TranslateObjectInitializerFields(
            initializer InitializerExpressionSyntax,
            constructedType INamedTypeSymbol?
        ) List[FieldInitializer] {
            let fieldInitializers = List[FieldInitializer]()
            for element in initializer.Expressions {
                if element is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                    assignment.Left is IdentifierNameSyntax name {
                    // Issue #1567: a nested collection/object initializer as the
                    // assignment RHS (`Prop = { a, b }` / `Prop = { ["k"] = v }`)
                    // is the C# collection-initializer-in-object-initializer
                    // pattern — it POPULATES a (typically get-only) collection
                    // property via `Add(...)` rather than ASSIGNING it. Emit the
                    // target-less member collection-initializer form
                    // `Prop: { … }` that gsc lowers to `receiver.Prop.Add(x)`,
                    // preserving the element shapes (bare / keyed / indexed). A
                    // plain array/object initializer would wrongly render as an
                    // assignment and hit GS0127 for a get-only property.
                    if assignment.Right is InitializerExpressionSyntax nestedInit &&
                        (
                            nestedInit.IsKind(
                                Microsoft.CodeAnalysis.CSharp.SyntaxKind.CollectionInitializerExpression
                            ) ||
                                nestedInit.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ObjectInitializerExpression)
                        ) {
                        let memberElements List[CollectionInitializerElement]? = this
                            .TranslateCollectionInitializerElements(
                                nestedInit,
                                this.GetProjectedInitializerMemberType(assignment, constructedType)
                            )
                        if memberElements != nil {
                            fieldInitializers.Add(
                                FieldInitializer(
                                    this.EmittedName(name, name.Identifier),
                                    CollectionInitializerExpression(target: nil, memberElements)
                                )
                            )
                            continue
                        }
                    }
                    // Issue #3860: an object-initializer member is an ASSIGNMENT
                    // position, so C# performs the same implicit array-covariance
                    // conversion here it performs for a plain assignment
                    // (`Compile = new[] { new TaskItem(...) }` into an
                    // `ITaskItem[]` property — the test/Sdk.Tests wall). G#
                    // slices are invariant (#2516/#3685), so the upcast has to be
                    // spelled; without it gsc reports GS0156.
                    let value GExpression? = this.CoerceCovariantArrayConversion(
                        assignment.Right,
                        this.TranslateExpression(assignment.Right)
                    )
                    fieldInitializers.Add(
                        FieldInitializer(
                            this.EmittedName(name, name.Identifier),
                            this.ForgiveObjectInitializerValue(assignment, value, constructedType)
                        )
                    )
                } else {
                    this.context.ReportUnsupported(
                        element,
                        "object-initializer element is not a simple `Field = value` assignment; no canonical G# struct-literal form yet (ADR-0115 §B.11)."
                    )
                }
            }
            return fieldInitializers
        }

        /// Builds the canonical G# construction-with-initializer-suffix
        /// `Target(args) { Name = value, ... }` (gsc issue #522) for a C#
        /// object initializer combined with constructor arguments (issue #1728):
        /// `new T(a, b) { Field = value, ... }`. A nested
        /// `Prop = { a, b }` COLLECTION-initializer member lowers to the
        /// same target-less member collection-initializer form used by
        /// (cref:BuildObjectInitializerLiteral) (issue #1567) — gsc's
        /// suffix parser now carries the same carve-out (issue #1858), so a
        /// collection member composes with constructor arguments in one
        /// construct instead of being dropped. A nested `Prop = { X = 1 }`
        /// OBJECT-initializer member has no such carve-out and is reported as
        /// unsupported instead of being silently mistranslated.
        private func BuildConstructionWithInitializerSuffix(
            initializer InitializerExpressionSyntax,
            constructedType INamedTypeSymbol?,
            type GTypeReference?,
            arguments IReadOnlyList[GExpression]
        ) GExpression {
            let construction = BuildConstruction(type, arguments)
            let memberInitializers = List[FieldInitializer]()
            for element in initializer.Expressions {
                if element is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                    assignment.Left is IdentifierNameSyntax name {
                    if assignment.Right is InitializerExpressionSyntax nestedInit &&
                        nestedInit.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CollectionInitializerExpression) {
                        let memberElements List[CollectionInitializerElement]? = this
                            .TranslateCollectionInitializerElements(
                                nestedInit,
                                this.GetProjectedInitializerMemberType(assignment, constructedType)
                            )
                        if memberElements != nil {
                            memberInitializers.Add(
                                FieldInitializer(
                                    this.EmittedName(name, name.Identifier),
                                    CollectionInitializerExpression(target: nil, memberElements)
                                )
                            )
                            continue
                        }
                    } else if assignment.Right is InitializerExpressionSyntax nestedObjectInit &&
                        nestedObjectInit.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ObjectInitializerExpression) {
                        let memberElements List[CollectionInitializerElement]? = this
                            .TranslateCollectionInitializerElements(
                                nestedObjectInit,
                                this.GetProjectedInitializerMemberType(assignment, constructedType)
                            )
                        if memberElements != nil {
                            memberInitializers.Add(
                                FieldInitializer(
                                    this.EmittedName(name, name.Identifier),
                                    CollectionInitializerExpression(target: nil, memberElements)
                                )
                            )
                            continue
                        }
                    }
                    // Issue #3860: same array-covariance assignment position as in
                    // TranslateObjectInitializerFields, for the construction-with-
                    // initializer-suffix form `T(args) { Field = value }`.
                    memberInitializers.Add(
                        FieldInitializer(
                            this.EmittedName(name, name.Identifier),
                            this.ForgiveObjectInitializerValue(
                                assignment,
                                this.CoerceCovariantArrayConversion(
                                    assignment.Right,
                                    this.TranslateExpression(assignment.Right)
                                ),
                                constructedType
                            )
                        )
                    )
                } else {
                    this.context.ReportUnsupported(
                        element,
                        "object-initializer element is not a simple `Field = value` assignment; no canonical G# construction-with-initializer-suffix form yet (issue #1728)."
                    )
                }
            }
            return ObjectCreationInitializerExpression(construction, memberInitializers)
        }

        /// Attempts to translate a C# collection initializer into a canonical G#
        /// collection initializer (ADR-0117). Returns `false` when
        /// the initializer is not a collection initializer (e.g. a plain object
        /// initializer), leaving the caller's other mappings to apply.
        private func TryTranslateCollectionInitializer(
            initializer InitializerExpressionSyntax?,
            constructedType INamedTypeSymbol?,
            type GTypeReference?,
            arguments IReadOnlyList[GExpression],
            out result GExpression?
        ) bool {
            result = nil
            let isCollectionInitializer = initializer.IsKind(
                Microsoft.CodeAnalysis.CSharp.SyntaxKind.CollectionInitializerExpression
            )
            let isIndexedObjectInitializer = initializer.IsKind(
                Microsoft.CodeAnalysis.CSharp.SyntaxKind.ObjectInitializerExpression
            ) &&
                initializer!!.Expressions.Count > 0 &&
                initializer!!.Expressions.All(
                    (e Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) -> e is Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .AssignmentExpressionSyntax &&
                        e.Left is ImplicitElementAccessSyntax
                )
            if !isCollectionInitializer && !isIndexedObjectInitializer {
                return false
            }
            let unsupportedNullParamsCarrier Microsoft
                .CodeAnalysis
                .CSharp
                .Syntax
                .ExpressionSyntax? = if isCollectionInitializer {
                    initializer!!.Expressions.FirstOrDefault(this.IsUnsupportedDirectNullParamsCarrierElement)
                } else {
                    default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
                }
            if unsupportedNullParamsCarrier != nil {
                this.context.ReportUnsupported(
                    unsupportedNullParamsCarrier,
                    "a direct null/default params carrier has no exact G# form: a G# variadic call always materializes the carrier."
                )
                result = BuildConstruction(type, arguments)
                return true
            }
            // Issue #3501 / ADR-0117: a G# collection-initializer element holds
            // exactly one or two values, so an N-ary `{ a, b, c }` element
            // (xunit's TheoryData rows are the canonical case — sugar for
            // `Add(a, b, c)`) has no element form. The whole initializer lowers
            // to a block expression that constructs the collection and issues
            // the same `Add` calls the C# compiler synthesizes:
            // `{ let values = T(...) \n values.Add(a, b, c) ... \n values }`.
            if isCollectionInitializer &&
                initializer!!.Expressions.Any(
                    (e Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) -> e.IsKind(
                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.ComplexElementInitializerExpression
                    ) &&
                        (e is InitializerExpressionSyntax && e.Expressions.Count != 2)
                ) {
                result = this.TranslateAddCallCollectionInitializer(initializer, constructedType, type, arguments)
                return result != nil
            }
            let elements List[CollectionInitializerElement]? = this.TranslateCollectionInitializerElements(
                initializer,
                constructedType
            )
            if elements == nil {
                return false
            }
            let construction = BuildConstruction(type, arguments)
            result = CollectionInitializerExpression(construction, elements)
            return true
        }

        private func IsUnsupportedDirectNullParamsCarrierElement(
            element Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) bool {
            let values IReadOnlyList[
                Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
            ] = if element is InitializerExpressionSyntax complex &&
                element.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ComplexElementInitializerExpression) {
                complex.Expressions
            } else {
                cast[IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]](
                    []Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax{element}
                )
            }
            let addMethod IMethodSymbol? = this
                .context
                .SemanticModel
                .GetCollectionInitializerSymbolInfo(element)
                .Symbol as IMethodSymbol
            if addMethod == nil || values.Count != addMethod.Parameters.Length {
                return false
            }
            let parameter = addMethod.Parameters[^1]
            return parameter.IsParams &&
                (
                    TranslationContext.GetRawCSharpParameterType(
                        parameter,
                        RawRoslynTypeReason.OverloadResolution
                    ) is IArrayTypeSymbol ||
                        (
                            TranslationContext.GetRawCSharpParameterType(
                                parameter,
                                RawRoslynTypeReason.OverloadResolution
                            ) is INamedTypeSymbol collection &&
                                IsSupportedParamsCollectionType(collection)
                        )
                ) &&
                (
                    IsNullOrDefaultLiteral(values[^1]) ||
                        this.context.SemanticModel.GetConstantValue(values[^1]) is {HasValue: true, Value: nil}
                )
        }

        // Lowers a collection initializer containing an N-ary (N != 2) complex
        // element into a block expression of explicit `Add` calls — the exact
        // calls C# lowers the initializer to. The local keeps a readable name,
        // suffixed only on a (syntactic) collision with the element expressions.
        private func TranslateAddCallCollectionInitializer(
            initializer InitializerExpressionSyntax?,
            constructedType INamedTypeSymbol?,
            type GTypeReference?,
            arguments IReadOnlyList[GExpression]
        ) GExpression {
            var localName = "values"
            let initializerText = initializer!!.ToString()
            for var suffix = 2; Regex.IsMatch(initializerText, "\\b$localName\\b"); suffix++ {
                localName = "values" + suffix.ToString(CultureInfo.InvariantCulture)
            }
            let statements = List[GStatement]{
                LocalDeclarationStatement(BindingKind.Let, localName, initializer: BuildConstruction(type, arguments))
            }
            for element in initializer!!.Expressions {
                let boundAddMethod IMethodSymbol? = this
                    .context
                    .SemanticModel
                    .GetCollectionInitializerSymbolInfo(element)
                    .Symbol as IMethodSymbol
                var addMethod IMethodSymbol? = boundAddMethod
                addMethod = if constructedType == nil || addMethod == nil {
                    addMethod
                } else {
                    this.GetProjectedMember(constructedType, addMethod) as IMethodSymbol ?? addMethod
                }
                let valueSyntaxes IReadOnlyList[
                    Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
                ] = if element is InitializerExpressionSyntax complex &&
                    element.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ComplexElementInitializerExpression) {
                    complex.Expressions
                } else {
                    cast[IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]](
                        []Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax{element}
                    )
                }
                let addArguments = List[GExpression]()
                for var i = 0; i < valueSyntaxes.Count; i++ {
                    addArguments.Add(
                        this.TranslateCollectionAddArgument(valueSyntaxes[i], i, addMethod, boundAddMethod)!!
                    )
                }
                statements.Add(
                    ExpressionStatement(
                        InvocationExpression(
                            MemberAccessExpression(IdentifierExpression(localName), "Add"),
                            addArguments
                        )
                    )
                )
            }
            return BlockExpression(statements, IdentifierExpression(localName))
        }

        /// Translates the elements of a C# collection initializer into canonical
        /// G# (cref:CollectionInitializerElement)s (bare, keyed, or
        /// indexed). Returns `null` when an element has no
        /// canonical G# form (an unsupported diagnostic is reported). Shared by
        /// the standalone collection initializer (ADR-0117) and the member
        /// collection initializer used to populate a get-only collection property
        /// at construction (issue #1567, `Prop = { … }`).
        private func TranslateCollectionInitializerElements(
            initializer InitializerExpressionSyntax?,
            constructedType ITypeSymbol? = nil
        ) List[CollectionInitializerElement]? {
            let elements = List[CollectionInitializerElement]()
            for element in initializer!!.Expressions {
                if this.IsUnsupportedDirectNullParamsCarrierElement(element) {
                    this.context.ReportUnsupported(
                        element,
                        "a direct null/default params carrier has no exact G# form: a G# variadic call always materializes the carrier."
                    )
                    return nil
                }
                if element is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .AssignmentExpressionSyntax{Left: IdentifierNameSyntax memberName} memberAssignment {
                    if memberAssignment.Right is InitializerExpressionSyntax nestedInitializer &&
                        (
                            nestedInitializer.IsKind(
                                Microsoft.CodeAnalysis.CSharp.SyntaxKind.CollectionInitializerExpression
                            ) ||
                                nestedInitializer.IsKind(
                                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.ObjectInitializerExpression
                                )
                        ) {
                        let nestedElements List[CollectionInitializerElement]? = this
                            .TranslateCollectionInitializerElements(
                                nestedInitializer,
                                this.GetProjectedInitializerMemberType(
                                    memberAssignment,
                                    constructedType as INamedTypeSymbol
                                )
                            )
                        if nestedElements == nil {
                            return nil
                        }
                        elements.Add(
                            CollectionInitializerElement(
                                this.EmittedName(memberName, memberName.Identifier),
                                CollectionInitializerExpression(target: nil, nestedElements)
                            )
                        )
                        continue
                    }
                    let memberValue GExpression? = this.TranslateExpression(memberAssignment.Right)
                    elements.Add(
                        CollectionInitializerElement(
                            this.EmittedName(memberName, memberName.Identifier),
                            this.ForgiveObjectInitializerValue(
                                memberAssignment,
                                memberValue,
                                constructedType as INamedTypeSymbol
                            )
                        )
                    )
                } else if element is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .AssignmentExpressionSyntax{Left: ImplicitElementAccessSyntax indexAccess} indexedAssignment {
                    // `["k"] = v` → indexed element.
                    if indexAccess.ArgumentList.Arguments.Count != 1 {
                        this.context.ReportUnsupported(
                            element,
                            "multi-argument indexer initializer has no canonical G# collection-initializer form (ADR-0117)."
                        )
                        return nil
                    }
                    this.ReportSkippedIndexParameter(indexAccess.ArgumentList)
                    // The constructed property symbol carries the indexer's
                    // nullable substitution (`TValue` -> `object?`); type info
                    // for the implicit access can lose that annotation.
                    let indexerSymbol ISymbol? = this.context.GetSymbolInfo(indexAccess).Symbol
                    let indexerValueType ITypeSymbol? = (constructedType as IArrayTypeSymbol)?.ElementType ??
                        TranslationContext.GetRawCSharpSymbolType(
                            (indexerSymbol as IPropertySymbol),
                            RawRoslynTypeReason.OverloadResolution
                        ) ??
                        this.context.GetRawCSharpExpressionType(indexAccess, RawRoslynTypeReason.OverloadResolution)
                    let indexedValue GExpression? = this.ForgiveInitializerElementValue(
                        indexedAssignment.Right,
                        this.TranslateExpression(indexedAssignment.Right),
                        indexerValueType,
                        indexerSymbol
                    )
                    elements.Add(
                        CollectionInitializerElement(
                            this.TranslateIndexArgumentWithNullForgiveness(indexAccess.ArgumentList.Arguments[0]),
                            indexedValue,
                            indexed: true
                        )
                    )
                } else if element is InitializerExpressionSyntax complex &&
                    element.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ComplexElementInitializerExpression) {
                    // `{k, v}` → keyed element `k: v` (dictionary Add(k, v)).
                    if complex.Expressions.Count != 2 {
                        this.context.ReportUnsupported(
                            element,
                            "collection initializer element with other than two values has no canonical G# form (ADR-0117)."
                        )
                        return nil
                    }
                    // Issue #2429: resolve the actual `Add(key, value)` overload
                    // gsc bound for this element (Roslyn's dedicated collection-
                    // initializer symbol API — a plain `GetSymbolInfo` on the
                    // element has nothing to bind to, it is not itself a call
                    // syntax) so each argument's target parameter type decides
                    // whether that argument needs forgiveness. Issue #2521 also
                    // passes the parameter symbol so a same-compilation
                    // promotion is honored while an imported parameter's
                    // already-emitted contract cannot be widened by consumer
                    // taint.
                    let boundAddMethod IMethodSymbol? = this
                        .context
                        .SemanticModel
                        .GetCollectionInitializerSymbolInfo(complex)
                        .Symbol as IMethodSymbol
                    var addMethod IMethodSymbol? = boundAddMethod
                    addMethod = if constructedType is not INamedTypeSymbol namedType || addMethod == nil {
                        addMethod
                    } else {
                        this.GetProjectedMember(namedType, addMethod) as IMethodSymbol ?? addMethod
                    }
                    elements.Add(
                        CollectionInitializerElement(
                            this.TranslateCollectionAddArgument(complex.Expressions[0], 0, addMethod, boundAddMethod),
                            this.TranslateCollectionAddArgument(complex.Expressions[1], 1, addMethod, boundAddMethod),
                            indexed: false
                        )
                    )
                } else {
                    // Bare element `e` → `Add(e)`. Same `Add`-overload resolution
                    // as the keyed shape above, keyed to the single value
                    // parameter.
                    let boundAddMethod IMethodSymbol? = this
                        .context
                        .SemanticModel
                        .GetCollectionInitializerSymbolInfo(element)
                        .Symbol as IMethodSymbol
                    var addMethod IMethodSymbol? = boundAddMethod
                    addMethod = if constructedType is not INamedTypeSymbol namedType || addMethod == nil {
                        addMethod
                    } else {
                        this.GetProjectedMember(namedType, addMethod) as IMethodSymbol ?? addMethod
                    }
                    elements.Add(
                        CollectionInitializerElement(
                            this.TranslateCollectionAddArgument(element, 0, addMethod, boundAddMethod)
                        )
                    )
                }
            }
            return elements
        }

        private func TranslateCollectionAddArgument(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            index int32,
            projectedAdd IMethodSymbol?,
            boundAdd IMethodSymbol?
        ) GExpression? {
            let translated = this.TranslateExpression(expression)
            if projectedAdd == nil ||
                !this.TryGetCollectionInitializerArgumentTarget(
                    expression,
                    index,
                    projectedAdd,
                    boundAdd,
                    out var targetType,
                    out var targetParameter
                ) {
                return translated
            }
            let value = this.CoerceCollectionAddValue(expression, translated, targetType, addParameter: targetParameter)
            return this.ForgiveInitializerElementValue(expression, value, targetType, targetParameter)
        }

        private func CoerceCollectionAddValue(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            translated GExpression?,
            targetType ITypeSymbol?,
            explicitNumericTarget GTypeReference? = nil,
            addParameter IParameterSymbol? = nil
        ) GExpression? {
            if addParameter != nil {
                let pinned = this.PreserveWideCollectionAddArgument(expression, translated, targetType, addParameter)
                if !object.ReferenceEquals(pinned, translated) {
                    return pinned
                }
            }
            if targetType?.TypeKind == TypeKind.Enum &&
                this.context.SemanticModel.GetConversion(expression).IsEnumeration {
                return this.CoerceOperandTo(translated, targetType, expression.GetLocation())
            }
            if explicitNumericTarget != nil {
                let sourceType = this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.SyntaxDispatch)
                if sourceType != nil &&
                    targetType != nil &&
                    IsPrimitiveNumeric(sourceType) &&
                    IsPrimitiveNumeric(targetType) &&
                    !SymbolEqualityComparer.Default.Equals(sourceType, targetType) {
                    return ConversionExpression(explicitNumericTarget, translated)
                }
            }
            return this.CoerceCovariantArrayConversion(
                expression,
                this.CoerceNumericArgumentToConverted(expression, translated, targetType, targetsConcrete: true),
                targetType
            )
        }

        private func TryAnalyzeStructConstructor(
            ctorSymbol IMethodSymbol?,
            valueType INamedTypeSymbol?,
            out plan StructConstructorPlan?,
            out unsupportedReason string?
        ) bool {
            return this.TryAnalyzeStructConstructor(
                ctorSymbol,
                valueType,
                HashSet[IMethodSymbol](SymbolEqualityComparer.Default),
                out plan,
                out unsupportedReason
            )
        }

        private func TryAnalyzeStructConstructor(
            ctorSymbol IMethodSymbol?,
            valueType INamedTypeSymbol?,
            activeConstructors HashSet[IMethodSymbol],
            out plan StructConstructorPlan?,
            out unsupportedReason string?
        ) bool {
            plan = nil
            if ctorSymbol == nil || valueType == nil || ctorSymbol.MethodKind != MethodKind.Constructor {
                unsupportedReason = "the invoked struct constructor could not be resolved via the semantic model; " +
                    "a G# struct literal cannot be built safely (issue #1739; issue #2435)."
                return false
            }
            if !activeConstructors.Add(ctorSymbol.OriginalDefinition) {
                unsupportedReason = "struct constructor delegation is recursive; a G# struct literal cannot express it (issue #2435)."
                return false
            }
            try {
                if ctorSymbol.DeclaringSyntaxReferences.Length != 1 ||
                    ctorSymbol.DeclaringSyntaxReferences[0].GetSyntax() is not Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .ConstructorDeclarationSyntax ctorSyntax ||
                    ctorSyntax.Body == nil ||
                    ctorSyntax.ExpressionBody != nil {
                    unsupportedReason = "struct constructor is not a single block-bodied source constructor; " +
                        "a G# struct literal cannot express its logic (issue #1739; issue #2435)."
                    return false
                }
                if !this.TryGetStructConstructorSemanticModel(
                    ctorSymbol,
                    ctorSyntax,
                    out var bodySyntax,
                    out var ctorModel
                ) {
                    unsupportedReason = "struct constructor syntax belongs to no reachable compilation; " +
                        "its body cannot be analyzed for a G# struct literal (issue #1739; issue #2435)."
                    return false
                }
                let initializations = List[StructMemberInitialization]()
                let memberNames = HashSet[string](StringComparer.Ordinal)
                let parameterUseCounts = [ctorSymbol.Parameters.Length]int32
                if ctorSyntax.Initializer != nil {
                    let initializerModel = TranslationContext.GetEffectiveSemanticModel(
                        ctorModel!!.Compilation,
                        ctorSyntax.SyntaxTree
                    )
                    if !ctorSyntax
                        .Initializer!!
                        .ThisOrBaseKeyword
                        .IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ThisKeyword) {
                        unsupportedReason = "struct constructor has a base-constructor initializer; " +
                            "a G# struct literal cannot express it (issue #2435)."
                        return false
                    }
                    let delegatedCtor IMethodSymbol? = initializerModel
                        .GetSymbolInfo(ctorSyntax.Initializer!!)
                        .Symbol as IMethodSymbol
                    if !this.TryAnalyzeStructConstructor(
                        delegatedCtor,
                        valueType,
                        activeConstructors,
                        out var delegatedPlan,
                        out unsupportedReason
                    ) {
                        return false
                    }
                    let initializerArguments = ctorSyntax.Initializer!!.ArgumentList.Arguments
                    if initializerArguments.Any(
                        (a ArgumentSyntax) -> a.NameColon != nil ||
                            !a.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.None)
                    ) ||
                        initializerArguments.Count != delegatedCtor!!.Parameters.Length {
                        unsupportedReason = "struct constructor delegation uses named, ref/out/in, optional, or otherwise " +
                            "non-positional arguments; no canonical G# struct-literal lowering exists yet (issue #2435)."
                        return false
                    }
                    for delegatedInitialization in delegatedPlan!!.Initializations {
                        var remapped = delegatedInitialization
                        if delegatedInitialization.ParameterOrdinal is int32 delegatedOrdinal {
                            let argumentExpression = initializerArguments[delegatedOrdinal].Expression
                            if !this.TryClassifyStructInitializerValue(
                                argumentExpression,
                                initializerModel,
                                ctorSymbol,
                                out var parameterOrdinal,
                                out var fixedExpression,
                                out unsupportedReason
                            ) {
                                return false
                            }
                            remapped = if parameterOrdinal is int32 remappedOrdinal {
                                StructMemberInitialization(delegatedInitialization.MemberName, remappedOrdinal)
                            } else {
                                StructMemberInitialization(delegatedInitialization.MemberName, fixedExpression)
                            }
                        }
                        if !memberNames.Add(remapped.MemberName!!) {
                            unsupportedReason = "struct constructor initializes member '${remapped.MemberName}' more than once across " +
                                "constructor delegation; collapsing those writes into one struct-literal field could drop evaluation " +
                                "or side effects (issue #2435)."
                            return false
                        }
                        if remapped.ParameterOrdinal is int32 ordinal {
                            parameterUseCounts[ordinal]++
                        }
                        initializations.Add(remapped)
                    }
                }
                for statement in bodySyntax!!.Body!!.Statements {
                    if statement is not Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionStatementSyntax exprStatement ||
                        exprStatement.Expression is not Microsoft
                            .CodeAnalysis
                            .CSharp
                            .Syntax
                            .AssignmentExpressionSyntax assignment ||
                        !assignment.OperatorToken.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.EqualsToken) {
                        unsupportedReason = "struct constructor has a statement other than a plain member assignment; " +
                            "a G# struct literal cannot express its logic (issue #1739; issue #2435)."
                        return false
                    }
                    let leftSymbol ISymbol? = ctorModel.GetSymbolInfo(assignment.Left).Symbol
                    let memberName string? = switch leftSymbol {
                        case f is IFieldSymbol when !f.IsStatic &&
                            SymbolEqualityComparer.Default.Equals(
                                f.ContainingType,
                                valueType.OriginalDefinition
                            ): f.Name
                        case p is IPropertySymbol when !p.IsStatic &&
                            SymbolEqualityComparer.Default.Equals(
                                p.ContainingType,
                                valueType.OriginalDefinition
                            ): p.Name
                        default: default(string?)
                    }
                    if memberName == nil || !memberNames.Add(memberName) {
                        unsupportedReason = "struct constructor assignment does not target a unique instance field/property " +
                            "of the declaring struct; a G# struct literal cannot preserve it (issue #2435)."
                        return false
                    }
                    if !this.TryClassifyStructInitializerValue(
                        assignment.Right,
                        ctorModel,
                        ctorSymbol,
                        out var parameterOrdinal,
                        out var fixedExpression,
                        out unsupportedReason
                    ) {
                        return false
                    }
                    if parameterOrdinal is int32 ordinal {
                        parameterUseCounts[ordinal]++
                        initializations.Add(StructMemberInitialization(memberName, ordinal))
                    } else {
                        initializations.Add(StructMemberInitialization(memberName, fixedExpression))
                    }
                }
                if parameterUseCounts.Any((count int32) -> count != 1) {
                    unsupportedReason = "struct constructor does not consume every argument exactly once in a direct member " +
                        "assignment/delegation. Repeating an argument expression could duplicate side effects, while omitting it " +
                        "could drop evaluation; no canonical G# struct-literal lowering exists (issue #1739; issue #2435)."
                    return false
                }
                let declaredInstanceConstructorCount = ctorSymbol
                    .ContainingType
                    .InstanceConstructors
                    .Count((constructor IMethodSymbol) -> !constructor.DeclaringSyntaxReferences.IsEmpty)
                let fixedInitializersAreDeclaredOnType = declaredInstanceConstructorCount == 1 &&
                    ctorSyntax.Initializer == nil
                plan = StructConstructorPlan(ctorSymbol, initializations, fixedInitializersAreDeclaredOnType)
                unsupportedReason = nil
                return true
            } finally {
                activeConstructors.Remove(ctorSymbol.OriginalDefinition)
            }
        }

        private func TryGetStructConstructorSemanticModel(
            ctorSymbol IMethodSymbol,
            ctorSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ConstructorDeclarationSyntax,
            out bodySyntax Microsoft.CodeAnalysis.CSharp.Syntax.ConstructorDeclarationSyntax?,
            out ctorModel SemanticModel?
        ) bool {
            let owningCompilation = this.context.SourceCompilation(ctorSymbol)
            if owningCompilation != nil && owningCompilation.ContainsSyntaxTree(ctorSyntax.SyntaxTree) {
                bodySyntax = TranslationContext.GetEffectiveDeclaration(ctorSyntax, owningCompilation, out var model) as
                Microsoft.CodeAnalysis.CSharp.Syntax.ConstructorDeclarationSyntax
                ctorModel = model
                return true
            }
            ctorModel = nil
            bodySyntax = nil
            return false
        }

        private func TryClassifyStructInitializerValue(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            ctorModel SemanticModel?,
            ctorSymbol IMethodSymbol?,
            out parameterOrdinal int32?,
            out fixedExpression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            out unsupportedReason string?
        ) bool {
            let directSymbol ISymbol? = ctorModel.GetSymbolInfo(expression).Symbol
            if directSymbol is IParameterSymbol parameter &&
                SymbolEqualityComparer.Default.Equals(
                    parameter.ContainingSymbol.OriginalDefinition,
                    ctorSymbol!!.OriginalDefinition
                ) {
                parameterOrdinal = parameter.Ordinal
                fixedExpression = nil
                unsupportedReason = nil
                return true
            }
            for descendant in expression.DescendantNodesAndSelf() {
                if descendant is ThisExpressionSyntax || descendant is BaseExpressionSyntax {
                    parameterOrdinal = nil
                    fixedExpression = nil
                    unsupportedReason = "struct constructor initializer expression reads the current instance; " +
                        "a G# struct literal has no constructor-body receiver (issue #2435)."
                    return false
                }
                if descendant is not SimpleNameSyntax simpleName {
                    continue
                }
                let symbol ISymbol? = ctorModel.GetSymbolInfo(simpleName).Symbol
                let isInstanceMember = switch symbol {
                    case field is IFieldSymbol: !field.IsStatic
                    case property is IPropertySymbol: !property.IsStatic
                    case method is IMethodSymbol: !method.IsStatic
                    case event is IEventSymbol: !event.IsStatic
                    default: false
                }
                if symbol is IParameterSymbol || symbol is ILocalSymbol || isInstanceMember {
                    parameterOrdinal = nil
                    fixedExpression = nil
                    unsupportedReason = "struct constructor initializer expression transforms a constructor parameter, local, " +
                        "or instance member instead of assigning a parameter directly. Re-evaluating it in a G# struct literal " +
                        "cannot be proven equivalent (issue #1739; issue #2435)."
                    return false
                }
            }
            parameterOrdinal = nil
            fixedExpression = expression
            unsupportedReason = nil
            return true
        }

        private func TryInstantiateStructConstructorPlan(
            plan StructConstructorPlan?,
            arguments IReadOnlyList[(ParameterOrdinal int32, Value GExpression?)],
            out fieldInitializers List[FieldInitializer]?,
            out unsupportedReason string?
        ) bool {
            fieldInitializers = List[FieldInitializer]()
            if arguments.Count != plan!!.Constructor!!.Parameters.Length {
                unsupportedReason = "translated constructor argument count does not match the resolved struct constructor; " +
                    "a G# struct literal cannot be built safely (issue #2435)."
                return false
            }
            let byParameterOrdinal = plan!!
                .Initializations
                .Where((initialization StructMemberInitialization) -> initialization.ParameterOrdinal != nil)
                .ToDictionary((initialization StructMemberInitialization) -> initialization.ParameterOrdinal!!)
            for (parameterOrdinal, argumentValue) in arguments {
                if !byParameterOrdinal.TryGetValue(parameterOrdinal, out var initialization) {
                    unsupportedReason = "struct constructor argument could not be matched to its initialized member; " +
                        "a G# struct literal cannot be built safely (issue #2435)."
                    fieldInitializers = nil
                    return false
                }
                fieldInitializers!!.Add(
                    FieldInitializer(
                        this.EmittedName(
                            plan!!
                                .Constructor!!
                                .ContainingType
                                .GetMembers(initialization.MemberName!!)
                                .FirstOrDefault(),
                            initialization.MemberName
                        ),
                        argumentValue
                    )
                )
            }
            for initialization in plan!!.Initializations {
                if initialization.ParameterOrdinal != nil || plan!!.FixedInitializersAreDeclaredOnType {
                    continue
                }
                let fixedExpression Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ExpressionSyntax? = initialization.FixedExpression
                let constructorOwner = if plan!!.Constructor is {} constructor {
                    this.context.SourceCompilation(constructor)
                } else {
                    nil
                }
                if !object.ReferenceEquals(constructorOwner, this.context.Compilation) {
                    unsupportedReason = "a source struct constructor in another compilation contains a fixed initializer " +
                        "expression; that expression cannot yet be rebound safely at this call site (issue #2435)."
                    fieldInitializers = nil
                    return false
                }
                using let modelScope = this.context.UseSemanticModelFor(fixedExpression!!.SyntaxTree)
                let value GExpression? = this.TranslateExpression(fixedExpression)
                fieldInitializers!!.Add(
                    FieldInitializer(
                        this.EmittedName(
                            plan!!
                                .Constructor!!
                                .ContainingType
                                .GetMembers(initialization.MemberName!!)
                                .FirstOrDefault(),
                            initialization.MemberName
                        ),
                        value
                    )
                )
            }
            unsupportedReason = nil
            return true
        }

        private func TranslateCast(cast CastExpressionSyntax) GExpression {
            if this.TryGetInterpolatedStringHandlerCreation(cast, out var handlerOp) {
                return this.TranslateInterpolatedStringHandlerCreation(handlerOp!!)
            }
            // C# explicit casts map to G# explicit conversions (ADR-0115 §B.17
            // and ADR-0167). Numeric/value conversions retain `T(expr)`.
            // Reference casts use constructor-independent `cast[T](expr)` so a
            // target class's applicable one-argument constructor cannot change
            // cast semantics.
            let targetSymbol ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                cast.Type,
                RawRoslynTypeReason.OverloadResolution
            )
            let sourceSymbol ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                cast.Expression,
                RawRoslynTypeReason.OverloadResolution
            )
            var targetType GTypeReference? = if targetSymbol != nil {
                this.typeMapper.Map(targetSymbol, this.context, cast.Type.GetLocation())
            } else {
                cast[GTypeReference](NamedTypeReference(cast.Type.ToString()))
            }
            if targetSymbol is INamedTypeSymbol delegateTarget && delegateTarget.TypeKind == TypeKind.Delegate {
                targetType = this.typeMapper.MapNominalDelegate(delegateTarget, this.context, cast.Type.GetLocation())
                if this.IsObliviousCompilation() &&
                    IsSystemFuncDelegate(delegateTarget) &&
                    Unparenthesize(cast.Expression) is AnonymousFunctionExpressionSyntax castLambda &&
                    !this.LambdaBodyReturnsNilableBeyondItsCSharpType(castLambda) &&
                    this.LambdaResultFlowsToNullableSink(castLambda, ignoreExplicitDelegateCast: true) &&
                    targetType is NamedTypeReference{TypeArguments: {Count: > 0} delegateTypeArgs} namedDelegateRef &&
                    delegateTarget.DelegateInvokeMethod is {ReturnsVoid: false} delegateInvoke &&
                    TranslationContext
                        .GetRawCSharpReturnType(delegateInvoke, RawRoslynTypeReason.OverloadResolution)
                        .IsReferenceType &&
                    !delegateTypeArgs[delegateTypeArgs.Count - 1].IsNullable {
                    let widenedArgs = List[GTypeReference](delegateTypeArgs)
                    widenedArgs[widenedArgs.Count - 1] = MakeNullable(widenedArgs[widenedArgs.Count - 1])!!
                    targetType = NamedTypeReference(
                        namedDelegateRef.Name,
                        widenedArgs,
                        namedDelegateRef.ContainingType
                    ){IsNullable = namedDelegateRef.IsNullable}
                }
            }
            var effectiveCastTargetType GTypeReference? = if cast.Type is NullableTypeSyntax &&
                !targetType!!.IsNullable &&
                CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(targetSymbol) {
                MakeNullable(targetType)
            } else {
                targetType
            }
            if targetSymbol != nil && effectiveCastTargetType != nil {
                effectiveCastTargetType = this.PromoteCastTargetType(
                    cast,
                    sourceSymbol,
                    targetSymbol,
                    effectiveCastTargetType
                )
            }
            if IsNullOrSuppressedNull(cast.Expression) &&
                (targetSymbol != nil && targetSymbol.IsReferenceType == true || targetType!!.IsNullable) {
                // Typed null keeps overload selection without an unparseable
                // conversion such as `[]char(nil)` or `Guid?(nil)`.
                return DefaultValueExpression(effectiveCastTargetType)
            }
            var operand GExpression? = this.TranslateExpression(cast.Expression)
            if this.TranslateEnumCast(cast, operand, sourceSymbol, targetSymbol) is {} enumCast {
                return enumCast
            }
            let conversion = if targetSymbol == nil {
                default(Conversion)
            } else {
                this.context.SemanticModel.ClassifyConversion(cast.Expression, targetSymbol, isExplicitInSource: true)
            }
            if !(cast.Type is NullableTypeSyntax) &&
                this.CastUsesCheckedReferenceConversion(cast) &&
                !this.GSharpExpressionIsStaticallyNonNull(cast.Expression) &&
                this.IsFlowNarrowedAnnotatedReference(cast.Expression) {
                operand = EnsureNonNullAssertion(operand)
            }
            // Issue #4356: an operand that is `T?` only on the G# analyzer API
            // (`(SyntaxToken)parameter.Identifier`, `(object)operation.Syntax`).
            // Roslyn sees an identity/reference conversion from a non-null value;
            // G# sees `T?` converted to a non-null type, so assert the operand —
            // the same bridge every other value position takes.
            if !(cast.Type is NullableTypeSyntax) &&
                this.AnalyzerBridgeTargetIsNonNull(targetSymbol) &&
                this.IsGSharpNullableAnalyzerExpression(cast.Expression) {
                operand = EnsureNonNullAssertion(operand)
            }
            if conversion.IsBoxing {
                let useUnambiguousCast = targetSymbol?.SpecialType != SpecialType.System_Object
                return ConversionExpression(effectiveCastTargetType, operand, useUnambiguousCast)
            }
            // Preserve explicit class/interface-to-object casts when they
            // supply a surrounding expression's common type, such as
            // `(object?)text ?? DBNull.Value`. Dropping the upcast leaves
            // incompatible operands in G# even though the C# expression is
            // object-typed. G# accepts the canonical `object(expr)` /
            // `object?(expr)` conversion form for these upcasts.
            if targetSymbol?.SpecialType == SpecialType.System_Object &&
                sourceSymbol != nil &&
                sourceSymbol.IsReferenceType == true {
                if !effectiveCastTargetType!!.IsNullable &&
                    this.IsObliviousCompilation() &&
                    (
                        IsAnnotatedNullableReference(sourceSymbol) ||
                            ObliviousNullabilityAnalyzer.IsSemanticallyNullableInitializer(
                                cast.Expression,
                                this.context.SemanticModel
                            )
                    ) &&
                    this.CastFlowsIntoNullableObjectSink(cast) {
                    effectiveCastTargetType = MakeNullable(effectiveCastTargetType)
                }
                return ConversionExpression(effectiveCastTargetType, operand)
            }
            // Issue #3843: a C# reference cast over a NULLABLE operand stays
            // `cast[T](expr)`. It used to lower to the null-preserving safe
            // cast `expr as T` (issue #3501/#3567), on the premise that
            // `cast[T]` required a non-null operand — a premise that was only
            // ever true for the UPCAST direction, and is no longer true at all
            // (ADR-0167; `Conversion.HasCheckedReferenceConversion` now admits
            // the nullable-source widening too). `as` was the wrong rendering
            // twice over: its `T?` result made a `Select(cast).Where(x => x !=
            // nil).OrderBy(...)` chain emit a nullable element type into a
            // non-nullable continuation, and — the silent half — it turned a
            // wrong-type cast from a throw into a nil. `cast[T]` matches C#
            // `(T)x` exactly: nil in → nil out, wrong type → InvalidCastException,
            // static result non-nullable.
            let conversionTargetType GTypeReference? = effectiveCastTargetType
            // Issue #3907: a TUPLE target has no `T(expr)` spelling. That form
            // renders as `(TaskArm, SelectWaiter)(state)`, which G# reads as a
            // call on a parenthesized expression rather than a conversion —
            // `((TaskArm, SelectWaiter))state!` in ArmDescriptor.cs came out as
            // eight "variable doesn't exist" errors. `cast[(A, B)](expr)` is the
            // only form that binds, and it is what the unambiguous flag emits.
            // Issue #4350: native slice types are not identifier/generic call
            // heads, so `slice[T]?(value)` does not parse as a conversion call.
            // The intrinsic form accepts any type clause and preserves the
            // explicit nullable value conversion.
            let unwrapsTarget = sourceSymbol is INamedTypeSymbol nullable &&
                nullable.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                SymbolEqualityComparer.Default.Equals(nullable.TypeArguments[0], targetSymbol)
            let unambiguous = !conversion.Exists ||
                this.CastUsesCheckedReferenceConversion(cast) ||
                (
                    conversion.IsUserDefined &&
                        (this.IsWithinExpressionTreeLambda(cast) || this.IsWithinQuotedQueryClause(cast))
                ) ||
                (
                    (conversion.IsUserDefined || conversion.IsUnboxing || conversion.IsIdentity || unwrapsTarget) &&
                        targetSymbol is INamedTypeSymbol named &&
                        named.OriginalDefinition.SpecialType == SpecialType.None &&
                        named.InstanceConstructors.Any(
                            (constructor IMethodSymbol) -> constructor.Parameters.Length > 0 &&
                                constructor
                                    .Parameters
                                    .Skip(1)
                                    .All((parameter IParameterSymbol) -> parameter.IsOptional || parameter.IsParams)
                        )
                ) ||
                targetSymbol is INamedTypeSymbol &&
                targetSymbol.IsTupleType == true ||
                conversionTargetType is NativeSliceTypeReference ||
                conversionTargetType is ManagedReferenceTypeReference
            return ConversionExpression(conversionTargetType, operand, unambiguous)
        }

        private func CastUsesCheckedReferenceConversion(cast CastExpressionSyntax) bool {
            let target ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                cast.Type,
                RawRoslynTypeReason.OverloadResolution
            )
            let source ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                cast.Expression,
                RawRoslynTypeReason.OverloadResolution
            )
            let conversion = if source == nil || target == nil {
                default(Conversion)
            } else {
                this.context.Compilation.ClassifyConversion(source, target)
            }
            return conversion.IsReference ||
                (
                    conversion.IsIdentity &&
                        (source != nil && source.IsReferenceType == true) &&
                        (target != nil && target.IsReferenceType == true)
                ) ||
                (conversion.IsExplicit && source is ITypeParameterSymbol && target?.TypeKind == TypeKind.Interface) ||
                (source?.TypeKind == TypeKind.Dynamic && (target != nil && target.IsReferenceType == true))
        }

        private func TranslateWith(with Microsoft.CodeAnalysis.CSharp.Syntax.WithExpressionSyntax) GExpression {
            // C# `expr with { Field = value, ... }` maps to the canonical G#
            // copy/update form `expr with { Field = value, ... }` for data
            // structs / data classes (spec §Struct literals; ADR-0115 §B.4). The
            // update fields keep `=` (distinct from the `:` of a struct literal).
            let updates = List[FieldInitializer]()
            for element in with.Initializer.Expressions {
                if element is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                    assignment.Left is IdentifierNameSyntax name {
                    updates.Add(
                        FieldInitializer(
                            this.EmittedName(name, name.Identifier),
                            this.TranslateExpression(assignment.Right)
                        )
                    )
                } else {
                    this.context.ReportUnsupported(
                        element,
                        "with-expression element is not a simple `Field = value` assignment; no canonical G# copy/update form yet (ADR-0115 §B.4)."
                    )
                }
            }
            return WithExpression(this.TranslateExpression(with.Expression), updates)
        }

        private func MapTypeArguments(generic GenericNameSyntax) IReadOnlyList[GTypeReference] {
            // Issue #2500: an individual NullableTypeSyntax can bind as its
            // underlying type parameter and lose the explicit annotation.
            // Prefer the constructed method/type symbol, whose TypeArguments
            // retain nullability recursively for every semantic type shape.
            var boundTypeArguments = this.GetBoundTypeArguments(generic)
            if GetContainingInvocation(generic) is {} invocation &&
                this.effectiveTypes.GetProjectedCallable(invocation).ProjectedMethod is {} projectedMethod {
                boundTypeArguments = projectedMethod.TypeArguments
            }
            let result = List[GTypeReference]()
            for var i = 0; i < generic.TypeArgumentList.Arguments.Count; i++ {
                let argument = generic.TypeArgumentList.Arguments[i]
                let symbol ITypeSymbol? = if i < boundTypeArguments.Length {
                    boundTypeArguments[i]
                } else {
                    this.context.GetRawCSharpExpressionType(argument, RawRoslynTypeReason.OverloadResolution)
                }
                // Issue #4113: an explicit type argument (`Assert.IsType<EventHandler>(x)`)
                // is, like a variable's declared type, an EXPLICITLY WRITTEN source
                // type — MapExplicitType's named-CLR-delegate-identity rule
                // (issue #2835/#3841) applies here for the same reason: the general
                // Map() pipeline's structural-arrow canonicalization silently
                // rewrote `IsType<EventHandler>` into `IsType<Action<object,
                // EventArgs>>`, a different runtime type, defeating exactly the
                // identity check the call was making.
                var mapped GTypeReference? = if symbol != nil {
                    this.typeMapper.MapExplicitType(symbol, this.context, argument.GetLocation())
                } else {
                    cast[GTypeReference](NamedTypeReference(argument.ToString()))
                }
                // Issue #5541: a stated type argument spells the nullable positions
                // that an oblivious container argument gives it.
                if GetContainingInvocation(generic) is {} call {
                    mapped = this.PromoteObliviousTypeArgument(mapped, symbol, call, i)
                }
                result.Add(mapped!!)
            }
            return result
        }

        // Issue #4525: project the callable through the nullable managed-reference
        // type arguments G# requires for array storage. This covers method and
        // containing-type parameters for invocations and constructions.
        private func TryGetManagedReferenceArrayProjectedMethod(
            call Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            out projected IMethodSymbol?
        ) bool {
            let callable = this.effectiveTypes.GetProjectedCallable(call)
            projected = callable.ProjectedMethod
            return callable.WasProjected
        }

        // Operand capture can query the same projection before the call is emitted.
        // Re-analysis may see a new overlay epoch but must not duplicate an identical report.
        private func ReportManagedReferenceProjectionUnsupported(
            call Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            message string
        ) {
            if this
                .context
                .Diagnostics
                .Any(
                    (diagnostic TranslationDiagnostic) ->
                    diagnostic.Severity == TranslationSeverity.Unsupported &&
                        diagnostic.Message == message &&
                        diagnostic.Location is {} location &&
                        object.ReferenceEquals(location.SourceTree, call.SyntaxTree) &&
                        location.SourceSpan.Equals(call.Span)
                ) {
                return
            }
            this.context.ReportUnsupported(call, message)
        }

        private func TryGetManagedReferenceArrayProjectedMethodCore(
            call Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            out projected IMethodSymbol?
        ) bool {
            this.state.ManagedReferenceArrayNullable.ProjectedMethodQueryCount++
            if this.state.ManagedReferenceArrayProjectedCallsInProgress.Contains(call) {
                if this.effectiveTypes.TryGetProjectedMethodByCallUnversioned(call, out projected) {
                    return projected != nil
                }
                projected = nil
                return false
            }
            if this.effectiveTypes.TryGetProjectedMethodByCall(call, out projected) {
                return projected != nil
            }
            projected = nil
            if this.context.GetSymbolInfo(call).Symbol is not IMethodSymbol method ||
                !this.MethodMayRequireManagedReferenceArrayProjection(method) {
                return false
            }
            // Cache an in-progress sentinel before inspecting arguments and
            // local initializer/member flows, which can refer back to this call.
            this.effectiveTypes.AddProjectedMethodByCall(call, nil)
            this.state.ManagedReferenceArrayProjectedCallsInProgress.Add(call)
            let Complete = func(result bool) bool {
                this.state.ManagedReferenceArrayProjectedCallsInProgress.Remove(call)
                if !result {
                    if this.context.IsSuppressingDiagnostics {
                        this.effectiveTypes.RemoveProjectedMethodByCall(call)
                    } else {
                        this.effectiveTypes.SetProjectedMethodByCall(call, nil)
                    }
                    this.DiscardDependentManagedReferenceArrayProjections(call)
                }
                return result
            }
            var projectedReceiver INamedTypeSymbol? = nil
            var typeReceiverCanProject = false
            let invocationReceiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax? = switch call {
                case InvocationExpressionSyntax{
                    Expression: MemberAccessExpressionSyntax receiverMember
                }: receiverMember.Expression
                case InvocationExpressionSyntax{
                    Expression: MemberBindingExpressionSyntax receiverBinding
                }: this.GetConditionalBindingReceiver(receiverBinding)
                default: default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
            }
            if invocationReceiver != nil {
                if this.GetProjectedReceiverType(invocationReceiver) is INamedTypeSymbol receiverType &&
                    this
                        .GetReceiverTypeHierarchy(receiverType)
                        .FirstOrDefault(
                            (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                candidate.OriginalDefinition,
                                method.ContainingType?.OriginalDefinition
                            )
                        ) is {} matchingReceiverType &&
                    !SymbolEqualityComparer.IncludeNullability.Equals(matchingReceiverType, method.ContainingType) {
                    projectedReceiver = matchingReceiverType
                } else if this.context.GetSymbolInfo(invocationReceiver).Symbol is INamedTypeSymbol receiverNamedType &&
                    this
                        .GetReceiverTypeHierarchy(receiverNamedType)
                        .Any(
                            (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                candidate.OriginalDefinition,
                                method.ContainingType?.OriginalDefinition
                            )
                        ) {
                    typeReceiverCanProject = true
                }
            } else if call is InvocationExpressionSyntax{Expression: SimpleNameSyntax} &&
                !method.IsStatic &&
                this
                    .context
                    .SemanticModel
                    .GetEnclosingSymbol(call.SpanStart)
                    ?.ContainingType is INamedTypeSymbol enclosingReceiver &&
                this.HasProjectedBaseType(enclosingReceiver) &&
                this
                    .GetReceiverTypeHierarchy(enclosingReceiver)
                    .FirstOrDefault(
                        (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                            candidate.OriginalDefinition,
                            method.ContainingType?.OriginalDefinition
                        )
                    ) is {} matchingEnclosingReceiver &&
                !SymbolEqualityComparer.IncludeNullability.Equals(matchingEnclosingReceiver, method.ContainingType) {
                projectedReceiver = matchingEnclosingReceiver
            }
            let canProjectContainingTypeFromArguments = typeReceiverCanProject ||
                (
                    call is BaseObjectCreationExpressionSyntax objectCreation &&
                        this.ObjectCreationCanProjectContainingType(objectCreation)
                )
            let projectedMethodArguments = NullableTypeSymbolSlots(method.TypeArguments.Length)
            let observedMethodArguments = NullableTypeSymbolSlots(method.TypeArguments.Length)
            let observedMethodArgumentsRequireExactMatch = [method.TypeArguments.Length]bool
            let effectiveContainingType = projectedReceiver ?? method.ContainingType
            let containingTypes = if effectiveContainingType == nil {
                ImmutableArray[INamedTypeSymbol].Empty
            } else {
                NamedTypeAndContainingTypes(effectiveContainingType).ToImmutableArray()
            }
            let containingTypeArguments = containingTypes
                .SelectMany(
                    func(type INamedTypeSymbol) IEnumerable[ITypeSymbol] {
                        return type.TypeArguments
                    }
                )
                .ToImmutableArray()
            let containingTypeParameters = containingTypes
                .SelectMany(
                    func(type INamedTypeSymbol) IEnumerable[ITypeParameterSymbol] {
                        return type.OriginalDefinition.TypeParameters
                    }
                )
                .ToImmutableArray()
            let projectedContainingArguments = NullableTypeSymbolSlots(containingTypeArguments.Length)
            let observedContainingArguments = NullableTypeSymbolSlots(containingTypeArguments.Length)
            let observedContainingArgumentsRequireExactMatch = [containingTypeArguments.Length]bool
            var blockedParameter ITypeParameterSymbol? = nil
            var conflictingParameter ITypeParameterSymbol? = nil
            var conflictInvolvesManagedReference = false
            var fixedStorageNeedsNullableArgument = false
            let RecordWidenedTypeParameters = func(
                typeArguments ImmutableArray[ITypeSymbol],
                typeParameters ImmutableArray[ITypeParameterSymbol],
                projectedArguments NullableTypeSymbolSlots,
                observedArguments NullableTypeSymbolSlots,
                observedArgumentsRequireExactMatch []bool,
                parameterType ITypeSymbol?,
                argumentType ITypeSymbol?,
                apply bool,
                nullableArrayArgument bool = false,
                requiresExactMatch bool = false,
                observedValueWins bool = false
            ) bool {
                var needsProjection = false
                for var i = 0; i < projectedArguments.Length; i++ {
                    let hasProjectedArgument = TryGetProjectedTypeArgument(
                        parameterType,
                        argumentType,
                        typeParameters[i],
                        this.context.Compilation,
                        out var projectedArgument,
                        out var argumentProjectionConflict
                    )
                    if argumentProjectionConflict {
                        conflictingParameter ??= typeParameters[i]
                        conflictInvolvesManagedReference |= CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            typeArguments[i],
                            this.context.Compilation
                        ) ||
                            CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                                argumentType,
                                this.context.Compilation
                            )
                        continue
                    }
                    if !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                        typeArguments[i],
                        this.context.Compilation
                    ) ||
                        (
                            !hasProjectedArgument &&
                                (!nullableArrayArgument || !TypeContainsTypeParameter(parameterType, typeParameters[i]))
                        ) {
                        continue
                    }
                    if !hasProjectedArgument {
                        projectedArgument = typeArguments[i]
                    }
                    var effectiveProjectedArgument ITypeSymbol? = projectedArgument
                    if !(effectiveProjectedArgument is IArrayTypeSymbol) &&
                        nullableArrayArgument &&
                        (
                            !hasProjectedArgument ||
                                SymbolEqualityComparer.IncludeNullability.Equals(
                                    typeArguments[i],
                                    effectiveProjectedArgument
                                )
                        ) {
                        effectiveProjectedArgument = NullabilityImportAdapter.WithDeclaredNullable(
                            effectiveProjectedArgument!!
                        )
                    }
                    if apply &&
                        observedArguments.HasValue(i) &&
                        !SymbolEqualityComparer.IncludeNullability.Equals(
                            observedArguments.GetValue(i),
                            effectiveProjectedArgument
                        ) &&
                        (
                            requiresExactMatch ||
                                observedArgumentsRequireExactMatch[i] ||
                                !ProjectionTypeFitsDestination(
                                    effectiveProjectedArgument,
                                    observedArguments.GetValue(i)
                                )
                        ) {
                        if observedValueWins {
                            continue
                        }
                        conflictingParameter ??= typeParameters[i]
                        conflictInvolvesManagedReference |= CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            typeArguments[i],
                            this.context.Compilation
                        ) ||
                            CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                                argumentType,
                                this.context.Compilation
                            )
                        continue
                    }
                    if apply {
                        if !observedArguments.HasValue(i) {
                            observedArguments.SetValue(i, effectiveProjectedArgument!!)
                        }
                        observedArgumentsRequireExactMatch[i] |= requiresExactMatch
                    }
                    if SymbolEqualityComparer.IncludeNullability.Equals(typeArguments[i], effectiveProjectedArgument) {
                        continue
                    }
                    if !apply &&
                        NullabilityImportAdapter.IsDeclaredNullable(typeArguments[i]) &&
                        !NullabilityImportAdapter.IsDeclaredNullable(effectiveProjectedArgument!!) &&
                        ProjectionTypeFitsDestination(effectiveProjectedArgument, typeArguments[i]) {
                        let singleReplacement = Dictionary[ITypeParameterSymbol, ITypeSymbol](
                            SymbolEqualityComparer.Default
                        )
                        singleReplacement[typeParameters[i]] = typeArguments[i]
                        let substitutedParameterType = this.SubstituteTypeParameters(parameterType!!, singleReplacement)
                        if !requiresExactMatch &&
                            this.ProjectionTypeFitsResultDestination(argumentType, substitutedParameterType) {
                            continue
                        }
                        conflictingParameter ??= typeParameters[i]
                        conflictInvolvesManagedReference = true
                        continue
                    }
                    needsProjection = true
                    if !apply {
                        continue
                    }
                    if NullabilityImportAdapter.IsDeclaredNullable(effectiveProjectedArgument!!) &&
                        NullableTypeArgumentViolatesTranslatedConstraints(typeParameters[i]) {
                        blockedParameter ??= typeParameters[i]
                        continue
                    }
                    projectedArguments.SetValue(i, effectiveProjectedArgument!!)
                }
                return needsProjection
            }
            let RecordWidenedArguments = func(
                argument Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
                parameterType ITypeSymbol?
            ) {
                var argument = argument
                argument = Unparenthesize(argument)
                if argument is DeclarationExpressionSyntax{Type: {IsVar: true}} {
                    return
                }
                if argument is TupleExpressionSyntax tuple &&
                    parameterType is INamedTypeSymbol{IsTupleType: true} parameterTuple &&
                    tuple.Arguments.Count == parameterTuple.TupleElements.Length {
                    for var i = 0; i < tuple.Arguments.Count; i++ {
                        RecordWidenedArguments(
                            tuple.Arguments[i].Expression,
                            TranslationContext.GetRawCSharpFieldType(
                                parameterTuple.TupleElements[i],
                                RawRoslynTypeReason.OverloadResolution
                            )
                        )
                    }
                    return
                }
                if argument is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax conditional {
                    RecordWidenedArguments(conditional.WhenTrue, parameterType)
                    RecordWidenedArguments(conditional.WhenFalse, parameterType)
                    return
                }
                if argument is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax switchExpression {
                    for arm in switchExpression.Arms {
                        RecordWidenedArguments(arm.Expression, parameterType)
                    }
                    return
                }
                if argument is AnonymousFunctionExpressionSyntax lambda {
                    if GetDelegateInvokeMethod(parameterType) is {ReturnsVoid: false} invoke &&
                        GetLambdaResultTargetType(lambda, invoke) is {} lambdaResultType {
                        for result in GetLambdaResultExpressions(lambda) {
                            RecordWidenedArguments(result, lambdaResultType)
                        }
                    }
                    return
                }
                var requiresExactMatch = false
                if argument!!.Parent is ArgumentSyntax argumentSyntax &&
                    this.TryGetMethodGroupArgument(argumentSyntax, out var methodGroup, out _, out _) {
                    requiresExactMatch = !methodGroup!!.IsGenericMethod &&
                        methodGroup!!.ContainingType?.IsGenericType != true
                }
                let argumentType ITypeSymbol? = this
                    .effectiveTypes
                    .GetArgumentType(argument)
                    .StructuralEffectiveRoslynType
                let nullableArrayArgument = this.ArrayExpressionHasNullableElement(argument) ||
                    this.IsNullableArrayElementAccess(argument)
                RecordWidenedTypeParameters(
                    method.TypeArguments,
                    method.TypeParameters,
                    projectedMethodArguments,
                    observedMethodArguments,
                    observedMethodArgumentsRequireExactMatch,
                    parameterType,
                    argumentType,
                    apply: true,
                    nullableArrayArgument,
                    requiresExactMatch
                )
                if method.ContainingType != nil {
                    let needsContainingProjection = RecordWidenedTypeParameters(
                        containingTypeArguments,
                        containingTypeParameters,
                        projectedContainingArguments,
                        observedContainingArguments,
                        observedContainingArgumentsRequireExactMatch,
                        parameterType,
                        argumentType,
                        canProjectContainingTypeFromArguments,
                        nullableArrayArgument,
                        requiresExactMatch
                    )
                    fixedStorageNeedsNullableArgument |= needsContainingProjection &&
                        !canProjectContainingTypeFromArguments
                }
            }
            let RecordContainingTypeArguments = func(
                consumer IMethodSymbol,
                consumerArguments ImmutableArray[IArgumentOperation]
            ) {
                if method.ContainingType == nil || consumer.ContainingType == nil {
                    return
                }
                if this.GetProjectedMember(
                    method.ContainingType.OriginalDefinition,
                    consumer
                ) is not IMethodSymbol projectedConsumer {
                    return
                }
                for argument in consumerArguments {
                    if argument.Syntax is ArgumentSyntax argumentSyntax &&
                        argument.Parameter is {} consumerParameter &&
                        consumerParameter.Ordinal < projectedConsumer.Parameters.Length {
                        var parameterType = TranslationContext.GetRawCSharpParameterType(
                            projectedConsumer.Parameters[consumerParameter.Ordinal],
                            RawRoslynTypeReason.OverloadResolution
                        )
                        if this.TryGetExpandedParamsElementTarget(argumentSyntax, consumerParameter, out _, out _) {
                            parameterType = switch parameterType {
                                case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                case INamedTypeSymbol{
                                    TypeArguments: {Length: 1}
                                } paramsCollection: paramsCollection.TypeArguments[0]
                                default: parameterType
                            }
                        }
                        RecordWidenedArguments(argumentSyntax.Expression, parameterType)
                    }
                }
            }
            let RecordContainingTypeMember = func(
                member ISymbol?,
                argument Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
            ) {
                if method.ContainingType == nil || member == nil {
                    return
                }
                let projectedMember ISymbol? = this.GetProjectedMember(method.ContainingType.OriginalDefinition, member)
                let memberType ITypeSymbol? = switch projectedMember {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                if memberType != nil {
                    RecordWidenedArguments(argument, memberType)
                }
            }
            let RecordInitializerConsumers = func(initializer InitializerExpressionSyntax, consumerType ITypeSymbol) {
                if consumerType is IArrayTypeSymbol arrayType {
                    for assignment in initializer
                        .Expressions
                        .OfType[Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax]() {
                        RecordWidenedArguments(assignment.Right, arrayType.ElementType)
                    }
                    return
                }
                if consumerType is not INamedTypeSymbol namedConsumerType {
                    return
                }
                for element in initializer.Expressions {
                    if initializer.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CollectionInitializerExpression) {
                        let boundAddMethod IMethodSymbol? = this
                            .context
                            .SemanticModel
                            .GetCollectionInitializerSymbolInfo(element)
                            .Symbol as IMethodSymbol
                        let addMethod IMethodSymbol? = if boundAddMethod == nil {
                            default(IMethodSymbol?)
                        } else {
                            this.GetProjectedMember(namedConsumerType, boundAddMethod) as IMethodSymbol ??
                                boundAddMethod
                        }
                        let values IReadOnlyList[
                            Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
                        ] = if element is InitializerExpressionSyntax complex &&
                            element.IsKind(
                                Microsoft.CodeAnalysis.CSharp.SyntaxKind.ComplexElementInitializerExpression
                            ) {
                            complex.Expressions
                        } else {
                            cast[IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]](
                                []Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax{element}
                            )
                        }
                        for var i = 0; addMethod != nil && i < values.Count; i++ {
                            if !this.TryGetCollectionInitializerArgumentTarget(
                                values[i],
                                i,
                                addMethod,
                                boundAddMethod,
                                out var parameterType,
                                out _
                            ) {
                                break
                            }
                            RecordWidenedArguments(values[i], parameterType)
                        }
                        continue
                    }
                    if element is not Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment {
                        continue
                    }
                    var member ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
                    member = if member == nil {
                        default(ISymbol?)
                    } else {
                        this.GetProjectedMember(namedConsumerType, member) ?? member
                    }
                    let memberType ITypeSymbol? = switch member {
                        case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                            field,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                            property,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        default: default(ITypeSymbol?)
                    }
                    if memberType == nil {
                        continue
                    }
                    if assignment.Right is InitializerExpressionSyntax nested {
                        RecordInitializerConsumers(nested, memberType)
                    } else {
                        RecordWidenedArguments(assignment.Right, memberType)
                    }
                }
            }
            let arguments = switch this.context.SemanticModel.GetOperation(call) {
                case invocation is IInvocationOperation: invocation.Arguments
                case creation is IObjectCreationOperation: creation.Arguments
                default: default(ImmutableArray[IArgumentOperation])
            }
            let syntaxArguments = switch call {
                case invocation is InvocationExpressionSyntax: invocation.ArgumentList.Arguments
                case creation is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ObjectCreationExpressionSyntax: creation
                    .ArgumentList
                    ?.Arguments ??
                    default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
                case creation is ImplicitObjectCreationExpressionSyntax: creation.ArgumentList.Arguments
                default: default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
            }
            for argument in syntaxArguments {
                let parameter IParameterSymbol? = this.GetArgumentParameter(argument, method)
                if parameter == nil {
                    continue
                }
                var parameterType = TranslationContext.GetRawCSharpParameterType(
                    parameter.OriginalDefinition,
                    RawRoslynTypeReason.OverloadResolution
                )
                if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                    parameterType = switch TranslationContext.GetRawCSharpParameterType(
                        parameter.OriginalDefinition,
                        RawRoslynTypeReason.OverloadResolution
                    ) {
                        case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                        case INamedTypeSymbol{
                            TypeArguments: {Length: 1}
                        } paramsCollection: paramsCollection.TypeArguments[0]
                        default: parameterType
                    }
                }
                RecordWidenedArguments(argument.Expression, parameterType)
            }
            if method.IsGenericMethod &&
                CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceArray(
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.OverloadResolution),
                    this.context.Compilation
                ) {
                RecordWidenedTypeParameters(
                    method.TypeArguments,
                    method.TypeParameters,
                    projectedMethodArguments,
                    observedMethodArguments,
                    observedMethodArgumentsRequireExactMatch,
                    TranslationContext.GetRawCSharpReturnType(
                        method.OriginalDefinition,
                        RawRoslynTypeReason.OverloadResolution
                    ),
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.OverloadResolution),
                    apply: true,
                    nullableArrayArgument: true,
                    observedValueWins: true
                )
            }
            if method.ContainingType != nil &&
                CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceArray(
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.OverloadResolution),
                    this.context.Compilation
                ) {
                let needsContainingProjection = RecordWidenedTypeParameters(
                    containingTypeArguments,
                    containingTypeParameters,
                    projectedContainingArguments,
                    observedContainingArguments,
                    observedContainingArgumentsRequireExactMatch,
                    TranslationContext.GetRawCSharpReturnType(
                        method.OriginalDefinition,
                        RawRoslynTypeReason.OverloadResolution
                    ),
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.OverloadResolution),
                    canProjectContainingTypeFromArguments,
                    nullableArrayArgument: true
                )
                fixedStorageNeedsNullableArgument |= needsContainingProjection && !canProjectContainingTypeFromArguments
            }
            if call is BaseObjectCreationExpressionSyntax creationSyntax &&
                canProjectContainingTypeFromArguments &&
                containingTypeArguments.Any(
                    (argument ITypeSymbol) -> CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                        argument,
                        this.context.Compilation
                    )
                ) == true {
                var directCreationParent Microsoft.CodeAnalysis.SyntaxNode? = creationSyntax
                while directCreationParent!!.Parent is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ParenthesizedExpressionSyntax {
                    directCreationParent = directCreationParent!!.Parent
                }
                if directCreationParent!!.Parent is MemberAccessExpressionSyntax{
                    Parent: InvocationExpressionSyntax receiverCall
                } receiverAccess &&
                    receiverAccess.Expression == directCreationParent &&
                    this.context.SemanticModel.GetOperation(receiverCall) is IInvocationOperation receiverInvocation {
                    if this.state.ManagedReferenceArrayProjectedCallsInProgress.Contains(receiverCall) {
                        this.RecordManagedReferenceArrayProjectionParent(creationSyntax, receiverCall)
                    }
                    RecordContainingTypeArguments(receiverInvocation.TargetMethod, receiverInvocation.Arguments)
                } else if (
                    (
                        directCreationParent!!.Parent is MemberAccessExpressionSyntax memberReceiver &&
                            memberReceiver.Expression == directCreationParent
                    ) ||
                        (
                            directCreationParent!!.Parent is ElementAccessExpressionSyntax elementReceiver &&
                                elementReceiver.Expression == directCreationParent
                        )
                ) &&
                    directCreationParent!!
                        .Parent!!
                        .Parent is Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .AssignmentExpressionSyntax receiverAssignment &&
                    receiverAssignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) &&
                    receiverAssignment.Left == directCreationParent!!.Parent {
                    var member ISymbol? = this.context.GetSymbolInfo(receiverAssignment.Left).Symbol
                    if member == nil {
                        let operation IOperation? = this.context.SemanticModel.GetOperation(receiverAssignment.Left)
                        if operation is IFieldReferenceOperation field {
                            member = field.Field
                        } else if operation is IPropertyReferenceOperation property {
                            member = property.Property
                        }
                    }
                    RecordContainingTypeMember(member, receiverAssignment.Right)
                }
                if this.TryGetInferredLocalInitializedBy(creationSyntax, out var local) &&
                    this.state.CurrentBodyScope is {} body {
                    for consumer in this.GetProjectionConsumers(body, local) {
                        if consumer.SpanStart <= creationSyntax.SpanStart {
                            continue
                        }
                        if consumer is InvocationExpressionSyntax laterCall &&
                            this.context.SemanticModel.GetOperation(laterCall) is IInvocationOperation laterInvocation {
                            RecordContainingTypeArguments(laterInvocation.TargetMethod, laterInvocation.Arguments)
                            continue
                        }
                        if consumer is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                            assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) {
                            var member ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
                            if member == nil {
                                let operation IOperation? = this.context.SemanticModel.GetOperation(assignment.Left)
                                if operation is IFieldReferenceOperation field {
                                    member = field.Field
                                } else if operation is IPropertyReferenceOperation property {
                                    member = property.Property
                                }
                            }
                            RecordContainingTypeMember(member, assignment.Right)
                        }
                    }
                }
            }
            if call is BaseObjectCreationExpressionSyntax creationWithInitializer &&
                canProjectContainingTypeFromArguments &&
                creationWithInitializer.Initializer is {} initializer {
                RecordInitializerConsumers(initializer, method.ContainingType.OriginalDefinition)
            }
            if call is InvocationExpressionSyntax invocationCall &&
                method.MethodKind == MethodKind.ReducedExtension &&
                invocationCall.Expression is MemberAccessExpressionSyntax reducedMember &&
                method.ReducedFrom?.OriginalDefinition is {} reducedDefinition &&
                TranslationContext.GetRawCSharpSymbolType(
                    reducedDefinition.Parameters.FirstOrDefault(),
                    RawRoslynTypeReason.OverloadResolution
                ) is {} receiverParameterType {
                RecordWidenedTypeParameters(
                    method.TypeArguments,
                    reducedDefinition.TypeParameters,
                    projectedMethodArguments,
                    observedMethodArguments,
                    observedMethodArgumentsRequireExactMatch,
                    receiverParameterType,
                    this.effectiveTypes.GetArgumentType(reducedMember.Expression).StructuralEffectiveRoslynType,
                    apply: true,
                    this.ArrayExpressionHasNullableElement(reducedMember.Expression),
                    requiresExactMatch: false
                )
            }
            if conflictingParameter != nil && !conflictInvolvesManagedReference {
                return Complete(false)
            }
            if conflictingParameter != nil {
                this.ReportManagedReferenceProjectionUnsupported(
                    call,
                    "managed-reference array widening found conflicting argument types for type parameter '${conflictingParameter.Name}'; no exact G# translation exists."
                )
                return Complete(false)
            }
            if blockedParameter != nil {
                let message = "managed-reference array widening requires nullable type parameter '${blockedParameter.Name}', " +
                    "but its translated constraints do not admit nullable type arguments; no exact G# translation exists."
                this.ReportManagedReferenceProjectionUnsupported(call, message)
                return Complete(false)
            }
            var projectedContainingType INamedTypeSymbol? = projectedReceiver
            if projectedContainingArguments.HasAnyValue {
                let replacements = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                for var i = 0; i < projectedContainingArguments.Length; i++ {
                    if projectedContainingArguments.HasValue(i) {
                        replacements.Add(containingTypeParameters[i], projectedContainingArguments.GetValue(i))
                    }
                }
                projectedContainingType = ProjectNamedType(
                    projectedContainingType ?? method.ContainingType,
                    replacements
                )
            }
            var projectedMethod IMethodSymbol? = method
            if projectedContainingType != nil {
                projectedMethod = this.GetProjectedMember(projectedContainingType, method) as IMethodSymbol
                if projectedMethod == nil {
                    if this.context.IsSuppressingDiagnostics {
                        this.effectiveTypes.RemoveProjectedMethodByCall(call)
                    }
                    this.ReportManagedReferenceProjectionUnsupported(
                        call,
                        "could not project member '${method.Name}' through translated containing type '$projectedContainingType'."
                    )
                    return Complete(false)
                }
            }
            if method.IsGenericMethod && (projectedContainingType != nil || projectedMethodArguments.HasAnyValue) {
                let typeArguments = method.TypeArguments.ToArray()
                for var i = 0; i < typeArguments.Length; i++ {
                    if projectedMethodArguments.HasValue(i) {
                        typeArguments[i] = projectedMethodArguments.GetValue(i)
                    }
                }
                projectedMethod = projectedMethod!!.ConstructedFrom.Construct(typeArguments)
            }
            if !this.ProjectedCallableResultsMatch(call, projectedMethod, out var incompatibleCallableParameter) {
                if this.context.IsSuppressingDiagnostics {
                    this.effectiveTypes.RemoveProjectedMethodByCall(call)
                }
                let message = "managed-reference array widening changes callback return storage for parameter " +
                    "'${incompatibleCallableParameter!!.Name}', but its delegate return type is fixed; no exact G# translation exists."
                this.ReportManagedReferenceProjectionUnsupported(call, message)
                return Complete(false)
            }
            if !this.ProjectedByRefArgumentsMatch(call, projectedMethod, out var incompatibleByRefParameter) {
                if this.context.IsSuppressingDiagnostics {
                    this.effectiveTypes.RemoveProjectedMethodByCall(call)
                }
                let message = "managed-reference array widening changes by-reference storage for parameter " +
                    "'${incompatibleByRefParameter!!.Name}', but the caller cannot adopt " +
                    "the projected nullable type; no exact G# translation exists."
                this.ReportManagedReferenceProjectionUnsupported(call, message)
                return Complete(false)
            }
            let originalResultType ITypeSymbol? = if call is BaseObjectCreationExpressionSyntax {
                (method.ContainingType as ITypeSymbol)
            } else {
                TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.OverloadResolution)
            }
            let projectedResultType ITypeSymbol? = if call is BaseObjectCreationExpressionSyntax {
                (projectedMethod!!.ContainingType as ITypeSymbol)
            } else {
                TranslationContext.GetRawCSharpReturnType(projectedMethod!!, RawRoslynTypeReason.OverloadResolution)
            }
            if projectedContainingType != nil || projectedMethodArguments.HasAnyValue {
                this.effectiveTypes.SetProjectedMethodByCall(call, projectedMethod)
            }
            if !SymbolEqualityComparer.IncludeNullability.Equals(originalResultType, projectedResultType) &&
                !this.ProjectedResultMatchesDestination(call, projectedResultType, out var destinationType) {
                if this.context.IsSuppressingDiagnostics {
                    this.effectiveTypes.RemoveProjectedMethodByCall(call)
                } else {
                    this.effectiveTypes.SetProjectedMethodByCall(call, nil)
                }
                let message = "managed-reference array widening cannot change fixed destination storage " +
                    "'$destinationType'; no exact G# translation exists."
                this.ReportManagedReferenceProjectionUnsupported(call, message)
                return Complete(false)
            }
            if fixedStorageNeedsNullableArgument {
                if this.context.IsSuppressingDiagnostics {
                    this.effectiveTypes.RemoveProjectedMethodByCall(call)
                } else {
                    this.effectiveTypes.SetProjectedMethodByCall(call, nil)
                }
                let storageKind = if call is BaseObjectCreationExpressionSyntax { "destination" } else { "receiver" }
                let message = "managed-reference array widening cannot change fixed $storageKind storage " +
                    "'${method.ContainingType}'; a nil argument has no exact G# translation."
                this.ReportManagedReferenceProjectionUnsupported(call, message)
                return Complete(false)
            }
            if projectedContainingType != nil || projectedMethodArguments.HasAnyValue {
                projected = projectedMethod
            }
            this.effectiveTypes.SetProjectedMethodByCall(call, projected)
            return Complete(projected != nil)
        }

        private func ProjectedCallableResultsMatch(
            call Microsoft.CodeAnalysis.SyntaxNode,
            projectedMethod IMethodSymbol?,
            out incompatibleParameter IParameterSymbol?
        ) bool {
            incompatibleParameter = nil
            let arguments = switch call {
                case invocation is InvocationExpressionSyntax: invocation.ArgumentList.Arguments
                case creation is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ObjectCreationExpressionSyntax: creation
                    .ArgumentList
                    ?.Arguments ??
                    default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
                case creation is ImplicitObjectCreationExpressionSyntax: creation.ArgumentList.Arguments
                case ctorInit is ConstructorInitializerSyntax: ctorInit.ArgumentList.Arguments
                case primaryBase is PrimaryConstructorBaseTypeSyntax: primaryBase.ArgumentList.Arguments
                default: default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
            }
            for argument in arguments {
                if StripParentheses(argument.Expression) is not AnonymousFunctionExpressionSyntax lambda {
                    continue
                }
                let parameter IParameterSymbol? = this.GetArgumentParameter(argument, projectedMethod)
                if parameter == nil {
                    continue
                }
                var targetType ITypeSymbol? = TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.OverloadResolution
                )
                if this.TryGetExpandedParamsElementTarget(argument, parameter, out var paramsElementType, out _) {
                    targetType = paramsElementType
                }
                let invoke IMethodSymbol? = GetDelegateInvokeMethod(targetType)
                if invoke == nil {
                    continue
                }
                let targetResult ITypeSymbol? = GetLambdaResultTargetType(lambda, invoke)
                if targetResult == nil {
                    continue
                }
                for result in GetLambdaResultExpressions(lambda) {
                    if !this.LambdaResultFitsProjectedDestination(result, targetResult, lambda, invoke) {
                        incompatibleParameter = parameter
                        return false
                    }
                }
            }
            return true
        }

        private func ProjectedByRefArgumentsMatch(
            call Microsoft.CodeAnalysis.SyntaxNode,
            projectedMethod IMethodSymbol?,
            out incompatibleParameter IParameterSymbol?
        ) bool {
            incompatibleParameter = nil
            let boundMethod IMethodSymbol? = (
                this.context.SemanticModel.GetOperation(call) as IInvocationOperation
            )?.TargetMethod ??
                this.context.GetSymbolInfo(call).Symbol as IMethodSymbol
            let originalExtension IMethodSymbol? = boundMethod?.ReducedFrom ?? boundMethod
            let receiverParameter IParameterSymbol? = originalExtension?.Parameters.FirstOrDefault()
            if call is InvocationExpressionSyntax{Expression: MemberAccessExpressionSyntax reducedMember} &&
                originalExtension?.IsExtensionMethod == true &&
                !(this.context.GetSymbolInfo(reducedMember.Expression).Symbol is INamedTypeSymbol) &&
                receiverParameter != nil &&
                receiverParameter.RefKind != RefKind.None &&
                CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                    if projectedMethod!!.MethodKind == MethodKind.ReducedExtension {
                        projectedMethod!!.ReceiverType ??
                            TranslationContext.GetRawCSharpParameterType(
                                receiverParameter,
                                RawRoslynTypeReason.OverloadResolution
                            )
                    } else {
                        TranslationContext.GetRawCSharpParameterType(
                            projectedMethod!!.Parameters[0],
                            RawRoslynTypeReason.OverloadResolution
                        )
                    },
                    this.context.Compilation
                ) &&
                this.SourceByRefParameterRequiresValidation(receiverParameter) {
                let projectedReceiverType = if projectedMethod!!.MethodKind == MethodKind.ReducedExtension {
                    projectedMethod!!.ReceiverType ??
                        TranslationContext.GetRawCSharpParameterType(
                            receiverParameter,
                            RawRoslynTypeReason.OverloadResolution
                        )
                } else {
                    TranslationContext.GetRawCSharpParameterType(
                        projectedMethod!!.Parameters[0],
                        RawRoslynTypeReason.OverloadResolution
                    )
                }
                if !this.ProjectedByRefStorageMatches(reducedMember.Expression, projectedReceiverType) {
                    incompatibleParameter = receiverParameter
                    return false
                }
            }
            let arguments = switch call {
                case invocation is InvocationExpressionSyntax: invocation.ArgumentList.Arguments
                case creation is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ObjectCreationExpressionSyntax: creation
                    .ArgumentList
                    ?.Arguments ??
                    default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
                case creation is ImplicitObjectCreationExpressionSyntax: creation.ArgumentList.Arguments
                case ctorInit is ConstructorInitializerSyntax: ctorInit.ArgumentList.Arguments
                case primaryBase is PrimaryConstructorBaseTypeSyntax: primaryBase.ArgumentList.Arguments
                default: default(Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax])
            }
            for argument in arguments {
                let originalParameter IParameterSymbol? = this.GetArgumentParameter(argument, projectedMethod)
                if originalParameter == nil ||
                    originalParameter.RefKind == RefKind.None ||
                    originalParameter.Ordinal >= projectedMethod!!.Parameters.Length {
                    continue
                }
                let projectedParameter = projectedMethod!!.Parameters[originalParameter.Ordinal]
                if !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                    TranslationContext.GetRawCSharpParameterType(
                        projectedParameter,
                        RawRoslynTypeReason.OverloadResolution
                    ),
                    this.context.Compilation
                ) ||
                    !this.SourceByRefParameterRequiresValidation(originalParameter) {
                    continue
                }
                if this.ProjectedByRefStorageMatches(
                    argument.Expression,
                    TranslationContext.GetRawCSharpParameterType(
                        projectedParameter,
                        RawRoslynTypeReason.OverloadResolution
                    )
                ) {
                    continue
                }
                incompatibleParameter = projectedParameter
                return false
            }
            return true
        }

        private func SourceByRefParameterRequiresValidation(parameter IParameterSymbol?) bool {
            return CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                TranslationContext.GetRawCSharpParameterType(parameter!!, RawRoslynTypeReason.OverloadResolution),
                this.context.Compilation
            ) &&
                (
                    parameter!!.ContainingSymbol is not IMethodSymbol containingMethod ||
                        !containingMethod.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                        (this.context.RepositoryCompilations ?? this.context.SiblingCompilations)?.Any(
                            (compilation CSharpCompilation) -> compilation.AssemblyName == containingMethod
                                .ContainingAssembly
                                ?.Name
                        ) == true
                )
        }

        private func ProjectedByRefStorageMatches(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            projectedParameterType ITypeSymbol
        ) bool {
            var expression = expression
            expression = Unparenthesize(expression)
            if expression is DeclarationExpressionSyntax declaration && declaration.Type.IsVar {
                if declaration.Designation is not SingleVariableDesignationSyntax single ||
                    this.context.GetDeclaredSymbol(single) is not ILocalSymbol outLocal {
                    return true
                }
                if SymbolEqualityComparer.IncludeNullability.Equals(
                    TranslationContext.GetRawCSharpLocalType(outLocal, RawRoslynTypeReason.OverloadResolution),
                    projectedParameterType
                ) &&
                    NullabilityImportAdapter.HasSameDeclaredNullability(
                        TranslationContext.GetRawCSharpLocalType(outLocal, RawRoslynTypeReason.OverloadResolution),
                        projectedParameterType
                    ) {
                    return true
                }
                let scope_ = this.state.CurrentBodyScope ??
                    single.Ancestors().OfType[MemberDeclarationSyntax]().FirstOrDefault() ??
                    single.SyntaxTree.GetRoot()
                let hadPrevious = this.effectiveTypes.TryGetProjectedLocalType(outLocal, out var previousType)
                this.effectiveTypes.SetProjectedLocalType(outLocal, projectedParameterType)
                var allMatch = true
                for use in scope_.DescendantNodes().OfType[IdentifierNameSyntax]() {
                    if !this.BindsTo(use, outLocal) {
                        continue
                    }
                    if use.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax writeAssignment &&
                        writeAssignment.Left == use {
                        if !writeAssignment.IsKind(
                            Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression
                        ) ||
                            !this.ValueFitsProjectedBaseTarget(writeAssignment.Right, projectedParameterType) {
                            allMatch = false
                            break
                        }
                        continue
                    }
                    if !this.ProjectedValueFitsConsumerDestination(
                        use,
                        TranslationContext.GetRawCSharpLocalType(outLocal, RawRoslynTypeReason.OverloadResolution),
                        projectedParameterType
                    ) {
                        allMatch = false
                        break
                    }
                }
                if !allMatch {
                    if hadPrevious {
                        this.effectiveTypes.SetProjectedLocalType(outLocal, previousType)
                    } else {
                        this.effectiveTypes.RemoveProjectedLocalType(outLocal)
                    }
                    return false
                }
                return true
            }
            if this.context.GetSymbolInfo(expression).Symbol is ILocalSymbol local &&
                IsImplicitlyTypedLocal(local) &&
                local
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} initializer}} {
                expression = initializer
            }
            let storageType ITypeSymbol? = this.effectiveTypes.GetArgumentType(expression).StructuralEffectiveRoslynType
            return SymbolEqualityComparer.IncludeNullability.Equals(storageType, projectedParameterType) &&
                NullabilityImportAdapter.HasSameDeclaredNullability(storageType, projectedParameterType)
        }

        private func ObjectCreationCanProjectContainingType(creation BaseObjectCreationExpressionSyntax) bool {
            if this.IsArgumentOfProjectedCallInProgress(creation) ||
                this.IsValueAssignedToProjectableReceiver(creation) {
                return true
            }
            return !HasFixedElementContext(creation)
        }

        private func MemberDependsOnProjectableTypeParameter(ownerType INamedTypeSymbol, targetMember ISymbol?) bool {
            if targetMember == nil ||
                this.GetProjectedMember(ownerType.OriginalDefinition, targetMember) is not{} openMember {
                return false
            }
            let openMemberType ITypeSymbol? = switch openMember {
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.OverloadResolution
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.OverloadResolution
                )
                default: default(ITypeSymbol?)
            }
            if openMemberType == nil {
                return false
            }
            for type in NamedTypeAndContainingTypes(ownerType) {
                for var i = 0; i < type.OriginalDefinition.TypeParameters.Length && i < type.TypeArguments.Length; i++ {
                    if CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                        type.TypeArguments[i],
                        this.context.Compilation
                    ) &&
                        TypeContainsTypeParameter(openMemberType, type.OriginalDefinition.TypeParameters[i]) {
                        return true
                    }
                }
            }
            return false
        }

        private func IsValueAssignedToProjectableReceiver(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            projectedType ITypeSymbol? = nil
        ) bool {
            var current Microsoft.CodeAnalysis.SyntaxNode? = value
            while current!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                current = current!!.Parent
            }
            if current!!.Parent is not Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment ||
                assignment.Right != current {
                return false
            }
            let receiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax? = switch assignment.Left {
                case member is MemberAccessExpressionSyntax: member.Expression
                case element is ElementAccessExpressionSyntax: element.Expression
                default: default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
            }
            var targetMember ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
            if targetMember == nil {
                let operation IOperation? = this.context.SemanticModel.GetOperation(assignment.Left)
                if operation is IFieldReferenceOperation field {
                    targetMember = field.Field
                } else if operation is IPropertyReferenceOperation property {
                    targetMember = property.Property
                }
            }
            if targetMember?.ContainingType == nil {
                return false
            }
            let receiverNamed INamedTypeSymbol? = if receiver != nil {
                this.GetReceiverOwnerType(receiver)
            } else if assignment.Left is IdentifierNameSyntax && !targetMember.IsStatic {
                this.context.SemanticModel.GetEnclosingSymbol(assignment.SpanStart)?.ContainingType
            } else {
                default(INamedTypeSymbol?)
            }
            if receiverNamed != nil &&
                ReceiverTypeHierarchy(receiverNamed).Any(
                    (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                        candidate.OriginalDefinition,
                        targetMember!!.ContainingType.OriginalDefinition
                    )
                ) {
                for var current INamedTypeSymbol? = receiverNamed; current != nil; current = current!!.BaseType {
                    if !current.OriginalDefinition.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                        current.OriginalDefinition.BaseType is {} currentBase &&
                        this.MemberDependsOnProjectableTypeParameter(currentBase, targetMember) {
                        if projectedType == nil ||
                            this.effectiveTypes.ContainsProjectedBaseTypeInProgress(current.OriginalDefinition) {
                            return true
                        }
                        if this.GetProjectedBaseType(current) is {} projectedBase &&
                            this.GetProjectedMember(projectedBase, targetMember) is {} projectedBaseMember {
                            let projectedMemberType ITypeSymbol? = switch projectedBaseMember {
                                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                                    field,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                                    property,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                                default: default(ITypeSymbol?)
                            }
                            let closedMember = this.GetProjectedMember(current.BaseType, targetMember)
                            let closedMemberType ITypeSymbol? = switch closedMember {
                                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                                    field,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                                    property,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                                default: default(ITypeSymbol?)
                            }
                            if projectedMemberType != nil &&
                                !SymbolEqualityComparer.IncludeNullability.Equals(
                                    closedMemberType,
                                    projectedMemberType
                                ) {
                                return projectedType == nil ||
                                    this.ProjectionTypeFitsResultDestination(projectedType, projectedMemberType)
                            }
                        }
                    }
                }
            }
            if receiver == nil ||
                this.context.GetSymbolInfo(receiver).Symbol is not ILocalSymbol local ||
                !(
                    local
                        .DeclaringSyntaxReferences
                        .FirstOrDefault()
                        ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} rawInitializer}}
                ) {
                return false
            }
            let initializer Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax? = Unparenthesize(rawInitializer)
            let projectionInProgress = this.state.ManagedReferenceArrayProjectedCallsInProgress.Contains(initializer!!)
            if (
                !projectionInProgress &&
                    (
                        initializer is not BaseObjectCreationExpressionSyntax creation ||
                            !this.ObjectCreationCanProjectContainingType(creation)
                    )
            ) ||
                this.context.GetSymbolInfo(initializer).Symbol is not IMethodSymbol initializerMethod {
                return false
            }
            if initializerMethod.ContainingType == nil ||
                !this.MemberDependsOnProjectableTypeParameter(initializerMethod.ContainingType, targetMember) {
                return false
            }
            if projectionInProgress {
                this.RecordManagedReferenceArrayProjectionParent(value, initializer)
                return true
            }
            if this.GetProjectedReceiverType(receiver) is {} projectedLocalReceiver &&
                this.GetProjectedMember(projectedLocalReceiver, targetMember) is {} projectedLocalMember {
                let projectedLocalMemberType ITypeSymbol? = switch projectedLocalMember {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                return projectedLocalMemberType != nil &&
                    (
                        projectedType == nil ||
                            this.ProjectionTypeFitsResultDestination(projectedType, projectedLocalMemberType)
                    )
            }
            return false
        }

        private func TryGetInferredLocalInitializedBy(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            out local ILocalSymbol?
        ) bool {
            var current Microsoft.CodeAnalysis.SyntaxNode? = value
            while current!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                current = current!!.Parent
            }
            local = if current!!.Parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} {
                this.context.GetDeclaredSymbol(declarator) as ILocalSymbol
            } else {
                default(ILocalSymbol?)
            }
            return local != nil && IsImplicitlyTypedLocal(local)
        }

        private func ProjectedResultMatchesDestination(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            projectedType ITypeSymbol?,
            out destinationType ITypeSymbol?
        ) bool {
            destinationType = nil
            if this.IsValueAssignedToProjectableReceiver(value, projectedType) {
                return true
            }
            if this.TryGetFixedExpressionLambdaReturnType(value, out destinationType) {
                destinationType = this.GetEmittedArrayDestinationType(value, sink: nil, destinationType, projectedType)
                return this.ProjectionTypeFitsResultDestination(projectedType, destinationType)
            }
            if IsConditionalOrSwitchArm(value) {
                return true
            }
            var directParent Microsoft.CodeAnalysis.SyntaxNode? = value
            while directParent!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                directParent = directParent!!.Parent
            }
            if directParent!!.Parent is ArgumentSyntax{Parent: BaseArgumentListSyntax} argument {
                if this.IsArgumentOfProjectedCallInProgress(value) {
                    return true
                }
                let parameter IParameterSymbol? = this.GetArgumentParameter(argument)
                destinationType = TranslationContext.GetRawCSharpSymbolType(
                    parameter,
                    RawRoslynTypeReason.OverloadResolution
                )
                destinationType = this.GetEmittedArrayDestinationType(value, parameter, destinationType, projectedType)
                return this.ProjectionTypeFitsResultDestination(projectedType, destinationType)
            }
            let sink ISymbol? = this.ResolveValueSink(value)
            destinationType = this.GetFixedElementDestinationType(value, sink)
            if destinationType != nil {
                return this.ProjectionTypeFitsResultDestination(projectedType, destinationType)
            }
            if sink is ILocalSymbol local && IsImplicitlyTypedLocal(local) && !HasFixedElementContext(value) {
                if !this.ValueDirectlyDefinesLocalStorage(value, local) {
                    return true
                }
                if IsConditionalOrSwitchArm(value) {
                    return true
                }
                return this.InferredLocalAssignmentsMatch(local, value, projectedType)
            }
            if sink == nil {
                return true
            }
            destinationType = this.context.GetRawCSharpConvertedType(value, RawRoslynTypeReason.OverloadResolution) ??
                switch sink {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case destinationLocal is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                        destinationLocal,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                        parameter,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                        method,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
            destinationType = this.GetEmittedArrayDestinationType(value, sink, destinationType, projectedType)
            return this.ProjectionTypeFitsResultDestination(projectedType, destinationType)
        }

        private func GetEmittedArrayDestinationType(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            sink ISymbol?,
            destinationType ITypeSymbol?,
            projectedType ITypeSymbol?
        ) ITypeSymbol? {
            if sink is ILocalSymbol initializerLocal && this.IsLocalDeclarationInitializer(value, initializerLocal) {
                return this.GetProjectedArrayLocalDestinationType(
                    value,
                    initializerLocal,
                    destinationType,
                    projectedType
                )
            }
            if destinationType != nil &&
                projectedType != nil &&
                SymbolEqualityComparer.Default.Equals(destinationType, projectedType) &&
                !SymbolEqualityComparer.IncludeNullability.Equals(destinationType, projectedType) {
                let canonicalLocation = value.GetLocation()
                let mappedDestination = GSharpPrinter.RenderTypeReference(
                    this.typeMapper.Map(destinationType, this.context, canonicalLocation)
                )
                let mappedProjected = GSharpPrinter.RenderTypeReference(
                    this.typeMapper.Map(projectedType, this.context, canonicalLocation)
                )
                if string.Equals(mappedDestination, mappedProjected, StringComparison.Ordinal) {
                    let canonicalEffectiveType = NullabilityImportAdapter.WithAnnotationFrom(
                        projectedType,
                        destinationType
                    )
                    if sink is ILocalSymbol canonicalLocal {
                        this.effectiveTypes.SetProjectedLocalType(canonicalLocal, canonicalEffectiveType)
                    }
                    return canonicalEffectiveType
                }
            }
            if destinationType is not IArrayTypeSymbol destinationArray ||
                projectedType is not IArrayTypeSymbol projectedArray ||
                destinationArray.Rank != projectedArray.Rank ||
                !SymbolEqualityComparer.Default.Equals(destinationArray, projectedArray) {
                return destinationType
            }
            let location = value.GetLocation()
            let mappedDestinationElement GTypeReference? = (
                this.typeMapper.Map(destinationArray, this.context, location) as ArrayTypeReference
            )?.ElementType
            let mappedProjectedElement GTypeReference? = (
                this.typeMapper.Map(projectedArray, this.context, location) as ArrayTypeReference
            )?.ElementType
            // Roslyn cannot express intrinsic managed-reference array widening,
            // so compare fresh canonical element types at this use site.
            if mappedDestinationElement == nil ||
                mappedProjectedElement == nil ||
                !string.Equals(
                    GSharpPrinter.RenderTypeReference(mappedDestinationElement),
                    GSharpPrinter.RenderTypeReference(mappedProjectedElement),
                    StringComparison.Ordinal
                ) {
                return destinationType
            }
            let effectiveType = NullabilityImportAdapter.WithAnnotationFrom(projectedArray, destinationArray)
            if sink is ILocalSymbol local {
                this.effectiveTypes.SetProjectedLocalType(local, effectiveType)
            }
            return effectiveType
        }

        private func IsLocalDeclarationInitializer(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            local ILocalSymbol
        ) bool {
            var initializer Microsoft.CodeAnalysis.SyntaxNode? = value
            while initializer!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                initializer = initializer!!.Parent
            }
            return initializer!!.Parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator} &&
                SymbolEqualityComparer.Default.Equals(this.context.GetDeclaredSymbol(declarator), local)
        }

        private func GetProjectedArrayLocalDestinationType(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            local ILocalSymbol,
            destinationType ITypeSymbol?,
            projectedType ITypeSymbol?
        ) ITypeSymbol? {
            var initializer Microsoft.CodeAnalysis.SyntaxNode? = value
            while initializer!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                initializer = initializer!!.Parent
            }
            if destinationType is not IArrayTypeSymbol destinationArray ||
                projectedType is not IArrayTypeSymbol projectedArray ||
                destinationArray.Rank != projectedArray.Rank ||
                IsImplicitlyTypedLocal(local) ||
                !(initializer!!.Parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator}) ||
                !SymbolEqualityComparer.Default.Equals(this.context.GetDeclaredSymbol(declarator), local) ||
                this.context.GetRawCSharpExpressionType(
                    value,
                    RawRoslynTypeReason.OverloadResolution
                ) is not IArrayTypeSymbol naturalArray ||
                !SymbolEqualityComparer.Default.Equals(destinationArray, naturalArray) {
                return destinationType
            }
            // The declaration omits an equal explicit type and lets G# infer
            // the projected initializer shape; validate its later consumers.
            let effectiveType = NullabilityImportAdapter.WithAnnotationFrom(projectedArray, destinationArray)
            return if this.InferredLocalAssignmentsMatch(local, value, effectiveType) {
                effectiveType
            } else {
                destinationType
            }
        }

        /// Issue #4525: the single gate for every "no exact G# translation
        /// exists" rejection caused by a managed-reference projection. A
        /// projection is only rejectable when it really involves a recognized
        /// managed-reference consumer, actually changed the value's type, and
        /// the fixed destination cannot adopt it. Ordinary nullable-element
        /// arrays fall back to the null-forgiveness path instead.
        /// @param value The value the projection was computed for.
        /// @param projected The projected type.
        /// @param destination The fixed destination type, or null when there is none to adopt the projection.
        /// @returns Whether reporting an Unsupported diagnostic is warranted.
        private func IsRejectableManagedReferenceProjection(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            projected ITypeSymbol?,
            destination ITypeSymbol?
        ) bool {
            if projected == nil ||
                !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                    projected,
                    this.context.Compilation
                ) {
                return false
            }
            let natural ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                value,
                RawRoslynTypeReason.OverloadResolution
            ) ??
                this.context.GetRawCSharpConvertedType(value, RawRoslynTypeReason.OverloadResolution)
            if natural != nil && SymbolEqualityComparer.IncludeNullability.Equals(natural, projected) {
                return false
            }
            return destination == nil || !this.ProjectionTypeFitsResultDestination(projected, destination)
        }

        private func ProjectionTypeFitsResultDestination(
            projectedType ITypeSymbol?,
            destinationType ITypeSymbol?
        ) bool -> ProjectionTypeFitsDestination(projectedType, destinationType) ||
            this.ProjectionTypeFitsCompositeDestination(projectedType, destinationType)

        private func TryGetFixedExpressionLambdaReturnType(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            out returnType ITypeSymbol?
        ) bool {
            returnType = nil
            var current Microsoft.CodeAnalysis.SyntaxNode? = value
            while (
                current!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                    CastExpressionSyntax
            ) {
                current = current!!.Parent
            }
            if current!!.Parent is not AnonymousFunctionExpressionSyntax lambda || lambda.Body != current {
                return false
            }
            let sink ISymbol? = this.ResolveValueSink(lambda)
            if sink is ILocalSymbol local &&
                IsImplicitlyTypedLocal(local) &&
                this.ValueDirectlyDefinesLocalStorage(lambda, local) {
                return false
            }
            if sink is IParameterSymbol parameter &&
                parameter.ContainingSymbol is IMethodSymbol containingMethod &&
                containingMethod.IsGenericMethod &&
                lambda.Parent is ArgumentSyntax argument &&
                argument.Parent?.Parent is InvocationExpressionSyntax invocation &&
                !(invocation.Expression is GenericNameSyntax) &&
                invocation.Expression is not(MemberAccessExpressionSyntax and {Name: GenericNameSyntax}) &&
                containingMethod.TypeParameters.Any(
                    (typeParameter ITypeParameterSymbol) -> TypeContainsTypeParameter(
                        TranslationContext.GetRawCSharpParameterType(
                            parameter.OriginalDefinition,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        typeParameter
                    )
                ) {
                return false
            }
            returnType = TranslationContext.GetRawCSharpSymbolType(
                GetDelegateInvokeMethod(
                    this.context.GetRawCSharpConvertedType(lambda, RawRoslynTypeReason.OverloadResolution)
                ),
                RawRoslynTypeReason.OverloadResolution
            )
            return returnType != nil
        }

        private func DiscardDependentManagedReferenceArrayProjections(
            failedCall Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) {
            let pending = Queue[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            pending.Enqueue(failedCall)
            var discardedAny = false
            while pending.Count > 0 {
                let parent = pending.Dequeue()
                if !this.state.ManagedReferenceArrayProjectionChildrenByCall.Remove(parent, out var children) {
                    continue
                }
                for child in children {
                    if !this
                        .state
                        .ManagedReferenceArrayProjectionParentByCall
                        .TryGetValue(child, out var recordedParent) ||
                        !object.ReferenceEquals(recordedParent, parent) {
                        continue
                    }
                    if this.context.IsSuppressingDiagnostics {
                        this.effectiveTypes.RemoveProjectedMethodByCall(child)
                    } else {
                        this.effectiveTypes.SetProjectedMethodByCall(child, nil)
                    }
                    this.state.ManagedReferenceArrayProjectionParentByCall.Remove(child)
                    pending.Enqueue(child)
                    discardedAny = true
                }
            }
            this.RemoveManagedReferenceArrayProjectionParent(failedCall)
            if discardedAny {
                this.effectiveTypes.ClearBodyCaches()
            }
        }

        private func RecordManagedReferenceArrayProjectionParent(
            child Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            parent Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
        ) {
            if this.state.ManagedReferenceArrayProjectionParentByCall.TryGetValue(child, out var oldParent) &&
                !object.ReferenceEquals(oldParent, parent) {
                this.RemoveManagedReferenceArrayProjectionParent(child)
            }
            this.state.ManagedReferenceArrayProjectionParentByCall[child] = parent!!
            if !this.state.ManagedReferenceArrayProjectionChildrenByCall.TryGetValue(parent!!, out var children) {
                children = HashSet[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax](
                    ReferenceEqualityComparer.Instance
                )
                this.state.ManagedReferenceArrayProjectionChildrenByCall.Add(parent!!, children)
            }
            children.Add(child)
        }

        private func RemoveManagedReferenceArrayProjectionParent(
            child Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) {
            if !this.state.ManagedReferenceArrayProjectionParentByCall.Remove(child, out var parent) ||
                !this.state.ManagedReferenceArrayProjectionChildrenByCall.TryGetValue(parent, out var children) {
                return
            }
            children.Remove(child)
            if children.Count == 0 {
                this.state.ManagedReferenceArrayProjectionChildrenByCall.Remove(parent)
            }
        }

        private func IsArgumentOfProjectedCallInProgress(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) bool {
            var directParent Microsoft.CodeAnalysis.SyntaxNode? = value
            while directParent!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                directParent = directParent!!.Parent
            }
            if !(directParent!!.Parent is ArgumentSyntax{Parent: BaseArgumentListSyntax argumentList} argument) ||
                argumentList.Parent is not Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax outerCall ||
                !this.state.ManagedReferenceArrayProjectedCallsInProgress.Contains(outerCall) ||
                this.context.GetSymbolInfo(outerCall).Symbol is not IMethodSymbol outerMethod ||
                this.GetArgumentParameter(argument, outerMethod) is not IParameterSymbol parameter {
                return false
            }
            let parameterType = TranslationContext.GetRawCSharpParameterType(
                parameter.OriginalDefinition,
                RawRoslynTypeReason.OverloadResolution
            )
            for var index = 0;
                index < outerMethod.TypeParameters.Length && index < outerMethod.TypeArguments.Length;
                index++ {
                if TypeContainsTypeParameter(parameterType, outerMethod.TypeParameters[index]) &&
                    CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                        outerMethod.TypeArguments[index],
                        this.context.Compilation
                    ) {
                    this.RecordManagedReferenceArrayProjectionParent(value, outerCall)
                    return true
                }
            }
            let containingType INamedTypeSymbol? = outerMethod.ContainingType
            if containingType == nil {
                return false
            }
            for current in NamedTypeAndContainingTypes(containingType) {
                for var index = 0;
                    index < current.OriginalDefinition.TypeParameters.Length && index < current.TypeArguments.Length;
                    index++ {
                    if TypeContainsTypeParameter(parameterType, current.OriginalDefinition.TypeParameters[index]) &&
                        CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            current.TypeArguments[index],
                            this.context.Compilation
                        ) {
                        this.RecordManagedReferenceArrayProjectionParent(value, outerCall)
                        return true
                    }
                }
            }
            return false
        }

        private func GetProjectionConsumers(body Microsoft.CodeAnalysis.SyntaxNode, symbol ISymbol?) IReadOnlyList[
            Microsoft.CodeAnalysis.SyntaxNode
        ] {
            let index = this.GetProjectionConsumerIndex(body)
            return if index.TryGetValue(symbol!!, out var consumers) {
                cast[IReadOnlyList[Microsoft.CodeAnalysis.SyntaxNode]](consumers)
            } else {
                cast[IReadOnlyList[Microsoft.CodeAnalysis.SyntaxNode]](Array.Empty[Microsoft.CodeAnalysis.SyntaxNode]())
            }
        }

        private func GetProjectionConsumerIndex(body Microsoft.CodeAnalysis.SyntaxNode) Dictionary[
            ISymbol,
            List[Microsoft.CodeAnalysis.SyntaxNode]
        ] {
            if !this.state.ProjectionConsumersByBody.TryGetValue(body, out var index) {
                let AddConsumer = func(consumerSymbol ISymbol?, consumer Microsoft.CodeAnalysis.SyntaxNode) {
                    if consumerSymbol == nil {
                        return
                    }
                    if !index.TryGetValue(consumerSymbol, out var consumers) {
                        consumers = List[Microsoft.CodeAnalysis.SyntaxNode]()
                        index.Add(consumerSymbol, consumers)
                    }
                    consumers.Add(consumer)
                }
                index = Dictionary[ISymbol, List[Microsoft.CodeAnalysis.SyntaxNode]](SymbolEqualityComparer.Default)
                for candidate in body.DescendantNodes() {
                    this.localStorageScanWork++
                    if candidate is IdentifierNameSyntax identifier {
                        this.localStorageScanWork++
                        AddConsumer(this.context.GetSymbolInfo(identifier).Symbol, identifier)
                    }
                    let receiverExpression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax? = switch candidate {
                        case InvocationExpressionSyntax{
                            Expression: MemberAccessExpressionSyntax member
                        }: member.Expression
                        case Microsoft
                            .CodeAnalysis
                            .CSharp
                            .Syntax
                            .AssignmentExpressionSyntax{Left: MemberAccessExpressionSyntax member}: member.Expression
                        case Microsoft
                            .CodeAnalysis
                            .CSharp
                            .Syntax
                            .AssignmentExpressionSyntax{Left: ElementAccessExpressionSyntax element}: element.Expression
                        default: default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
                    }
                    if receiverExpression == nil {
                        continue
                    }
                    this.localStorageScanWork++
                    AddConsumer(this.context.GetSymbolInfo(Unparenthesize(receiverExpression)).Symbol, candidate)
                }
                this.state.ProjectionConsumersByBody.Add(body, index)
            }
            return index
        }

        private func GetFixedElementDestinationType(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            sink ISymbol?,
            sinkTypeOverride ITypeSymbol? = nil
        ) ITypeSymbol? {
            var sink = sink
            let tupleIndices = List[int32]()
            // An assignment consumes its operand before its result reaches any outer destination.
            let node Microsoft
                .CodeAnalysis
                .SyntaxNode? = OutermostTransparentNode(value, tupleIndices, stopAtAssignment: true)
            var sinkType ITypeSymbol? = sinkTypeOverride ?? ObliviousNullabilityAnalyzer.SymbolValueType(sink)
            sinkType ??= if node is TupleExpressionSyntax containingTuple {
                this.context.GetRawCSharpConvertedType(containingTuple, RawRoslynTypeReason.OverloadResolution)
            } else {
                default(ITypeSymbol?)
            }
            let path = List[int32]()
            if node!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                assignment.Right == node &&
                assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) &&
                ObliviousNullabilityAnalyzer.TryResolveTupleContainerSource(
                    assignment.Left,
                    this.context.SemanticModel,
                    out var containerTarget,
                    out var containerType,
                    out var containerPrefix,
                    unwrapSuppressions: true
                ) &&
                containerPrefix.Length > 0 {
                sink = containerTarget
                sinkType = containerType
                for component in containerPrefix.Split('.') {
                    if int32.TryParse(component, out var prefixIndex) {
                        path.Add(prefixIndex)
                    }
                }
            }
            if node!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.YieldStatementSyntax &&
                sinkType is INamedTypeSymbol{TypeArguments: {Length: 1}} envelope {
                sinkType = envelope.TypeArguments[0]
                path.Add(0)
            }
            for var i = tupleIndices.Count - 1; i >= 0; i-- {
                while sinkType is IArrayTypeSymbol arraySink {
                    sinkType = arraySink.ElementType
                    path.Add(0)
                }
                while sinkType is INamedTypeSymbol nullableNamed &&
                    nullableNamed.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                    nullableNamed.TypeArguments.Length == 1 {
                    sinkType = nullableNamed.TypeArguments[0]
                    path.Add(0)
                }
                if sinkType is not INamedTypeSymbol tupleType || !tupleType.IsTupleType {
                    return nil
                }
                let index = tupleIndices[i]
                if index < 0 || index >= tupleType.TupleElements.Length {
                    return nil
                }
                let tupleElement = tupleType.TupleElements[index]
                sinkType = TranslationContext.GetRawCSharpFieldType(
                    tupleElement,
                    RawRoslynTypeReason.OverloadResolution
                )
                path.Add(index)
            }
            if tupleIndices.Count != 0 {
                var target = sink
                var targetPath IReadOnlyList[int32] = path
                if sink is IParameterSymbol parameter &&
                    node!!.Parent is ArgumentSyntax{Parent: ArgumentListSyntax{Parent: {} call}} {
                    let receiverTarget ISymbol? = switch call {
                        case InvocationExpressionSyntax{Expression: MemberAccessExpressionSyntax member}: this
                            .context
                            .GetSymbolInfo(member.Expression)
                            .Symbol
                        case creation is BaseObjectCreationExpressionSyntax: ObliviousNullabilityAnalyzer.ResolveCreationTupleSink(
                            creation,
                            this.context.SemanticModel
                        )
                        default: default(ISymbol?)
                    }
                    let receiverType = switch call {
                        case creation is BaseObjectCreationExpressionSyntax: this.context.GetRawCSharpExpressionType(
                            creation,
                            RawRoslynTypeReason.OverloadResolution
                        ) as INamedTypeSymbol
                        default: ObliviousNullabilityAnalyzer.SymbolValueType(receiverTarget) as INamedTypeSymbol
                    }
                    if receiverType != nil &&
                        ObliviousNullabilityAnalyzer.TryGetGenericReceiverTuplePath(
                            receiverType,
                            parameter,
                            out _,
                            out var receiverPath
                        ) {
                        let combinedPath = receiverPath!!.Concat(path).ToList()
                        if call is BaseObjectCreationExpressionSyntax creation {
                            return if ObliviousNullabilityAnalyzer.IsCreationTupleElementTainted(
                                this.context.Compilation,
                                receiverTarget,
                                receiverType,
                                combinedPath,
                                this.context.SiblingCompilations,
                                creation
                            ) {
                                NullabilityImportAdapter.WithDeclaredNullable(sinkType!!)
                            } else {
                                sinkType
                            }
                        } else if receiverTarget != nil {
                            target = receiverTarget
                            targetPath = combinedPath
                        }
                    }
                }
                return if ObliviousNullabilityAnalyzer.IsTupleElementTainted(
                    this.context.Compilation,
                    target,
                    targetPath,
                    this.context.SiblingCompilations
                ) {
                    NullabilityImportAdapter.WithDeclaredNullable(sinkType!!)
                } else {
                    sinkType
                }
            }
            if node!!.Parent is InitializerExpressionSyntax{
                Parent: Microsoft.CodeAnalysis.CSharp.Syntax.ArrayCreationExpressionSyntax arrayCreation
            } &&
                this.context.GetRawCSharpExpressionType(
                    arrayCreation,
                    RawRoslynTypeReason.OverloadResolution
                ) is IArrayTypeSymbol arrayType {
                return arrayType.ElementType
            }
            return nil
        }

        private func InferredLocalAssignmentsMatch(
            local ILocalSymbol,
            projectedValue Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            projectedType ITypeSymbol?
        ) bool {
            if this.effectiveTypes.TryGetProjectedLocalType(local, out var cached) {
                return SymbolEqualityComparer.IncludeNullability.Equals(cached, projectedType)
            }
            if !this.state.ManagedReferenceArrayProjectedLocalTypeInProgress.Add(local) {
                return true
            }
            let normalizedProjectedValue Microsoft
                .CodeAnalysis
                .CSharp
                .Syntax
                .ExpressionSyntax? = UnwrapParenthesesAndSuppressions(projectedValue)
            let ValueMatches = func(candidate Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?) bool {
                var candidate = candidate
                candidate = Unparenthesize(candidate)
                if candidate == normalizedProjectedValue {
                    return true
                }
                if candidate is PostfixUnaryExpressionSyntax suppression &&
                    suppression.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression) {
                    if UnwrapParenthesesAndSuppressions(suppression.Operand) == normalizedProjectedValue {
                        return true
                    }
                    let unwrappedOperand Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .ExpressionSyntax? = Unparenthesize(suppression.Operand)
                    if unwrappedOperand is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax or
                        Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax ||
                        (
                            unwrappedOperand is PostfixUnaryExpressionSyntax nestedSuppression &&
                                nestedSuppression.IsKind(
                                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression
                                )
                        ) {
                        return ValueMatches(unwrappedOperand)
                    }
                    let suppressedType ITypeSymbol? = this
                        .effectiveTypes
                        .GetArgumentType(candidate)
                        .StructuralEffectiveRoslynType
                    if suppressedType == nil {
                        return false
                    }
                    let effectiveSuppressedType ITypeSymbol = if NullabilityImportAdapter.IsDeclaredNonNull(
                        suppressedType
                    ) &&
                        !NullabilityImportAdapter.IsDeclaredNullable(projectedType!!) {
                        NullabilityImportAdapter.WithAnnotationFrom(suppressedType, projectedType!!)
                    } else {
                        suppressedType
                    }
                    return SymbolEqualityComparer.IncludeNullability.Equals(effectiveSuppressedType, projectedType)
                }
                if candidate is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax conditional {
                    return ValueMatches(conditional.WhenTrue) && ValueMatches(conditional.WhenFalse)
                }
                if candidate is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax switchExpression {
                    return switchExpression.Arms.All(
                        (arm Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionArmSyntax) -> ValueMatches(
                            arm.Expression
                        )
                    )
                }
                let candidateType ITypeSymbol? = this
                    .effectiveTypes
                    .GetArgumentType(candidate)
                    .StructuralEffectiveRoslynType
                return SymbolEqualityComparer.IncludeNullability.Equals(candidateType, projectedType)
            }
            var matches = true
            var initializer Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax? = nil
            this.effectiveTypes.SetProjectedLocalType(local, projectedType)
            try {
                if !(
                    local
                        .DeclaringSyntaxReferences
                        .FirstOrDefault()
                        ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} declaredInitializer}}
                ) ||
                    !ValueMatches(declaredInitializer) {
                    matches = false
                } else {
                    initializer = declaredInitializer
                }
                if matches && initializer != nil && this.state.CurrentBodyScope is {} scope_ {
                    for use in this.GetProjectionConsumers(scope_, local).OfType[IdentifierNameSyntax]() {
                        if use.SpanStart <= initializer.Span.End || !this.BindsTo(use, local) {
                            continue
                        }
                        let write Microsoft
                            .CodeAnalysis
                            .SyntaxNode? = use
                            .AncestorsAndSelf()
                            .FirstOrDefault(
                                (node Microsoft.CodeAnalysis.SyntaxNode) -> this.SyntaxNodeWritesSymbol(node, local)
                            )
                        if write is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                            (
                                this.BindsTo(assignment.Left, local) ||
                                    assignment.Left is TupleExpressionSyntax or
                                    DeclarationExpressionSyntax
                            ) {
                            if !assignment.IsKind(
                                Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression
                            ) ||
                                !this.BindsTo(assignment.Left, local) ||
                                !ValueMatches(assignment.Right) {
                                matches = false
                                break
                            }
                            continue
                        }
                        if use.Parent is ArgumentSyntax{
                            Parent: {Parent: Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax projectedCall}
                        } &&
                            this.context.GetSymbolInfo(projectedCall).Symbol is IMethodSymbol projectedCallMethod &&
                            (
                                projectedCallMethod.IsGenericMethod ||
                                    projectedCallMethod.ContainingType?.IsGenericType == true
                            ) &&
                            this.MethodMayRequireManagedReferenceArrayProjection(projectedCallMethod) {
                            this.RecordManagedReferenceArrayProjectionParent(projectedCall, projectedValue)
                            continue
                        }
                        if !this.ProjectedResultMatchesDestination(use, projectedType, out _) ||
                            (
                                (
                                    this.effectiveTypes.ProjectedBaseTypesInProgressCount > 0 ||
                                        !IsImplicitlyTypedLocal(local)
                                ) &&
                                    !this.ProjectedValueFitsConsumerDestination(
                                        use,
                                        TranslationContext.GetRawCSharpLocalType(
                                            local,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        projectedType
                                    )
                            ) {
                            matches = false
                            break
                        }
                        if use.Parent is ArgumentSyntax{
                            Parent: {Parent: Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax consumer}
                        } &&
                            this.effectiveTypes.TryGetProjectedMethodByCall(consumer, out var projectedConsumer) &&
                            projectedConsumer != nil {
                            this.RecordManagedReferenceArrayProjectionParent(consumer, projectedValue)
                        }
                    }
                }
            } finally {
                this.state.ManagedReferenceArrayProjectedLocalTypeInProgress.Remove(local)
            }
            this.effectiveTypes.SetProjectedLocalType(
                local,
                if matches { projectedType } else { default(ITypeSymbol?) }
            )
            return matches
        }

        private func ValueDirectlyDefinesLocalStorage(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            local ILocalSymbol
        ) bool {
            var node Microsoft.CodeAnalysis.SyntaxNode? = value
            while (
                node!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                    CastExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionArmSyntax
            ) {
                node = node!!.Parent
            }
            return switch node!!.Parent {
                case EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax declarator}: SymbolEqualityComparer
                    .Default
                    .Equals(this.context.GetDeclaredSymbol(declarator), local)
                case assignment is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .AssignmentExpressionSyntax when assignment.IsKind(
                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression
                    ): this.BindsTo(assignment.Left, local)
                default: false
            }
        }

        private func TryGetManagedReferenceArrayProjectedArgumentType(
            argument Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
        ) ITypeSymbol? -> this
            .effectiveTypes
            .GetArgumentType(argument)
            .StructuralProjectedRoslynType

        private func GetEffectiveArgumentType(
            argument Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
        ) ITypeSymbol? {
            let effective = this.effectiveTypes.GetArgumentType(argument)
            return effective.StructuralProjectedRoslynType ?? effective.BaselineRoslynType
        }

        private func GetBoundTypeArguments(generic GenericNameSyntax) ImmutableArray[ITypeSymbol] {
            var symbol ISymbol? = this.context.GetSymbolInfo(generic).Symbol
            if symbol == nil && generic.Parent is InvocationExpressionSyntax invocation {
                symbol = this.context.GetSymbolInfo(invocation).Symbol
            }
            let typeArguments = switch symbol {
                case method is IMethodSymbol: method.TypeArguments
                case type is INamedTypeSymbol: type.TypeArguments
                default: ImmutableArray[ITypeSymbol].Empty
            }
            return if typeArguments.Length == generic.TypeArgumentList.Arguments.Count {
                typeArguments
            } else {
                ImmutableArray[ITypeSymbol].Empty
            }
        }

        private func EnsureProjectedBaseCompilationIndex() ProjectedBaseCompilationIndex {
            if this.effectiveTypes.GetProjectedBaseIndex() is {} activeIndex {
                return activeIndex
            }
            let knownCompilations = this.context.SourceCompilations()
            let index = ProjectedBaseCompilationIndex.For(this.context.OwnershipIndexIdentity)
            this.effectiveTypes.SetProjectedBaseIndex(index)
            if index.IsIndexed &&
                index.IndexedCompilations.Count == knownCompilations.Count &&
                knownCompilations.All(
                    (compilation CSharpCompilation) -> index.IndexedCompilations.Contains(
                        compilation,
                        ReferenceEqualityComparer.Instance
                    )
                ) {
                return index
            }
            index.MemberConsumersByCandidate.Clear()
            index.ConversionsByCandidate.Clear()
            index.DerivedTypesByCandidate.Clear()
            index.GenericInstantiationsByCandidate.Clear()
            index.ReplacementsByType.Clear()
            let AddMemberConsumer = func(receiverType INamedTypeSymbol?, consumer Microsoft.CodeAnalysis.SyntaxNode) {
                for var current INamedTypeSymbol? = receiverType; current != nil; current = current!!.BaseType {
                    let candidate = this.ResolveCanonicalCandidate(current)
                    if candidate == nil ||
                        candidate.BaseType == nil ||
                        !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            candidate.BaseType,
                            this.context.Compilation
                        ) {
                        continue
                    }
                    if !index.MemberConsumersByCandidate.TryGetValue(candidate, out var consumers) {
                        consumers = List[(CSharpCompilation, Microsoft.CodeAnalysis.SyntaxNode)]()
                        index.MemberConsumersByCandidate.Add(candidate, consumers)
                    }
                    if !consumers.Contains((this.context.Compilation, consumer)) {
                        consumers.Add((this.context.Compilation, consumer))
                    }
                }
            }
            let AddConversionCandidatesCore = func(
                type ITypeSymbol?,
                expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
                visited HashSet[ITypeSymbol]
            ) {
                if type == nil || !visited.Add(type) {
                    return
                }
                if type is IArrayTypeSymbol array {
                    AddConversionCandidatesCore(array.ElementType, expression, visited)
                    return
                }
                if UnwrapNamedOrConstrainedClassType(type) is not{} named {
                    return
                }
                for var current INamedTypeSymbol? = named; current != nil; current = current!!.BaseType {
                    let candidate = this.ResolveCanonicalCandidate(current)
                    if candidate != nil &&
                        candidate.BaseType != nil &&
                        CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            candidate.BaseType,
                            this.context.Compilation
                        ) {
                        if !index.ConversionsByCandidate.TryGetValue(candidate, out var expressions) {
                            expressions = List[
                                (CSharpCompilation, Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax)
                            ]()
                            index.ConversionsByCandidate.Add(candidate, expressions)
                        }
                        if !expressions.Contains((this.context.Compilation, expression)) {
                            expressions.Add((this.context.Compilation, expression))
                        }
                    }
                }
                for argument in named.TypeArguments {
                    AddConversionCandidatesCore(argument, expression, visited)
                }
                if named.ContainingType != nil {
                    AddConversionCandidatesCore(named.ContainingType, expression, visited)
                }
            }
            let AddConversionCandidates = func(
                type ITypeSymbol?,
                expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
            ) {
                AddConversionCandidatesCore(type, expression, HashSet[ITypeSymbol](SymbolEqualityComparer.Default))
            }
            let AddGenericInstantiationCandidates = func(
                type ITypeSymbol?,
                tree Microsoft.CodeAnalysis.SyntaxTree,
                typeParameters ImmutableArray[ITypeParameterSymbol],
                typeArguments ImmutableArray[ITypeSymbol],
                visited HashSet[ITypeSymbol]
            ) {
                if type == nil || !visited.Add(type) {
                    return
                }
                if type is IArrayTypeSymbol array {
                    AddGenericInstantiationCandidates(array.ElementType, tree, typeParameters, typeArguments, visited)
                    return
                }
                if UnwrapNamedOrConstrainedClassType(type) is not{} named {
                    return
                }
                for var current INamedTypeSymbol? = named; current != nil; current = current!!.BaseType {
                    let candidate = this.ResolveCanonicalCandidate(current)
                    if candidate == nil ||
                        candidate.BaseType == nil ||
                        !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            candidate.BaseType,
                            this.context.Compilation
                        ) {
                        continue
                    }
                    if !index.GenericInstantiationsByCandidate.TryGetValue(candidate, out var instantiations) {
                        instantiations = List[
                            (
                                CSharpCompilation,
                                Microsoft.CodeAnalysis.SyntaxTree,
                                ImmutableArray[ITypeParameterSymbol],
                                ImmutableArray[ITypeSymbol]
                            )
                        ]()
                        index.GenericInstantiationsByCandidate.Add(candidate, instantiations)
                    }
                    instantiations.Add((this.context.Compilation, tree, typeParameters, typeArguments))
                }
                for argument in named.TypeArguments {
                    AddGenericInstantiationCandidates(argument, tree, typeParameters, typeArguments, visited)
                }
                if named.ContainingType != nil {
                    AddGenericInstantiationCandidates(
                        named.ContainingType,
                        tree,
                        typeParameters,
                        typeArguments,
                        visited
                    )
                }
            }
            let AddGenericInstantiation = func(
                tree Microsoft.CodeAnalysis.SyntaxTree,
                typeParameters ImmutableArray[ITypeParameterSymbol],
                typeArguments ImmutableArray[ITypeSymbol]
            ) {
                if typeParameters.IsDefaultOrEmpty ||
                    typeArguments.IsDefaultOrEmpty ||
                    typeParameters.Length != typeArguments.Length {
                    return
                }
                for var i = 0; i < typeParameters.Length; i++ {
                    if typeParameters[i].ConstraintTypes.IsDefaultOrEmpty {
                        continue
                    }
                    AddGenericInstantiationCandidates(
                        typeArguments[i],
                        tree,
                        typeParameters,
                        typeArguments,
                        HashSet[ITypeSymbol](SymbolEqualityComparer.Default)
                    )
                }
            }
            let AddTypeGenericInstantiations = func(
                tree Microsoft.CodeAnalysis.SyntaxTree,
                type ITypeSymbol?,
                visited HashSet[ITypeSymbol]
            ) {
                if type == nil || !visited.Add(type) {
                    return
                }
                if type is IArrayTypeSymbol array {
                    AddTypeGenericInstantiations(tree, array.ElementType, visited)
                    return
                }
                if type is not INamedTypeSymbol named {
                    return
                }
                for owner in NamedTypeAndContainingTypes(named) {
                    if owner.Arity > 0 {
                        AddGenericInstantiation(tree, owner.OriginalDefinition.TypeParameters, owner.TypeArguments)
                        for arg in owner.TypeArguments {
                            AddTypeGenericInstantiations(tree, arg, visited)
                        }
                    }
                }
            }
            let GetReceiverOwnerType = func(
                receiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
            ) INamedTypeSymbol? {
                return this.GetReceiverOwnerType(receiver)
            }
            for compilation in knownCompilations {
                for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                    let tree = root.SyntaxTree
                    this.context.CancellationToken.ThrowIfCancellationRequested()
                    using let _ = this.context.UseSemanticModelFor(tree, compilation)
                    for node in TranslationContext.GetEffectiveNodes(root, compilation) {
                        if node is TypeDeclarationSyntax declaredTypeSyntax &&
                            this.context.GetDeclaredSymbol(declaredTypeSyntax) is INamedTypeSymbol declaredType {
                            if declaredType.BaseType != nil {
                                AddTypeGenericInstantiations(
                                    tree,
                                    declaredType.BaseType,
                                    HashSet[ITypeSymbol](SymbolEqualityComparer.Default)
                                )
                            }
                            for iface in declaredType.Interfaces {
                                AddTypeGenericInstantiations(
                                    tree,
                                    iface,
                                    HashSet[ITypeSymbol](SymbolEqualityComparer.Default)
                                )
                            }
                            for var current INamedTypeSymbol? = declaredType;
                                current != nil;
                                current = current!!.BaseType {
                                let candidate = this.ResolveCanonicalCandidate(current)
                                if candidate == nil ||
                                    candidate.BaseType == nil ||
                                    !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                                        candidate.BaseType,
                                        this.context.Compilation
                                    ) {
                                    continue
                                }
                                if !index.DerivedTypesByCandidate.TryGetValue(candidate, out var derivedTypes) {
                                    derivedTypes = List[INamedTypeSymbol]()
                                    index.DerivedTypesByCandidate.Add(candidate, derivedTypes)
                                }
                                if !derivedTypes.Contains(
                                    declaredType.OriginalDefinition,
                                    SymbolEqualityComparer.Default
                                ) {
                                    derivedTypes.Add(declaredType.OriginalDefinition)
                                }
                            }
                        }
                        if node is TypeSyntax typeSyntax &&
                            this.context.GetRawCSharpExpressionType(
                                typeSyntax,
                                RawRoslynTypeReason.OverloadResolution
                            ) is {} syntaxType {
                            AddTypeGenericInstantiations(
                                tree,
                                syntaxType,
                                HashSet[ITypeSymbol](SymbolEqualityComparer.Default)
                            )
                        }
                        if node is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax expression {
                            let typeInfoType = this.context.GetRawCSharpExpressionType(
                                expression,
                                RawRoslynTypeReason.OverloadResolution
                            )
                            let typeInfoConvertedType = this.context.GetRawCSharpConvertedType(
                                expression,
                                RawRoslynTypeReason.OverloadResolution
                            )
                            if typeInfoType != nil &&
                                typeInfoConvertedType != nil &&
                                !SymbolEqualityComparer.Default.Equals(typeInfoType, typeInfoConvertedType) {
                                AddConversionCandidates(typeInfoType, expression)
                                AddConversionCandidates(typeInfoConvertedType, expression)
                            }
                            if this.context.GetSymbolInfo(expression).Symbol is IMethodSymbol genericMethod &&
                                genericMethod.IsGenericMethod {
                                AddGenericInstantiation(
                                    tree,
                                    genericMethod.OriginalDefinition.TypeParameters,
                                    genericMethod.TypeArguments
                                )
                            }
                        }
                        if node is InvocationExpressionSyntax invocation &&
                            this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol invokedMethod &&
                            invokedMethod.ContainingType != nil {
                            let receiverType INamedTypeSymbol? = if invocation.Expression is MemberAccessExpressionSyntax memberAccess {
                                GetReceiverOwnerType(memberAccess.Expression)
                            } else if invocation.Expression is MemberBindingExpressionSyntax memberBinding {
                                GetReceiverOwnerType(this.GetConditionalBindingReceiver(memberBinding))
                            } else if invocation.Expression is SimpleNameSyntax && !invokedMethod.IsStatic {
                                this.context.SemanticModel.GetEnclosingSymbol(invocation.SpanStart)?.ContainingType
                            } else {
                                default(INamedTypeSymbol?)
                            }
                            AddMemberConsumer(receiverType, invocation)
                        } else if (
                            node is MemberAccessExpressionSyntax ||
                                node is MemberBindingExpressionSyntax ||
                                node is IdentifierNameSyntax
                        ) &&
                            !(
                                node.Parent is Microsoft
                                    .CodeAnalysis
                                    .CSharp
                                    .Syntax
                                    .AssignmentExpressionSyntax parentAssignment &&
                                    parentAssignment.Left == node
                            ) &&
                            this.context.GetSymbolInfo(node).Symbol is {} memberRefSymbol &&
                            !(
                                memberRefSymbol is IMethodSymbol &&
                                    node.Parent is InvocationExpressionSyntax parentInvocation &&
                                    parentInvocation.Expression == node
                            ) &&
                            (
                                memberRefSymbol is IMethodSymbol ||
                                    memberRefSymbol is IFieldSymbol ||
                                    memberRefSymbol is IPropertySymbol
                            ) &&
                            memberRefSymbol.ContainingType != nil {
                            let receiverType INamedTypeSymbol? = if node is MemberAccessExpressionSyntax memberRefAccess {
                                GetReceiverOwnerType(memberRefAccess.Expression)
                            } else if node is MemberBindingExpressionSyntax memberRefBinding {
                                GetReceiverOwnerType(this.GetConditionalBindingReceiver(memberRefBinding))
                            } else if this.GetPatternMemberReceiverType(node) is {} patternReceiverType {
                                patternReceiverType
                            } else if !memberRefSymbol.IsStatic {
                                this.context.SemanticModel.GetEnclosingSymbol(node.SpanStart)?.ContainingType
                            } else {
                                default(INamedTypeSymbol?)
                            }
                            AddMemberConsumer(receiverType, node)
                        } else if (node is ElementAccessExpressionSyntax || node is ElementBindingExpressionSyntax) &&
                            this.context.GetSymbolInfo(node).Symbol is IPropertySymbol {
                            let elementReceiver = if node is ElementAccessExpressionSyntax elementAccess {
                                elementAccess.Expression
                            } else {
                                this.GetConditionalBindingReceiver(node)
                            }
                            AddMemberConsumer(GetReceiverOwnerType(elementReceiver), node)
                        } else if node is BaseObjectCreationExpressionSyntax{Initializer: not nil} creation &&
                            this.context.GetRawCSharpExpressionType(
                                creation,
                                RawRoslynTypeReason.OverloadResolution
                            ) is INamedTypeSymbol createdType {
                            AddMemberConsumer(createdType, creation)
                        } else if node is CollectionExpressionSyntax collection &&
                            (
                                this.context.GetRawCSharpConvertedType(
                                    collection,
                                    RawRoslynTypeReason.OverloadResolution
                                ) ??
                                    this.context.GetRawCSharpExpressionType(
                                        collection,
                                        RawRoslynTypeReason.OverloadResolution
                                    )
                            ) is INamedTypeSymbol collectionTarget {
                            AddMemberConsumer(collectionTarget, collection)
                        } else if node is CommonForEachStatementSyntax forEach {
                            AddMemberConsumer(GetReceiverOwnerType(forEach.Expression), forEach)
                        } else if node is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                            (
                                assignment.IsKind(
                                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression
                                ) ||
                                    assignment.IsKind(
                                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceAssignmentExpression
                                    ) ||
                                    assignment.IsKind(
                                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddAssignmentExpression
                                    ) ||
                                    assignment.IsKind(
                                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.SubtractAssignmentExpression
                                    )
                            ) {
                            let receiverType INamedTypeSymbol? = switch assignment.Left {
                                case memberLeft is MemberAccessExpressionSyntax: GetReceiverOwnerType(
                                    memberLeft.Expression
                                )
                                case memberBindLeft is MemberBindingExpressionSyntax: GetReceiverOwnerType(
                                    this.GetConditionalBindingReceiver(memberBindLeft)
                                )
                                case elementLeft is ElementAccessExpressionSyntax: GetReceiverOwnerType(
                                    elementLeft.Expression
                                )
                                case elementBindLeft is ElementBindingExpressionSyntax: GetReceiverOwnerType(
                                    this.GetConditionalBindingReceiver(elementBindLeft)
                                )
                                case IdentifierNameSyntax: this
                                    .context
                                    .SemanticModel
                                    .GetEnclosingSymbol(assignment.SpanStart)
                                    ?.ContainingType
                                default: default(INamedTypeSymbol?)
                            }
                            AddMemberConsumer(receiverType, assignment)
                        } else if node is ConstructorInitializerSyntax ctorInit &&
                            ctorInit.ThisOrBaseKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.BaseKeyword) &&
                            ctorInit.Parent is Microsoft
                                .CodeAnalysis
                                .CSharp
                                .Syntax
                                .ConstructorDeclarationSyntax ctorDecl &&
                            this.context.GetDeclaredSymbol(ctorDecl) is IMethodSymbol ctorSymbol {
                            AddMemberConsumer(ctorSymbol.ContainingType, ctorInit)
                        } else if node is PrimaryConstructorBaseTypeSyntax primaryBase &&
                            primaryBase.Parent?.Parent is TypeDeclarationSyntax typeDecl &&
                            this.context.GetDeclaredSymbol(typeDecl) is INamedTypeSymbol primaryOwner {
                            AddMemberConsumer(primaryOwner, primaryBase)
                        }
                    }
                }
            }
            this.context.CancellationToken.ThrowIfCancellationRequested()
            index.IndexedCompilations = knownCompilations
            index.IsIndexed = true
            ProjectedBaseCompilationIndex.Publish(this.context.OwnershipIndexIdentity, index)
            return index
        }

        private func GetProjectedBaseType(typeSymbol INamedTypeSymbol?) INamedTypeSymbol? {
            if typeSymbol == nil {
                return nil
            }
            let definition = this.ResolveCanonicalCandidate(typeSymbol)
            if definition == nil {
                return nil
            }
            let definitionBase INamedTypeSymbol? = definition.BaseType
            if definitionBase == nil ||
                !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                    definitionBase,
                    this.context.Compilation
                ) {
                return nil
            }
            let index = this.EnsureProjectedBaseCompilationIndex()
            if index.ReplacementsByType.TryGetValue(definition, out var cachedReplacements) {
                return if cachedReplacements == nil || typeSymbol.BaseType == nil {
                    default(INamedTypeSymbol?)
                } else {
                    this.ResolveProjectedBaseForType(typeSymbol, definition, cachedReplacements)
                }
            }
            if !this.effectiveTypes.AddProjectedBaseTypeInProgress(definition) {
                return nil
            }
            let speculativeCalls = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            let speculativeSnapshot = this.effectiveTypes.CaptureSpeculativeProjectionSnapshot()
            let ResetSpeculativeCaches = func() {
                this.effectiveTypes.RollbackSpeculativeProjections(speculativeSnapshot)
            }
            using let _ = this.context.SuspendDiagnostics()
            try {
                if !index.MemberConsumersByCandidate.TryGetValue(definition, out var memberConsumers) ||
                    memberConsumers.Count == 0 {
                    index.ReplacementsByType[definition] = nil
                    return nil
                }
                let containingTypes = NamedTypeAndContainingTypes(definitionBase).ToImmutableArray()
                let containingTypeArguments = containingTypes
                    .SelectMany(
                        func(type INamedTypeSymbol) IEnumerable[ITypeSymbol] {
                            return type.TypeArguments
                        }
                    )
                    .ToImmutableArray()
                let containingTypeParameters = containingTypes
                    .SelectMany(
                        func(type INamedTypeSymbol) IEnumerable[ITypeParameterSymbol] {
                            return type.OriginalDefinition.TypeParameters
                        }
                    )
                    .ToImmutableArray()
                if containingTypeArguments.IsEmpty {
                    index.ReplacementsByType[definition] = nil
                    return nil
                }
                let projectedContainingArguments = NullableTypeSymbolSlots(containingTypeArguments.Length)
                let observedContainingArguments = NullableTypeSymbolSlots(containingTypeArguments.Length)
                let observedContainingArgumentsRequireExactMatch = [containingTypeArguments.Length]bool
                var blockedParameter ITypeParameterSymbol? = nil
                var conflictingParameter ITypeParameterSymbol? = nil
                var conflictInvolvesManagedReference = false
                let RecordWidenedBaseTypeParameters = func(
                    parameterType ITypeSymbol?,
                    argumentType ITypeSymbol?,
                    nullableArrayArgument bool = false,
                    requiresExactMatch bool = false
                ) {
                    for var i = 0; i < projectedContainingArguments.Length; i++ {
                        let hasProjectedArgument = this.TryGetProjectedTypeArgument(
                            parameterType,
                            argumentType,
                            containingTypeParameters[i],
                            this.context.Compilation,
                            out var projectedArgument,
                            out var argumentProjectionConflict
                        )
                        if argumentProjectionConflict {
                            conflictingParameter ??= containingTypeParameters[i]
                            conflictInvolvesManagedReference |= CSharpToGSharpTranslator
                                .TypeContainsRecognizedManagedReferenceConsumer(
                                    containingTypeArguments[i],
                                    this.context.Compilation
                                ) ||
                                CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                                    argumentType,
                                    this.context.Compilation
                                )
                            continue
                        }
                        if !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            containingTypeArguments[i],
                            this.context.Compilation
                        ) ||
                            (
                                !hasProjectedArgument &&
                                    (
                                        !nullableArrayArgument ||
                                            !TypeContainsTypeParameter(parameterType, containingTypeParameters[i])
                                    )
                            ) {
                            continue
                        }
                        if !hasProjectedArgument {
                            projectedArgument = containingTypeArguments[i]
                        }
                        var effectiveProjectedArgument ITypeSymbol? = projectedArgument
                        if !(effectiveProjectedArgument is IArrayTypeSymbol) &&
                            nullableArrayArgument &&
                            (
                                !hasProjectedArgument ||
                                    SymbolEqualityComparer.IncludeNullability.Equals(
                                        containingTypeArguments[i],
                                        effectiveProjectedArgument
                                    )
                            ) {
                            effectiveProjectedArgument = NullabilityImportAdapter.WithDeclaredNullable(
                                effectiveProjectedArgument!!
                            )
                        }
                        if !this.ApplyProjectedNullabilityToOpenType(
                            containingTypeArguments[i],
                            effectiveProjectedArgument!!,
                            out var openProjectedArgument
                        ) {
                            blockedParameter ??= containingTypeParameters[i]
                            continue
                        }
                        effectiveProjectedArgument = openProjectedArgument
                        if observedContainingArguments.HasValue(i) &&
                            !SymbolEqualityComparer.IncludeNullability.Equals(
                                observedContainingArguments.GetValue(i),
                                effectiveProjectedArgument
                            ) &&
                            (
                                requiresExactMatch ||
                                    observedContainingArgumentsRequireExactMatch[i] ||
                                    !ProjectionTypeFitsDestination(
                                        effectiveProjectedArgument,
                                        observedContainingArguments.GetValue(i)
                                    )
                            ) {
                            conflictingParameter ??= containingTypeParameters[i]
                            conflictInvolvesManagedReference |= CSharpToGSharpTranslator
                                .TypeContainsRecognizedManagedReferenceConsumer(
                                    containingTypeArguments[i],
                                    this.context.Compilation
                                ) ||
                                CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                                    argumentType,
                                    this.context.Compilation
                                )
                            continue
                        }
                        if !observedContainingArguments.HasValue(i) {
                            observedContainingArguments.SetValue(i, effectiveProjectedArgument!!)
                        }
                        observedContainingArgumentsRequireExactMatch[i] |= requiresExactMatch
                        if SymbolEqualityComparer.IncludeNullability.Equals(
                            containingTypeArguments[i],
                            effectiveProjectedArgument
                        ) {
                            continue
                        }
                        if NullabilityImportAdapter.IsDeclaredNullable(effectiveProjectedArgument!!) &&
                            NullableTypeArgumentViolatesTranslatedConstraints(containingTypeParameters[i]) {
                            blockedParameter ??= containingTypeParameters[i]
                            continue
                        }
                        projectedContainingArguments.SetValue(i, effectiveProjectedArgument!!)
                    }
                }
                let RecordWidenedBaseArguments = func(
                    argument Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
                    parameterType ITypeSymbol?
                ) {
                    var argument = argument
                    argument = Unparenthesize(argument)
                    if argument is DeclarationExpressionSyntax{Type: {IsVar: true}} {
                        return
                    }
                    if argument is TupleExpressionSyntax tuple &&
                        parameterType is INamedTypeSymbol{IsTupleType: true} parameterTuple &&
                        tuple.Arguments.Count == parameterTuple.TupleElements.Length {
                        for var i = 0; i < tuple.Arguments.Count; i++ {
                            RecordWidenedBaseArguments(
                                tuple.Arguments[i].Expression,
                                TranslationContext.GetRawCSharpFieldType(
                                    parameterTuple.TupleElements[i],
                                    RawRoslynTypeReason.OverloadResolution
                                )
                            )
                        }
                        return
                    }
                    if argument is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax conditional {
                        RecordWidenedBaseArguments(conditional.WhenTrue, parameterType)
                        RecordWidenedBaseArguments(conditional.WhenFalse, parameterType)
                        return
                    }
                    if argument is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax switchExpression {
                        for arm in switchExpression.Arms {
                            RecordWidenedBaseArguments(arm.Expression, parameterType)
                        }
                        return
                    }
                    if argument is AnonymousFunctionExpressionSyntax lambda {
                        if GetDelegateInvokeMethod(parameterType) is {ReturnsVoid: false} invoke &&
                            GetLambdaResultTargetType(lambda, invoke) is {} lambdaResultType {
                            for result in GetLambdaResultExpressions(lambda) {
                                RecordWidenedBaseArguments(result, lambdaResultType)
                            }
                        }
                        return
                    }
                    var requiresExactMatch = false
                    if argument!!.Parent is ArgumentSyntax argumentSyntax &&
                        this.TryGetMethodGroupArgument(argumentSyntax, out var methodGroup, out _, out _) {
                        requiresExactMatch = !methodGroup!!.IsGenericMethod &&
                            methodGroup!!.ContainingType?.IsGenericType != true
                    }
                    let argumentType ITypeSymbol? = this
                        .effectiveTypes
                        .GetArgumentType(argument)
                        .StructuralEffectiveRoslynType
                    let nullableArrayArgument = this.ArrayExpressionHasNullableElement(argument) ||
                        this.IsNullableArrayElementAccess(argument)
                    RecordWidenedBaseTypeParameters(
                        parameterType,
                        argumentType,
                        nullableArrayArgument,
                        requiresExactMatch
                    )
                }
                let RecordBaseInitializerConsumers = func(
                    initializer InitializerExpressionSyntax,
                    consumerType ITypeSymbol
                ) {
                    if consumerType is IArrayTypeSymbol arrayType {
                        for assignment in initializer
                            .Expressions
                            .OfType[Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax]() {
                            RecordWidenedBaseArguments(assignment.Right, arrayType.ElementType)
                        }
                        return
                    }
                    if consumerType is not INamedTypeSymbol namedConsumerType {
                        return
                    }
                    for element in initializer.Expressions {
                        if initializer.IsKind(
                            Microsoft.CodeAnalysis.CSharp.SyntaxKind.CollectionInitializerExpression
                        ) {
                            let boundAddMethod IMethodSymbol? = this
                                .context
                                .SemanticModel
                                .GetCollectionInitializerSymbolInfo(element)
                                .Symbol as IMethodSymbol
                            let addMethod IMethodSymbol? = if boundAddMethod == nil {
                                default(IMethodSymbol?)
                            } else {
                                this.GetProjectedMember(namedConsumerType, boundAddMethod) as IMethodSymbol ??
                                    boundAddMethod
                            }
                            let values IReadOnlyList[
                                Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
                            ] = if element is InitializerExpressionSyntax complex &&
                                element.IsKind(
                                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.ComplexElementInitializerExpression
                                ) {
                                complex.Expressions
                            } else {
                                cast[IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]](
                                    []Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax{element}
                                )
                            }
                            for var i = 0; addMethod != nil && i < values.Count; i++ {
                                if !this.TryGetCollectionInitializerArgumentTarget(
                                    values[i],
                                    i,
                                    addMethod,
                                    boundAddMethod,
                                    out var parameterType,
                                    out _
                                ) {
                                    break
                                }
                                RecordWidenedBaseArguments(values[i], parameterType)
                            }
                            continue
                        }
                        if element is not Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment {
                            continue
                        }
                        var boundMember ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
                        if boundMember == nil {
                            let operation IOperation? = this.context.SemanticModel.GetOperation(assignment.Left)
                            if operation is IFieldReferenceOperation field {
                                boundMember = field.Field
                            } else if operation is IPropertyReferenceOperation property {
                                boundMember = property.Property
                            } else if operation is IEventReferenceOperation eventRef {
                                boundMember = eventRef.Event
                            }
                        }
                        let member ISymbol? = if boundMember == nil {
                            default(ISymbol?)
                        } else {
                            this.GetProjectedMember(namedConsumerType, boundMember) ?? boundMember
                        }
                        let memberType ITypeSymbol? = switch member {
                            case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                                field,
                                RawRoslynTypeReason.OverloadResolution
                            )
                            case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                                property,
                                RawRoslynTypeReason.OverloadResolution
                            )
                            case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                                ev,
                                RawRoslynTypeReason.OverloadResolution
                            )
                            default: default(ITypeSymbol?)
                        }
                        if assignment.Left is ImplicitElementAccessSyntax implicitAccess &&
                            member is IPropertySymbol indexerProperty {
                            let boundIndexer = (boundMember as IPropertySymbol) ?? indexerProperty
                            for argument in implicitAccess.ArgumentList.Arguments {
                                let parameter = this.GetIndexerArgumentParameter(argument, boundIndexer)
                                if parameter == nil || parameter.Ordinal >= indexerProperty.Parameters.Length {
                                    continue
                                }
                                let parameterType = this.ResolveIndexerArgumentTargetType(
                                    argument,
                                    parameter,
                                    indexerProperty.Parameters[parameter.Ordinal]
                                )
                                RecordWidenedBaseArguments(argument.Expression, parameterType)
                            }
                        }
                        if memberType == nil {
                            continue
                        }
                        if assignment.Right is InitializerExpressionSyntax nested {
                            RecordBaseInitializerConsumers(nested, memberType)
                        } else {
                            RecordWidenedBaseArguments(assignment.Right, memberType)
                        }
                    }
                }
                let GetReceiverOwnerType = func(
                    receiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
                ) INamedTypeSymbol? {
                    return this.GetReceiverOwnerType(receiver)
                }
                let openDefinitionBase = definitionBase.OriginalDefinition
                let previousBodyScope = this.state.CurrentBodyScope
                try {
                    for (owner, node) in memberConsumers {
                        using let _ = this.context.UseSemanticModelFor(node.SyntaxTree, owner)
                        if node is InvocationExpressionSyntax invocation &&
                            this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol invokedMethod &&
                            invokedMethod.ContainingType != nil {
                            let receiverType INamedTypeSymbol? = if invocation.Expression is MemberAccessExpressionSyntax memberAccess {
                                GetReceiverOwnerType(memberAccess.Expression)
                            } else if invocation.Expression is MemberBindingExpressionSyntax memberBinding {
                                GetReceiverOwnerType(this.GetConditionalBindingReceiver(memberBinding))
                            } else if invocation.Expression is SimpleNameSyntax && !invokedMethod.IsStatic {
                                this.context.SemanticModel.GetEnclosingSymbol(invocation.SpanStart)?.ContainingType
                            } else {
                                default(INamedTypeSymbol?)
                            }
                            if receiverType != nil &&
                                DerivesFromOrEquals(receiverType, definition) &&
                                this.GetProjectedMember(
                                    openDefinitionBase,
                                    invokedMethod
                                ) is IMethodSymbol openMember &&
                                this.GetProjectedMember(definitionBase, invokedMethod) is IMethodSymbol closedMember {
                                this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(invocation)
                                if this.state.ManagedReferenceArrayProjectedCallsInProgress.Add(invocation) {
                                    speculativeCalls.Add(invocation)
                                }
                                for argument in invocation.ArgumentList.Arguments {
                                    let parameter IParameterSymbol? = this.GetArgumentParameter(argument, closedMember)
                                    if parameter == nil || parameter.Ordinal >= openMember.Parameters.Length {
                                        continue
                                    }
                                    var parameterType = TranslationContext.GetRawCSharpParameterType(
                                        openMember.Parameters[parameter.Ordinal],
                                        RawRoslynTypeReason.OverloadResolution
                                    )
                                    if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                                        parameterType = switch parameterType {
                                            case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                            case INamedTypeSymbol{
                                                TypeArguments: {Length: 1}
                                            } paramsCollection: paramsCollection.TypeArguments[0]
                                            default: parameterType
                                        }
                                    }
                                    RecordWidenedBaseArguments(argument.Expression, parameterType)
                                }
                                if CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceArray(
                                    TranslationContext.GetRawCSharpReturnType(
                                        closedMember,
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    this.context.Compilation
                                ) {
                                    RecordWidenedBaseTypeParameters(
                                        TranslationContext.GetRawCSharpReturnType(
                                            openMember,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        TranslationContext.GetRawCSharpReturnType(
                                            closedMember,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        nullableArrayArgument: true
                                    )
                                }
                            }
                        } else if (
                            node is MemberAccessExpressionSyntax ||
                                node is MemberBindingExpressionSyntax ||
                                node is IdentifierNameSyntax
                        ) &&
                            node.Parent is InvocationExpressionSyntax delegateInvocation &&
                            delegateInvocation.Expression == node &&
                            this.context.GetSymbolInfo(node).Symbol is {} delegateMemberSymbol &&
                            (delegateMemberSymbol is IFieldSymbol || delegateMemberSymbol is IPropertySymbol) {
                            let receiverType INamedTypeSymbol? = if node is MemberAccessExpressionSyntax memberRefAccess {
                                GetReceiverOwnerType(memberRefAccess.Expression)
                            } else if node is MemberBindingExpressionSyntax memberRefBinding {
                                GetReceiverOwnerType(this.GetConditionalBindingReceiver(memberRefBinding))
                            } else if !delegateMemberSymbol.IsStatic {
                                this.context.SemanticModel.GetEnclosingSymbol(node.SpanStart)?.ContainingType
                            } else {
                                default(INamedTypeSymbol?)
                            }
                            if receiverType != nil &&
                                DerivesFromOrEquals(receiverType, definition) &&
                                this.GetProjectedMember(
                                    openDefinitionBase,
                                    delegateMemberSymbol
                                ) is {} openDelegateMember &&
                                this.GetProjectedMember(
                                    definitionBase,
                                    delegateMemberSymbol
                                ) is {} closedDelegateMember {
                                let openDelegateType ITypeSymbol? = switch openDelegateMember {
                                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                                        field,
                                        RawRoslynTypeReason.OverloadResolution
                                    )
                                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                                        property,
                                        RawRoslynTypeReason.OverloadResolution
                                    )
                                    default: default(ITypeSymbol?)
                                }
                                let closedDelegateType ITypeSymbol? = switch closedDelegateMember {
                                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                                        field,
                                        RawRoslynTypeReason.OverloadResolution
                                    )
                                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                                        property,
                                        RawRoslynTypeReason.OverloadResolution
                                    )
                                    default: default(ITypeSymbol?)
                                }
                                if GetDelegateInvokeMethod(openDelegateType) is {} openInvoke &&
                                    GetDelegateInvokeMethod(closedDelegateType) is {} closedInvoke {
                                    this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(delegateInvocation)
                                    for argument in delegateInvocation.ArgumentList.Arguments {
                                        let parameter IParameterSymbol? = this.GetArgumentParameter(
                                            argument,
                                            closedInvoke
                                        )
                                        if parameter == nil || parameter.Ordinal >= openInvoke.Parameters.Length {
                                            continue
                                        }
                                        var parameterType = TranslationContext.GetRawCSharpParameterType(
                                            openInvoke.Parameters[parameter.Ordinal],
                                            RawRoslynTypeReason.OverloadResolution
                                        )
                                        if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                                            parameterType = switch parameterType {
                                                case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                                case INamedTypeSymbol{
                                                    TypeArguments: {Length: 1}
                                                } paramsCollection: paramsCollection.TypeArguments[0]
                                                default: parameterType
                                            }
                                        }
                                        RecordWidenedBaseArguments(argument.Expression, parameterType)
                                    }
                                }
                            }
                        } else if (node is ElementAccessExpressionSyntax || node is ElementBindingExpressionSyntax) &&
                            this.context.GetSymbolInfo(node).Symbol is IPropertySymbol indexerSymbol {
                            let elementReceiver = if node is ElementAccessExpressionSyntax elementAccessNode {
                                elementAccessNode.Expression
                            } else {
                                this.GetConditionalBindingReceiver(node)
                            }
                            let elementArguments = if node is ElementAccessExpressionSyntax elementArgsNode {
                                elementArgsNode.ArgumentList.Arguments
                            } else {
                                (node as ElementBindingExpressionSyntax)!!.ArgumentList.Arguments
                            }
                            let receiverType INamedTypeSymbol? = GetReceiverOwnerType(elementReceiver)
                            if receiverType != nil &&
                                DerivesFromOrEquals(receiverType, definition) &&
                                this.GetProjectedMember(
                                    openDefinitionBase,
                                    indexerSymbol
                                ) is IPropertySymbol openIndexer &&
                                this.GetProjectedMember(
                                    definitionBase,
                                    indexerSymbol
                                ) is IPropertySymbol closedIndexer {
                                this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(node)
                                for argument in elementArguments {
                                    let parameter = this.GetIndexerArgumentParameter(argument, closedIndexer)
                                    if parameter == nil || parameter.Ordinal >= openIndexer.Parameters.Length {
                                        continue
                                    }
                                    let parameterType = this.ResolveIndexerArgumentTargetType(
                                        argument,
                                        parameter,
                                        openIndexer.Parameters[parameter.Ordinal]
                                    )
                                    RecordWidenedBaseArguments(argument.Expression, parameterType)
                                }
                                if CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceArray(
                                    TranslationContext.GetRawCSharpPropertyType(
                                        closedIndexer,
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    this.context.Compilation
                                ) {
                                    RecordWidenedBaseTypeParameters(
                                        TranslationContext.GetRawCSharpPropertyType(
                                            openIndexer,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        TranslationContext.GetRawCSharpPropertyType(
                                            closedIndexer,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        nullableArrayArgument: true
                                    )
                                }
                            }
                        } else if node is BaseObjectCreationExpressionSyntax{Initializer: {} initializer} creation &&
                            this.context.GetRawCSharpExpressionType(
                                creation,
                                RawRoslynTypeReason.OverloadResolution
                            ) is INamedTypeSymbol createdType &&
                            DerivesFromOrEquals(createdType, definition) {
                            this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(creation)
                            RecordBaseInitializerConsumers(initializer, openDefinitionBase)
                        } else if node is CollectionExpressionSyntax collection &&
                            (
                                this.context.GetRawCSharpConvertedType(
                                    collection,
                                    RawRoslynTypeReason.OverloadResolution
                                ) ??
                                    this.context.GetRawCSharpExpressionType(
                                        collection,
                                        RawRoslynTypeReason.OverloadResolution
                                    )
                            ) is INamedTypeSymbol collectionTarget &&
                            DerivesFromOrEquals(collectionTarget, definition) &&
                            GetEnumerableElementType(openDefinitionBase) is {} openCollectionElementType {
                            this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(collection)
                            for collectionElement in collection.Elements {
                                switch collectionElement {
                                    case item is ExpressionElementSyntax {
                                        RecordWidenedBaseArguments(item.Expression, openCollectionElementType)
                                    }
                                    case spread is SpreadElementSyntax {
                                        let spreadElementType ITypeSymbol? = this.GetMappedArrayElementType(
                                            spread.Expression
                                        ) ??
                                            this.GetProjectedEnumerableElementType(
                                                this
                                                    .effectiveTypes
                                                    .GetArgumentType(spread.Expression)
                                                    .StructuralEffectiveRoslynType
                                            )
                                        let nullableSpread = this.ArrayExpressionHasNullableElement(
                                            spread.Expression
                                        ) ||
                                            this.IsNullableArrayElementAccess(spread.Expression)
                                        RecordWidenedBaseTypeParameters(
                                            openCollectionElementType,
                                            spreadElementType,
                                            nullableSpread
                                        )
                                    }
                                }
                            }
                        } else if node is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                            (
                                assignment.IsKind(
                                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression
                                ) ||
                                    assignment.IsKind(
                                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceAssignmentExpression
                                    ) ||
                                    assignment.IsKind(
                                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddAssignmentExpression
                                    ) ||
                                    assignment.IsKind(
                                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.SubtractAssignmentExpression
                                    )
                            ) {
                            let receiverType INamedTypeSymbol? = switch assignment.Left {
                                case memberLeft is MemberAccessExpressionSyntax: GetReceiverOwnerType(
                                    memberLeft.Expression
                                )
                                case memberBindLeft is MemberBindingExpressionSyntax: GetReceiverOwnerType(
                                    this.GetConditionalBindingReceiver(memberBindLeft)
                                )
                                case elementLeft is ElementAccessExpressionSyntax: GetReceiverOwnerType(
                                    elementLeft.Expression
                                )
                                case elementBindLeft is ElementBindingExpressionSyntax: GetReceiverOwnerType(
                                    this.GetConditionalBindingReceiver(elementBindLeft)
                                )
                                case IdentifierNameSyntax: this
                                    .context
                                    .SemanticModel
                                    .GetEnclosingSymbol(assignment.SpanStart)
                                    ?.ContainingType
                                default: default(INamedTypeSymbol?)
                            }
                            if receiverType != nil && DerivesFromOrEquals(receiverType, definition) {
                                var member ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
                                if member == nil {
                                    let operation IOperation? = this.context.SemanticModel.GetOperation(assignment.Left)
                                    if operation is IFieldReferenceOperation field {
                                        member = field.Field
                                    } else if operation is IPropertyReferenceOperation property {
                                        member = property.Property
                                    } else if operation is IEventReferenceOperation eventRef {
                                        member = eventRef.Event
                                    }
                                }
                                if member != nil &&
                                    this.GetProjectedMember(openDefinitionBase, member) is {} openMember {
                                    let openMemberType ITypeSymbol? = switch openMember {
                                        case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                                            field,
                                            RawRoslynTypeReason.OverloadResolution
                                        )
                                        case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                                            property,
                                            RawRoslynTypeReason.OverloadResolution
                                        )
                                        case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                                            ev,
                                            RawRoslynTypeReason.OverloadResolution
                                        )
                                        default: default(ITypeSymbol?)
                                    }
                                    if openMemberType != nil {
                                        this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(assignment)
                                        RecordWidenedBaseArguments(assignment.Right, openMemberType)
                                    }
                                }
                            }
                        } else if node is ConstructorInitializerSyntax ctorInit &&
                            ctorInit.ThisOrBaseKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.BaseKeyword) &&
                            ctorInit.Parent is Microsoft
                                .CodeAnalysis
                                .CSharp
                                .Syntax
                                .ConstructorDeclarationSyntax ctorDecl &&
                            this.context.GetDeclaredSymbol(ctorDecl) is IMethodSymbol ctorSymbol &&
                            SymbolEqualityComparer.Default.Equals(
                                ctorSymbol.ContainingType?.OriginalDefinition,
                                definition
                            ) &&
                            this.context.GetSymbolInfo(ctorInit).Symbol is IMethodSymbol baseCtor &&
                            this.GetProjectedMember(openDefinitionBase, baseCtor) is IMethodSymbol openBaseCtor {
                            this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(ctorInit)
                            for argument in ctorInit.ArgumentList.Arguments {
                                let parameter IParameterSymbol? = this.GetArgumentParameter(argument, baseCtor)
                                if parameter == nil || parameter.Ordinal >= openBaseCtor.Parameters.Length {
                                    continue
                                }
                                var parameterType = TranslationContext.GetRawCSharpParameterType(
                                    openBaseCtor.Parameters[parameter.Ordinal],
                                    RawRoslynTypeReason.OverloadResolution
                                )
                                if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                                    parameterType = switch parameterType {
                                        case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                        case INamedTypeSymbol{
                                            TypeArguments: {Length: 1}
                                        } paramsCollection: paramsCollection.TypeArguments[0]
                                        default: parameterType
                                    }
                                }
                                RecordWidenedBaseArguments(argument.Expression, parameterType)
                            }
                        } else if node is PrimaryConstructorBaseTypeSyntax primaryBase &&
                            primaryBase.Parent?.Parent is TypeDeclarationSyntax typeDecl &&
                            this.context.GetDeclaredSymbol(typeDecl) is INamedTypeSymbol primaryOwner &&
                            SymbolEqualityComparer.Default.Equals(primaryOwner.OriginalDefinition, definition) &&
                            this.context.GetSymbolInfo(primaryBase).Symbol is IMethodSymbol primaryBaseCtor &&
                            this.GetProjectedMember(
                                openDefinitionBase,
                                primaryBaseCtor
                            ) is IMethodSymbol openPrimaryBaseCtor {
                            this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(primaryBase)
                            for argument in primaryBase.ArgumentList.Arguments {
                                let parameter IParameterSymbol? = this.GetArgumentParameter(argument, primaryBaseCtor)
                                if parameter == nil || parameter.Ordinal >= openPrimaryBaseCtor.Parameters.Length {
                                    continue
                                }
                                var parameterType = TranslationContext.GetRawCSharpParameterType(
                                    openPrimaryBaseCtor.Parameters[parameter.Ordinal],
                                    RawRoslynTypeReason.OverloadResolution
                                )
                                if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                                    parameterType = switch parameterType {
                                        case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                        case INamedTypeSymbol{
                                            TypeArguments: {Length: 1}
                                        } paramsCollection: paramsCollection.TypeArguments[0]
                                        default: parameterType
                                    }
                                }
                                RecordWidenedBaseArguments(argument.Expression, parameterType)
                            }
                        }
                    }
                } finally {
                    this.state.CurrentBodyScope = previousBodyScope
                    for speculativeCall in speculativeCalls {
                        this.state.ManagedReferenceArrayProjectedCallsInProgress.Remove(speculativeCall)
                    }
                }
                let DiscardSpeculativeProjections = func() {
                    for speculativeCall in speculativeCalls {
                        this.DiscardDependentManagedReferenceArrayProjections(speculativeCall)
                    }
                    ResetSpeculativeCaches()
                }
                if (conflictingParameter != nil && conflictInvolvesManagedReference) ||
                    blockedParameter != nil ||
                    !projectedContainingArguments.HasAnyValue {
                    DiscardSpeculativeProjections()
                    index.ReplacementsByType[definition] = nil
                    return nil
                }
                let replacements = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
                for var i = 0; i < projectedContainingArguments.Length; i++ {
                    if projectedContainingArguments.HasValue(i) {
                        replacements.Add(containingTypeParameters[i], projectedContainingArguments.GetValue(i))
                    }
                }
                if this.OverrideUsesReplacedTypeParameter(definition, openDefinitionBase, replacements, index) ||
                    !this.ConstructedNamedTypeSatisfiesConstraints(
                        this.ProjectNamedTypeWithReplacements(definitionBase, replacements)
                    ) {
                    DiscardSpeculativeProjections()
                    index.ReplacementsByType[definition] = nil
                    return nil
                }
                ResetSpeculativeCaches()
                index.ReplacementsByType[definition] = replacements
                try {
                    for (owner, consumer) in memberConsumers {
                        using let _ = this.context.UseSemanticModelFor(consumer.SyntaxTree, owner)
                        this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(consumer)
                        if !this.MemberConsumerMatchesProjectedBase(
                            consumer,
                            definition,
                            definitionBase,
                            replacements
                        ) {
                            DiscardSpeculativeProjections()
                            index.ReplacementsByType[definition] = nil
                            return nil
                        }
                    }
                    if index.ConversionsByCandidate.TryGetValue(definition, out var conversions) {
                        for (owner, expression) in conversions {
                            using let _ = this.context.UseSemanticModelFor(expression.SyntaxTree, owner)
                            this.state.CurrentBodyScope = GetEnclosingProjectionBodyScope(expression)
                            if !this.ExpressionFitsProjectedBaseDestination(
                                expression,
                                definition,
                                definitionBase,
                                replacements
                            ) {
                                DiscardSpeculativeProjections()
                                index.ReplacementsByType[definition] = nil
                                return nil
                            }
                        }
                    }
                    if index.GenericInstantiationsByCandidate.TryGetValue(definition, out var instantiations) {
                        for (owner, instantiationTree, typeParameters, typeArguments) in instantiations {
                            using let _ = this.context.UseSemanticModelFor(instantiationTree, owner)
                            if !this.GenericInstantiationMatchesProjectedBase(
                                typeParameters,
                                typeArguments,
                                definition
                            ) {
                                DiscardSpeculativeProjections()
                                index.ReplacementsByType[definition] = nil
                                return nil
                            }
                        }
                    }
                } finally {
                    this.state.CurrentBodyScope = previousBodyScope
                    ResetSpeculativeCaches()
                }
                return if typeSymbol.BaseType == nil {
                    default(INamedTypeSymbol?)
                } else {
                    this.ResolveProjectedBaseForType(typeSymbol, definition, replacements)
                }
            } finally {
                this.effectiveTypes.RemoveProjectedBaseTypeInProgress(definition)
            }
        }

        private func MemberConsumerMatchesProjectedBase(
            node Microsoft.CodeAnalysis.SyntaxNode,
            definition INamedTypeSymbol,
            definitionBase INamedTypeSymbol,
            replacements IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]
        ) bool {
            let GetReceiverOwnerType = func(
                receiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
            ) INamedTypeSymbol? {
                return this.GetReceiverOwnerType(receiver)
            }
            if node is InvocationExpressionSyntax invocation &&
                this.context.GetSymbolInfo(invocation).Symbol is IMethodSymbol invokedMethod &&
                invokedMethod.ContainingType != nil {
                let receiverType INamedTypeSymbol? = if invocation.Expression is MemberAccessExpressionSyntax memberAccess {
                    GetReceiverOwnerType(memberAccess.Expression)
                } else if invocation.Expression is MemberBindingExpressionSyntax memberBinding {
                    GetReceiverOwnerType(this.GetConditionalBindingReceiver(memberBinding))
                } else if invocation.Expression is SimpleNameSyntax && !invokedMethod.IsStatic {
                    this.context.SemanticModel.GetEnclosingSymbol(invocation.SpanStart)?.ContainingType
                } else {
                    default(INamedTypeSymbol?)
                }
                if receiverType == nil ||
                    !DerivesFromOrEquals(receiverType, definition) ||
                    this.GetProjectedMember(definitionBase, invokedMethod) == nil {
                    return true
                }
                let projectedBase = this.ResolveProjectedBaseForType(receiverType, definition, replacements)
                if projectedBase == nil ||
                    this.GetProjectedMember(projectedBase, invokedMethod) is not IMethodSymbol projectedMember {
                    return false
                }
                var effectiveMember IMethodSymbol = projectedMember
                if invokedMethod.IsGenericMethod {
                    if this.ConstructProjectedGenericMethod(
                        invocation,
                        invokedMethod,
                        projectedMember
                    ) is not{} constructedMember {
                        return false
                    }
                    effectiveMember = constructedMember
                }
                return this.ArgumentsMatchProjectedBaseMethod(
                    invocation,
                    invocation.ArgumentList.Arguments,
                    effectiveMember,
                    definitionBase.OriginalDefinition,
                    replacements
                ) &&
                    this.ProjectedValueFitsConsumerDestination(
                        invocation,
                        TranslationContext.GetRawCSharpReturnType(
                            invokedMethod,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        TranslationContext.GetRawCSharpReturnType(
                            effectiveMember,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
            }
            if node is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax memberRefExpr &&
                (
                    node is MemberAccessExpressionSyntax ||
                        node is MemberBindingExpressionSyntax ||
                        node is IdentifierNameSyntax
                ) &&
                !(
                    node.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax parentAssignment &&
                        parentAssignment.Left == node
                ) &&
                this.context.GetSymbolInfo(node).Symbol is {} memberRefSymbol &&
                !(
                    memberRefSymbol is IMethodSymbol &&
                        node.Parent is InvocationExpressionSyntax parentInvocation &&
                        parentInvocation.Expression == node
                ) &&
                memberRefSymbol.ContainingType != nil {
                let receiverType INamedTypeSymbol? = if node is MemberAccessExpressionSyntax memberRefAccess {
                    GetReceiverOwnerType(memberRefAccess.Expression)
                } else if node is MemberBindingExpressionSyntax memberRefBinding {
                    GetReceiverOwnerType(this.GetConditionalBindingReceiver(memberRefBinding))
                } else if this.GetPatternMemberReceiverType(node) is {} patternReceiverType {
                    patternReceiverType
                } else if !memberRefSymbol.IsStatic {
                    this.context.SemanticModel.GetEnclosingSymbol(node.SpanStart)?.ContainingType
                } else {
                    default(INamedTypeSymbol?)
                }
                if receiverType == nil ||
                    !DerivesFromOrEquals(receiverType, definition) ||
                    this.GetProjectedMember(definitionBase, memberRefSymbol) == nil {
                    return true
                }
                let projectedBase = this.ResolveProjectedBaseForType(receiverType, definition, replacements)
                if projectedBase == nil ||
                    this.GetProjectedMember(projectedBase, memberRefSymbol) is not{} projectedMemberRef {
                    return false
                }
                if memberRefSymbol is IMethodSymbol methodGroupSymbol &&
                    projectedMemberRef is IMethodSymbol projectedMethodGroup {
                    var effectiveMethodGroup IMethodSymbol = projectedMethodGroup
                    if methodGroupSymbol.IsGenericMethod {
                        effectiveMethodGroup = projectedMethodGroup.ConstructedFrom.Construct(
                            methodGroupSymbol.TypeArguments.ToArray()
                        )
                        if !this.ConstructedMethodSatisfiesConstraints(effectiveMethodGroup) {
                            return false
                        }
                    }
                    if GetDelegateInvokeMethod(
                        this.GetProjectedMethodGroupDestinationType(memberRefExpr)
                    ) is {} invokeMethod &&
                        !this.MethodGroupMatchesProjectedDelegate(
                            methodGroupSymbol,
                            effectiveMethodGroup,
                            invokeMethod,
                            projectedBase
                        ) {
                        return false
                    }
                    return true
                }
                let originalMemberType ITypeSymbol? = switch memberRefSymbol {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                let projectedMemberType ITypeSymbol? = switch projectedMemberRef {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                return this.ProjectedValueFitsConsumerDestination(
                    memberRefExpr,
                    originalMemberType,
                    projectedMemberType
                )
            }
            if node is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax elementAccessExpr &&
                (node is ElementAccessExpressionSyntax || node is ElementBindingExpressionSyntax) &&
                this.context.GetSymbolInfo(elementAccessExpr).Symbol is IPropertySymbol indexerSymbol {
                let elementReceiver = if node is ElementAccessExpressionSyntax elementAccessRead {
                    elementAccessRead.Expression
                } else {
                    this.GetConditionalBindingReceiver(node)
                }
                let elementArguments = if node is ElementAccessExpressionSyntax elementArgsRead {
                    elementArgsRead.ArgumentList.Arguments
                } else {
                    (node as ElementBindingExpressionSyntax)!!.ArgumentList.Arguments
                }
                let receiverType INamedTypeSymbol? = GetReceiverOwnerType(elementReceiver)
                if receiverType == nil ||
                    !DerivesFromOrEquals(receiverType, definition) ||
                    this.GetProjectedMember(definitionBase, indexerSymbol) == nil {
                    return true
                }
                let projectedBase = this.ResolveProjectedBaseForType(receiverType, definition, replacements)
                if projectedBase == nil ||
                    this.GetProjectedMember(projectedBase, indexerSymbol) is not IPropertySymbol projectedIndexer {
                    return false
                }
                for argument in elementArguments {
                    let parameter = this.GetIndexerArgumentParameter(argument, indexerSymbol)
                    if parameter == nil || parameter.Ordinal >= projectedIndexer.Parameters.Length {
                        continue
                    }
                    let parameterType = this.ResolveIndexerArgumentTargetType(
                        argument,
                        parameter,
                        projectedIndexer.Parameters[parameter.Ordinal]
                    )
                    if !this.ValueFitsProjectedBaseTarget(argument.Expression, parameterType) {
                        return false
                    }
                }
                if elementAccessExpr.Parent is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .AssignmentExpressionSyntax elementAssign &&
                    elementAssign.Left == elementAccessExpr {
                    return true
                }
                return this.ProjectedValueFitsConsumerDestination(
                    elementAccessExpr,
                    TranslationContext.GetRawCSharpPropertyType(indexerSymbol, RawRoslynTypeReason.OverloadResolution),
                    TranslationContext.GetRawCSharpPropertyType(
                        projectedIndexer,
                        RawRoslynTypeReason.OverloadResolution
                    )
                )
            }
            if node is CommonForEachStatementSyntax forEach {
                let receiverType INamedTypeSymbol? = GetReceiverOwnerType(forEach.Expression)
                if receiverType == nil || !DerivesFromOrEquals(receiverType, definition) {
                    return true
                }
                let projectedBase = this.ResolveProjectedBaseForType(receiverType, definition, replacements)
                return projectedBase != nil && this.ForEachMatchesProjectedCollection(forEach, projectedBase)
            }
            if node is ConstructorInitializerSyntax ctorInit &&
                ctorInit.ThisOrBaseKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.BaseKeyword) &&
                ctorInit.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ConstructorDeclarationSyntax ctorDecl &&
                this.context.GetDeclaredSymbol(ctorDecl) is IMethodSymbol ctorSymbol &&
                ctorSymbol.ContainingType is {} ownerType &&
                SymbolEqualityComparer.Default.Equals(ownerType.OriginalDefinition, definition) &&
                this.context.GetSymbolInfo(ctorInit).Symbol is IMethodSymbol baseCtor {
                let projectedBase = this.ResolveProjectedBaseForType(ownerType, definition, replacements)
                if projectedBase == nil ||
                    this.GetProjectedMember(projectedBase, baseCtor) is not IMethodSymbol projectedBaseCtor {
                    return false
                }
                return this.ArgumentsMatchProjectedBaseMethod(
                    ctorInit,
                    ctorInit.ArgumentList.Arguments,
                    projectedBaseCtor,
                    definitionBase.OriginalDefinition,
                    replacements
                )
            }
            if node is PrimaryConstructorBaseTypeSyntax primaryBase &&
                primaryBase.Parent?.Parent is TypeDeclarationSyntax typeDecl &&
                this.context.GetDeclaredSymbol(typeDecl) is INamedTypeSymbol primaryOwner &&
                SymbolEqualityComparer.Default.Equals(primaryOwner.OriginalDefinition, definition) &&
                this.context.GetSymbolInfo(primaryBase).Symbol is IMethodSymbol primaryBaseCtor {
                let projectedBase = this.ResolveProjectedBaseForType(primaryOwner, definition, replacements)
                if projectedBase == nil ||
                    this.GetProjectedMember(
                        projectedBase,
                        primaryBaseCtor
                    ) is not IMethodSymbol projectedPrimaryBaseCtor {
                    return false
                }
                return this.ArgumentsMatchProjectedBaseMethod(
                    primaryBase,
                    primaryBase.ArgumentList.Arguments,
                    projectedPrimaryBaseCtor,
                    definitionBase.OriginalDefinition,
                    replacements
                )
            }
            if node is BaseObjectCreationExpressionSyntax{Initializer: {} initializer} creation &&
                this.context.GetRawCSharpExpressionType(
                    creation,
                    RawRoslynTypeReason.OverloadResolution
                ) is INamedTypeSymbol createdType &&
                DerivesFromOrEquals(createdType, definition) {
                let projectedBase = this.ResolveProjectedBaseForType(createdType, definition, replacements)
                return projectedBase != nil && this.InitializerMatchesProjectedBase(initializer, projectedBase)
            }
            if node is CollectionExpressionSyntax collection &&
                (
                    this.context.GetRawCSharpConvertedType(collection, RawRoslynTypeReason.OverloadResolution) ??
                        this.context.GetRawCSharpExpressionType(collection, RawRoslynTypeReason.OverloadResolution)
                ) is INamedTypeSymbol collectionTarget &&
                DerivesFromOrEquals(collectionTarget, definition) {
                let projectedBase = this.ResolveProjectedBaseForType(collectionTarget, definition, replacements)
                return projectedBase != nil && this.CollectionExpressionMatchesProjectedBase(collection, projectedBase)
            }
            if node is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                (
                    assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) ||
                        assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceAssignmentExpression) ||
                        assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddAssignmentExpression) ||
                        assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SubtractAssignmentExpression)
                ) {
                let receiverType INamedTypeSymbol? = switch assignment.Left {
                    case memberLeft is MemberAccessExpressionSyntax: GetReceiverOwnerType(memberLeft.Expression)
                    case memberBindLeft is MemberBindingExpressionSyntax: GetReceiverOwnerType(
                        this.GetConditionalBindingReceiver(memberBindLeft)
                    )
                    case elementLeft is ElementAccessExpressionSyntax: GetReceiverOwnerType(elementLeft.Expression)
                    case elementBindLeft is ElementBindingExpressionSyntax: GetReceiverOwnerType(
                        this.GetConditionalBindingReceiver(elementBindLeft)
                    )
                    case IdentifierNameSyntax: this
                        .context
                        .SemanticModel
                        .GetEnclosingSymbol(assignment.SpanStart)
                        ?.ContainingType
                    default: default(INamedTypeSymbol?)
                }
                if receiverType == nil || !DerivesFromOrEquals(receiverType, definition) {
                    return true
                }
                var member ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
                if member == nil {
                    let operation IOperation? = this.context.SemanticModel.GetOperation(assignment.Left)
                    if operation is IFieldReferenceOperation field {
                        member = field.Field
                    } else if operation is IPropertyReferenceOperation property {
                        member = property.Property
                    } else if operation is IEventReferenceOperation eventRef {
                        member = eventRef.Event
                    }
                }
                if member == nil || this.GetProjectedMember(definitionBase, member) == nil {
                    return true
                }
                let projectedBase = this.ResolveProjectedBaseForType(receiverType, definition, replacements)
                if projectedBase == nil || this.GetProjectedMember(projectedBase, member) is not{} projectedMember {
                    return false
                }
                let originalMemberType ITypeSymbol? = switch member {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                        ev,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                let projectedMemberType ITypeSymbol? = switch projectedMember {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                        ev,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                if projectedMemberType != nil &&
                    !this.ValueFitsProjectedBaseTarget(assignment.Right, projectedMemberType) {
                    return false
                }
                if (
                    assignment.Left is ElementAccessExpressionSyntax ||
                        assignment.Left is ElementBindingExpressionSyntax
                ) &&
                    projectedMember is IPropertySymbol indexerProperty {
                    let boundIndexer = (member as IPropertySymbol) ?? indexerProperty
                    let elementArguments = if assignment.Left is ElementAccessExpressionSyntax elementAccess {
                        elementAccess.ArgumentList.Arguments
                    } else {
                        (assignment.Left as ElementBindingExpressionSyntax)!!.ArgumentList.Arguments
                    }
                    for argument in elementArguments {
                        let parameter = this.GetIndexerArgumentParameter(argument, boundIndexer)
                        if parameter == nil || parameter.Ordinal >= indexerProperty.Parameters.Length {
                            continue
                        }
                        let parameterType = this.ResolveIndexerArgumentTargetType(
                            argument,
                            parameter,
                            indexerProperty.Parameters[parameter.Ordinal]
                        )
                        if !this.ValueFitsProjectedBaseTarget(argument.Expression, parameterType) {
                            return false
                        }
                    }
                }
                return assignment.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionStatementSyntax ||
                    assignment.Parent is InitializerExpressionSyntax ||
                    this.ProjectedValueFitsConsumerDestination(assignment, originalMemberType, projectedMemberType)
            }
            return true
        }

        private func ProjectedValueFitsConsumerDestination(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            originalType ITypeSymbol?,
            projectedType ITypeSymbol?
        ) bool {
            if originalType == nil ||
                projectedType == nil ||
                SymbolEqualityComparer.IncludeNullability.Equals(originalType, projectedType) {
                return true
            }
            var targetExpression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax = expression
            var originalType = originalType
            var projectedType = projectedType
            while targetExpression.Parent is ConditionalAccessExpressionSyntax parentConditional &&
                parentConditional.WhenNotNull == targetExpression {
                targetExpression = parentConditional
                originalType = this.LiftConditionalAccessProjectedType(originalType)
                projectedType = this.LiftConditionalAccessProjectedType(projectedType)
            }
            var directParent Microsoft.CodeAnalysis.SyntaxNode? = targetExpression
            while directParent!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                directParent = directParent!!.Parent
            }
            if directParent!!.Parent is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression) &&
                suppression.Operand == directParent {
                return this.ProjectedValueFitsConsumerDestination(
                    suppression,
                    NullabilityImportAdapter.WithDeclaredNonNull(originalType),
                    NullabilityImportAdapter.WithDeclaredNonNull(projectedType)
                )
            }
            if directParent!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.AwaitExpressionSyntax outerAwait &&
                outerAwait.Expression == directParent {
                let originalAwaitResult ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    outerAwait,
                    RawRoslynTypeReason.OverloadResolution
                )
                var projectedAwaitResult ITypeSymbol? = nil
                if projectedType is INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} projectedTask &&
                    (projectedTask.Name is "Task" or "ValueTask") &&
                    projectedTask.ContainingNamespace?.ToDisplayString() == "System.Threading.Tasks" {
                    projectedAwaitResult = GetEffectiveTypeArgument(projectedTask, 0)
                } else if projectedType is INamedTypeSymbol projectedAwaitable &&
                    this
                        .context
                        .SemanticModel
                        .GetAwaitExpressionInfo(outerAwait) is {
                            GetAwaiterMethod: {} getAwaiter,
                            GetResultMethod: {} getResult
                        } &&
                    this.GetProjectedMember(projectedAwaitable, getAwaiter) is IMethodSymbol projectedGetAwaiter &&
                    TranslationContext.GetRawCSharpReturnType(
                        projectedGetAwaiter,
                        RawRoslynTypeReason.OverloadResolution
                    ) is INamedTypeSymbol projectedAwaiter &&
                    this.GetProjectedMember(projectedAwaiter, getResult) is IMethodSymbol projectedGetResult {
                    projectedAwaitResult = this.SubstituteProjectedContainingTypeParameter(
                        projectedAwaitable,
                        TranslationContext.GetRawCSharpReturnType(
                            projectedGetResult,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
                }
                return this.ProjectedValueFitsConsumerDestination(outerAwait, originalAwaitResult, projectedAwaitResult)
            }
            if directParent!!.Parent is InvocationExpressionSyntax delegateCall &&
                delegateCall.Expression == directParent {
                let originalInvoke = GetDelegateInvokeMethod(originalType)
                let projectedInvoke = GetDelegateInvokeMethod(projectedType)
                if projectedInvoke == nil {
                    return true
                }
                if !this.ProjectedCallableResultsMatch(delegateCall, projectedInvoke, out _) ||
                    !this.ProjectedByRefArgumentsMatch(delegateCall, projectedInvoke, out _) {
                    return false
                }
                for argument in delegateCall.ArgumentList.Arguments {
                    let parameter IParameterSymbol? = this.GetArgumentParameter(argument, projectedInvoke)
                    if parameter == nil ||
                        parameter.RefKind == RefKind.Ref ||
                        parameter.RefKind == RefKind.Out ||
                        parameter.Ordinal >= projectedInvoke.Parameters.Length {
                        continue
                    }
                    var parameterType = TranslationContext.GetRawCSharpParameterType(
                        projectedInvoke.Parameters[parameter.Ordinal],
                        RawRoslynTypeReason.OverloadResolution
                    )
                    if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                        parameterType = switch parameterType {
                            case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                            case INamedTypeSymbol{
                                TypeArguments: {Length: 1}
                            } paramsCollection: paramsCollection.TypeArguments[0]
                            default: parameterType
                        }
                    }
                    if originalInvoke != nil &&
                        parameter.Ordinal < originalInvoke.Parameters.Length &&
                        SymbolEqualityComparer.IncludeNullability.Equals(
                            TranslationContext.GetRawCSharpParameterType(
                                originalInvoke.Parameters[parameter.Ordinal],
                                RawRoslynTypeReason.OverloadResolution
                            ),
                            parameterType
                        ) {
                        continue
                    }
                    if !this.ValueFitsProjectedBaseTarget(argument.Expression, parameterType) {
                        return false
                    }
                }
                return this.ProjectedValueFitsConsumerDestination(
                    delegateCall,
                    TranslationContext.GetRawCSharpSymbolType(originalInvoke, RawRoslynTypeReason.OverloadResolution),
                    TranslationContext.GetRawCSharpReturnType(projectedInvoke, RawRoslynTypeReason.OverloadResolution)
                )
            }
            if directParent!!.Parent is NameColonSyntax{Parent: SubpatternSyntax nameColonSub} {
                return this.PatternMatchesProjectedInput(nameColonSub.Pattern, originalType, projectedType)
            }
            if directParent!!.Parent is BaseExpressionColonSyntax{Parent: SubpatternSyntax exprColonSub} {
                return this.PatternMatchesProjectedInput(exprColonSub.Pattern, originalType, projectedType)
            }
            if directParent!!.Parent is IsPatternExpressionSyntax outerIsPattern &&
                outerIsPattern.Expression == directParent {
                return this.PatternMatchesProjectedInput(outerIsPattern.Pattern, originalType, projectedType)
            }
            if directParent!!.Parent is Microsoft
                .CodeAnalysis
                .CSharp
                .Syntax
                .SwitchStatementSyntax outerSwitchStatement &&
                outerSwitchStatement.Expression == directParent {
                for section in outerSwitchStatement.Sections {
                    for label in section.Labels {
                        if label is CasePatternSwitchLabelSyntax patternLabel &&
                            !this.PatternMatchesProjectedInput(patternLabel.Pattern, originalType, projectedType) {
                            return false
                        }
                        if label is CaseSwitchLabelSyntax constantLabel &&
                            !this.ValueFitsProjectedBaseTarget(constantLabel.Value, projectedType) {
                            return false
                        }
                    }
                }
                return true
            }
            if directParent!!.Parent is Microsoft
                .CodeAnalysis
                .CSharp
                .Syntax
                .SwitchExpressionSyntax governingSwitchExpression &&
                governingSwitchExpression.GoverningExpression == directParent {
                for arm in governingSwitchExpression.Arms {
                    if !this.PatternMatchesProjectedInput(arm.Pattern, originalType, projectedType) {
                        return false
                    }
                }
                return true
            }
            if directParent!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.BinaryExpressionSyntax coalesce &&
                coalesce.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceExpression) {
                let otherArm = if coalesce.Left == directParent { coalesce.Right } else { coalesce.Left }
                let effectiveOther ITypeSymbol? = this
                    .effectiveTypes
                    .GetExpressionType(otherArm)
                    .StructuralEffectiveRoslynType
                let projectedCoalesceType ITypeSymbol = if coalesce.Left == directParent && effectiveOther != nil {
                    NullabilityImportAdapter.WithAnnotationFrom(projectedType, effectiveOther)
                } else {
                    projectedType
                }
                if effectiveOther != nil &&
                    !this.CompositeArmFitsProjectedDestination(
                        otherArm,
                        effectiveOther,
                        NullabilityImportAdapter.WithDeclaredNullable(projectedCoalesceType)
                    ) {
                    return false
                }
                let originalCoalesceType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    coalesce,
                    RawRoslynTypeReason.OverloadResolution
                ) ??
                    originalType
                return this.ProjectedValueFitsConsumerDestination(coalesce, originalCoalesceType, projectedCoalesceType)
            }
            if directParent!!.Parent is Microsoft
                .CodeAnalysis
                .CSharp
                .Syntax
                .ConditionalExpressionSyntax outerConditionalExpr &&
                (outerConditionalExpr.WhenTrue == directParent || outerConditionalExpr.WhenFalse == directParent) {
                let otherArm = if outerConditionalExpr.WhenTrue == directParent {
                    outerConditionalExpr.WhenFalse
                } else {
                    outerConditionalExpr.WhenTrue
                }
                let effectiveOther ITypeSymbol? = this
                    .effectiveTypes
                    .GetExpressionType(otherArm)
                    .StructuralEffectiveRoslynType
                let originalConditionalType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    outerConditionalExpr,
                    RawRoslynTypeReason.OverloadResolution
                ) ??
                    originalType
                let projectedConditionalType ITypeSymbol = if effectiveOther != nil &&
                    NullabilityImportAdapter.IsDeclaredNullable(effectiveOther) {
                    NullabilityImportAdapter.WithDeclaredNullable(projectedType)
                } else {
                    projectedType
                }
                if effectiveOther != nil &&
                    !this.CompositeArmFitsProjectedDestination(otherArm, effectiveOther, projectedConditionalType) {
                    return false
                }
                return this.ProjectedValueFitsConsumerDestination(
                    outerConditionalExpr,
                    originalConditionalType,
                    projectedConditionalType
                )
            }
            if directParent!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionArmSyntax outerSwitchArm &&
                outerSwitchArm.Expression == directParent &&
                outerSwitchArm.Parent is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .SwitchExpressionSyntax armSwitchExpression {
                var projectedSwitchType ITypeSymbol = projectedType
                for arm in armSwitchExpression.Arms {
                    if arm == outerSwitchArm {
                        continue
                    }
                    let effectiveArm ITypeSymbol? = this
                        .effectiveTypes
                        .GetExpressionType(arm.Expression)
                        .StructuralEffectiveRoslynType
                    if effectiveArm != nil && NullabilityImportAdapter.IsDeclaredNullable(effectiveArm) {
                        projectedSwitchType = NullabilityImportAdapter.WithDeclaredNullable(projectedSwitchType)
                    }
                    if effectiveArm != nil &&
                        !this.CompositeArmFitsProjectedDestination(arm.Expression, effectiveArm, projectedSwitchType) {
                        return false
                    }
                }
                let originalSwitchType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    armSwitchExpression,
                    RawRoslynTypeReason.OverloadResolution
                ) ??
                    originalType
                return this.ProjectedValueFitsConsumerDestination(
                    armSwitchExpression,
                    originalSwitchType,
                    projectedSwitchType
                )
            }
            if directParent!!.Parent is ArgumentSyntax refArgument &&
                (
                    refArgument.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.RefKeyword) ||
                        refArgument.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.OutKeyword) ||
                        refArgument.RefKindKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.InKeyword)
                ) {
                let parameter IParameterSymbol? = this.GetArgumentParameter(refArgument)
                return parameter == nil ||
                    SymbolEqualityComparer.IncludeNullability.Equals(
                        projectedType,
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                    )
            }
            if directParent!!.Parent is RefExpressionSyntax refExpression && refExpression.Expression == directParent {
                let refSink ISymbol? = this.ResolveValueSink(refExpression)
                let refDestinationType ITypeSymbol? = switch refSink {
                    case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                        local,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                        method,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case parameter is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                        parameter,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: this.context.GetRawCSharpConvertedType(
                        refExpression,
                        RawRoslynTypeReason.OverloadResolution
                    ) ??
                        this.context.GetRawCSharpExpressionType(refExpression, RawRoslynTypeReason.OverloadResolution)
                }
                return refDestinationType != nil &&
                    SymbolEqualityComparer.IncludeNullability.Equals(projectedType, refDestinationType)
            }
            if directParent!!.Parent is MemberAccessExpressionSyntax outerMemberAccess &&
                outerMemberAccess.Expression == directParent {
                return this.ProjectedReceiverMemberAccessFitsDestination(outerMemberAccess, originalType, projectedType)
            }
            if directParent!!.Parent is ElementAccessExpressionSyntax outerElementAccess &&
                outerElementAccess.Expression == directParent {
                return this.ProjectedReceiverElementAccessFitsDestination(
                    outerElementAccess,
                    originalType,
                    projectedType
                )
            }
            if directParent!!.Parent is ConditionalAccessExpressionSyntax outerConditional &&
                outerConditional.Expression == directParent {
                for descendant in outerConditional.WhenNotNull.DescendantNodesAndSelf() {
                    if descendant is MemberBindingExpressionSyntax outerMemberBinding &&
                        this.GetConditionalBindingReceiver(outerMemberBinding) == directParent &&
                        !this.ProjectedReceiverMemberAccessFitsDestination(
                            outerMemberBinding,
                            originalType,
                            projectedType
                        ) {
                        return false
                    }
                    if descendant is ElementBindingExpressionSyntax outerElementBinding &&
                        this.GetConditionalBindingReceiver(outerElementBinding) == directParent &&
                        !this.ProjectedReceiverElementAccessFitsDestination(
                            outerElementBinding,
                            originalType,
                            projectedType
                        ) {
                        return false
                    }
                }
                return true
            }
            if directParent!!.Parent is CommonForEachStatementSyntax outerForEach &&
                outerForEach.Expression == directParent {
                return this.ForEachMatchesProjectedCollection(outerForEach, projectedType)
            }
            if directParent!!.Parent is Microsoft
                .CodeAnalysis
                .CSharp
                .Syntax
                .AssignmentExpressionSyntax deconstructAssign &&
                deconstructAssign.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) &&
                deconstructAssign.Right == directParent &&
                (
                    deconstructAssign.Left is TupleExpressionSyntax ||
                        deconstructAssign.Left is DeclarationExpressionSyntax
                ) {
                if !this.DeconstructionTargetMatchesProjectedType(deconstructAssign.Left, originalType, projectedType) {
                    return false
                }
                return deconstructAssign.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionStatementSyntax ||
                    this.ProjectedValueFitsConsumerDestination(deconstructAssign, originalType, projectedType)
            }
            if CSharpTypeMapper.IsRecognizedManagedReferenceConsumerType(projectedType, this.context.Compilation) {
                return true
            }
            return this.ProjectedResultMatchesDestination(targetExpression, projectedType, out _)
        }

        private func DeconstructionTargetMatchesProjectedType(
            target Microsoft.CodeAnalysis.SyntaxNode,
            originalType ITypeSymbol?,
            projectedType ITypeSymbol?
        ) bool {
            if originalType == nil ||
                projectedType == nil ||
                SymbolEqualityComparer.IncludeNullability.Equals(originalType, projectedType) {
                return true
            }
            switch target {
                case tuple is TupleExpressionSyntax when originalType is INamedTypeSymbol{
                    IsTupleType: true
                } originalTuple &&
                    projectedType is INamedTypeSymbol{IsTupleType: true} projectedTuple &&
                    tuple.Arguments.Count == originalTuple.TupleElements.Length &&
                    tuple.Arguments.Count == projectedTuple.TupleElements.Length {
                    for var i = 0; i < tuple.Arguments.Count; i++ {
                        if !this.DeconstructionTargetMatchesProjectedType(
                            tuple.Arguments[i].Expression,
                            GetEffectiveTupleElementType(originalTuple, i),
                            GetEffectiveTupleElementType(projectedTuple, i)
                        ) {
                            return false
                        }
                    }
                    return true
                }
                case declaration is DeclarationExpressionSyntax {
                    if !declaration.Type.IsVar &&
                        this.context.GetRawCSharpExpressionType(
                            declaration.Type,
                            RawRoslynTypeReason.OverloadResolution
                        ) is {} declaredType &&
                        !this.ProjectionTypeFitsResultDestination(projectedType, declaredType) {
                        return false
                    }
                    return this.DeconstructionTargetMatchesProjectedType(
                        declaration.Designation,
                        originalType,
                        projectedType
                    )
                }
                case parenthesized is ParenthesizedVariableDesignationSyntax when originalType is INamedTypeSymbol{
                    IsTupleType: true
                } originalTuple &&
                    projectedType is INamedTypeSymbol{IsTupleType: true} projectedTuple &&
                    parenthesized.Variables.Count == originalTuple.TupleElements.Length &&
                    parenthesized.Variables.Count == projectedTuple.TupleElements.Length {
                    for var i = 0; i < parenthesized.Variables.Count; i++ {
                        if !this.DeconstructionTargetMatchesProjectedType(
                            parenthesized.Variables[i],
                            GetEffectiveTupleElementType(originalTuple, i),
                            GetEffectiveTupleElementType(projectedTuple, i)
                        ) {
                            return false
                        }
                    }
                    return true
                }
                case single is SingleVariableDesignationSyntax {
                    if this.context.GetDeclaredSymbol(single) is not ILocalSymbol local {
                        return true
                    }
                    if !IsImplicitlyTypedLocal(local) {
                        return this.ProjectionTypeFitsResultDestination(
                            projectedType,
                            TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.OverloadResolution)
                        )
                    }
                    let scope_ = this.state.CurrentBodyScope ??
                        single.Ancestors().OfType[MemberDeclarationSyntax]().FirstOrDefault() ??
                        single.SyntaxTree.GetRoot()
                    let hadPrevious = this.effectiveTypes.TryGetProjectedLocalType(local, out var previousType)
                    this.effectiveTypes.SetProjectedLocalType(local, projectedType)
                    try {
                        for use in scope_.DescendantNodes().OfType[IdentifierNameSyntax]() {
                            if !this.BindsTo(use, local) {
                                continue
                            }
                            if use.Parent is Microsoft
                                .CodeAnalysis
                                .CSharp
                                .Syntax
                                .AssignmentExpressionSyntax writeAssignment &&
                                writeAssignment.Left == use {
                                if !writeAssignment.IsKind(
                                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression
                                ) ||
                                    !this.ValueFitsProjectedBaseTarget(writeAssignment.Right, projectedType) {
                                    return false
                                }
                                continue
                            }
                            if !this.ProjectedValueFitsConsumerDestination(
                                use,
                                TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.OverloadResolution),
                                projectedType
                            ) {
                                return false
                            }
                        }
                        return true
                    } finally {
                        if hadPrevious {
                            this.effectiveTypes.SetProjectedLocalType(local, previousType)
                        } else {
                            this.effectiveTypes.RemoveProjectedLocalType(local)
                        }
                    }
                }
                case DiscardDesignationSyntax {
                    return true
                }
                case expr is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax {
                    if this.IsDeconstructionDiscard(expr) {
                        return true
                    }
                    let targetType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        expr,
                        RawRoslynTypeReason.OverloadResolution
                    ) ??
                        this.context.GetRawCSharpConvertedType(expr, RawRoslynTypeReason.OverloadResolution)
                    return targetType == nil || this.ProjectionTypeFitsResultDestination(projectedType, targetType)
                }
                default {
                    return true
                }
            }
        }

        private func ForEachMatchesProjectedCollection(
            forEach CommonForEachStatementSyntax,
            projectedCollectionType ITypeSymbol
        ) bool {
            let forEachInfo = this.context.SemanticModel.GetForEachStatementInfo(forEach)
            let originalElementType ITypeSymbol? = forEachInfo.ElementType
            var projectedElementType ITypeSymbol? = nil
            if projectedCollectionType is INamedTypeSymbol projectedNamed {
                if this.TryGetProjectedForEachEnumeratorElementType(
                    projectedNamed,
                    forEachInfo,
                    out var enumeratorElement,
                    out var enumeratorConflict
                ) {
                    projectedElementType = enumeratorElement
                } else if enumeratorConflict {
                    return false
                }
            }
            projectedElementType ??= this.GetProjectedEnumerableElementType(
                projectedCollectionType,
                forEach.AwaitKeyword.RawKind != 0
            )
            if originalElementType == nil ||
                projectedElementType == nil ||
                SymbolEqualityComparer.IncludeNullability.Equals(originalElementType, projectedElementType) {
                return true
            }
            if forEach is ForEachStatementSyntax typedForEach {
                let loopLocal = this.context.GetDeclaredSymbol(typedForEach) as ILocalSymbol
                let declaredBindingType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    typedForEach.Type,
                    RawRoslynTypeReason.OverloadResolution
                ) ??
                    TranslationContext.GetRawCSharpSymbolType(loopLocal, RawRoslynTypeReason.OverloadResolution)
                let projectedBindingType ITypeSymbol? = this.GetProjectedBindingType(
                    projectedElementType,
                    declaredBindingType,
                    forEachInfo.ElementConversion
                )
                if !typedForEach.Type.IsVar && !forEachInfo.ElementConversion.IsIdentity {
                    if projectedBindingType == nil ||
                        !this.ProjectionTypeFitsCompositeDestination(projectedElementType, projectedBindingType) {
                        return false
                    }
                }
                let effectiveBindingType ITypeSymbol? = projectedBindingType ?? declaredBindingType
                if loopLocal == nil || effectiveBindingType == nil {
                    return true
                }
                let hadPreviousLocal = this.effectiveTypes.TryGetProjectedLocalType(
                    loopLocal,
                    out var previousLocalType
                )
                this.effectiveTypes.SetProjectedLocalType(loopLocal, effectiveBindingType)
                try {
                    for use in typedForEach.Statement.DescendantNodes().OfType[IdentifierNameSyntax]() {
                        if !this.BindsTo(use, loopLocal) {
                            continue
                        }
                        if !this.ProjectedValueFitsConsumerDestination(
                            use,
                            TranslationContext.GetRawCSharpLocalType(loopLocal, RawRoslynTypeReason.OverloadResolution),
                            effectiveBindingType
                        ) {
                            return false
                        }
                    }
                    return true
                } finally {
                    if hadPreviousLocal {
                        this.effectiveTypes.SetProjectedLocalType(loopLocal, previousLocalType)
                    } else {
                        this.effectiveTypes.RemoveProjectedLocalType(loopLocal)
                    }
                }
            }
            if forEach is ForEachVariableStatementSyntax variableForEach {
                let nullableBindings = List[ISymbol]()
                let projectedBindings = List[ILocalSymbol]()
                this.CollectProjectedForEachVariableBindings(
                    variableForEach.Variable,
                    projectedElementType,
                    originalElementType,
                    nullableBindings,
                    projectedBindings
                )
                try {
                    for boundLocal in projectedBindings {
                        let boundProjectedType ITypeSymbol? = if this.effectiveTypes.TryGetProjectedLocalType(
                            boundLocal,
                            out var recordedProjected
                        ) {
                            recordedProjected
                        } else {
                            nil
                        }
                        for use in variableForEach.Statement.DescendantNodes().OfType[IdentifierNameSyntax]() {
                            if !this.BindsTo(use, boundLocal) {
                                continue
                            }
                            if !this.ProjectedValueFitsConsumerDestination(
                                use,
                                TranslationContext.GetRawCSharpLocalType(
                                    boundLocal,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                boundProjectedType
                            ) {
                                return false
                            }
                        }
                    }
                    return true
                } finally {
                    for binding in nullableBindings {
                        this.state.NullableForEachBindings.Remove(binding)
                    }
                    for binding in projectedBindings {
                        this.effectiveTypes.RemoveProjectedLocalType(binding)
                    }
                }
            }
            return true
        }

        private func MethodGroupMatchesProjectedDelegate(
            originalMethod IMethodSymbol,
            projectedMethod IMethodSymbol,
            invokeMethod IMethodSymbol,
            projectedOwner INamedTypeSymbol? = nil
        ) bool {
            let projectedReturnType ITypeSymbol? = if projectedOwner == nil {
                TranslationContext.GetRawCSharpReturnType(projectedMethod, RawRoslynTypeReason.OverloadResolution)
            } else {
                this.SubstituteProjectedContainingTypeParameter(
                    projectedOwner,
                    TranslationContext.GetRawCSharpReturnType(projectedMethod, RawRoslynTypeReason.OverloadResolution)
                )
            }
            if !projectedMethod.ReturnsVoid &&
                projectedReturnType != nil &&
                (
                    !SymbolEqualityComparer.IncludeNullability.Equals(
                        TranslationContext.GetRawCSharpReturnType(
                            originalMethod,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        projectedReturnType
                    ) ||
                        CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            TranslationContext.GetRawCSharpReturnType(
                                invokeMethod,
                                RawRoslynTypeReason.OverloadResolution
                            ),
                            this.context.Compilation
                        )
                ) &&
                !SymbolEqualityComparer.IncludeNullability.Equals(
                    projectedReturnType,
                    TranslationContext.GetRawCSharpReturnType(invokeMethod, RawRoslynTypeReason.OverloadResolution)
                ) &&
                (
                    !IsReferenceVariantCompatible(
                        target: TranslationContext.GetRawCSharpReturnType(
                            invokeMethod,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        source: projectedReturnType
                    ) ||
                        !this.ProjectionTypeFitsCompositeDestination(
                            projectedReturnType,
                            TranslationContext.GetRawCSharpReturnType(
                                invokeMethod,
                                RawRoslynTypeReason.OverloadResolution
                            )
                        )
                ) {
                return false
            }
            for var i = 0;
                i < projectedMethod.Parameters.Length &&
                    i < originalMethod.Parameters.Length &&
                    i < invokeMethod.Parameters.Length;
                i++ {
                let originalParameter = originalMethod.Parameters[i]
                let projectedParameter = projectedMethod.Parameters[i]
                let invokeParameter = invokeMethod.Parameters[i]
                let projectedParameterType ITypeSymbol? = if projectedOwner == nil {
                    TranslationContext.GetRawCSharpParameterType(
                        projectedParameter,
                        RawRoslynTypeReason.OverloadResolution
                    )
                } else {
                    this.SubstituteProjectedContainingTypeParameter(
                        projectedOwner,
                        TranslationContext.GetRawCSharpParameterType(
                            projectedParameter,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
                }
                if projectedParameterType == nil ||
                    SymbolEqualityComparer.IncludeNullability.Equals(
                        projectedParameterType,
                        TranslationContext.GetRawCSharpParameterType(
                            invokeParameter,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    ) ||
                    (
                        SymbolEqualityComparer.IncludeNullability.Equals(
                            TranslationContext.GetRawCSharpParameterType(
                                originalParameter,
                                RawRoslynTypeReason.OverloadResolution
                            ),
                            projectedParameterType
                        ) &&
                            !CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                                TranslationContext.GetRawCSharpParameterType(
                                    invokeParameter,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                this.context.Compilation
                            )
                    ) {
                    continue
                }
                if projectedParameter.RefKind != RefKind.None ||
                    !IsReferenceVariantCompatible(
                        target: projectedParameterType,
                        source: TranslationContext.GetRawCSharpParameterType(
                            invokeParameter,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    ) ||
                    !this.ProjectionTypeFitsCompositeDestination(
                        TranslationContext.GetRawCSharpParameterType(
                            invokeParameter,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        projectedParameterType
                    ) {
                    return false
                }
            }
            return true
        }

        private func ResolveProjectedMethodGroup(
            methodGroupExpr Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            methodGroupSymbol IMethodSymbol,
            out projectedOwner INamedTypeSymbol?
        ) IMethodSymbol? {
            projectedOwner = switch methodGroupExpr {
                case memberAccess is MemberAccessExpressionSyntax: this.GetProjectedReceiverType(
                    memberAccess.Expression
                )
                case memberBinding is MemberBindingExpressionSyntax: this.GetProjectedReceiverType(
                    this.GetConditionalBindingReceiver(memberBinding)
                )
                default: if !methodGroupSymbol.IsStatic &&
                    this
                        .context
                        .SemanticModel
                        .GetEnclosingSymbol(methodGroupExpr.SpanStart)
                        ?.ContainingType is INamedTypeSymbol enclosingType &&
                    this.HasProjectedBaseType(enclosingType) {
                    enclosingType
                } else {
                    default(INamedTypeSymbol?)
                }
            }
            if projectedOwner == nil {
                return methodGroupSymbol
            }
            if this.GetProjectedMember(projectedOwner, methodGroupSymbol) is not IMethodSymbol projectedMethodGroup {
                return nil
            }
            var effectiveMethodGroup IMethodSymbol = projectedMethodGroup
            if methodGroupSymbol.IsGenericMethod {
                effectiveMethodGroup = projectedMethodGroup.ConstructedFrom.Construct(
                    methodGroupSymbol.TypeArguments.ToArray()
                )
                if !this.ConstructedMethodSatisfiesConstraints(effectiveMethodGroup) {
                    return nil
                }
            }
            return effectiveMethodGroup
        }

        private func GetProjectedMethodGroupDestinationType(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
        ) ITypeSymbol? {
            var current Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax = expression
            while true {
                if current.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax parenthesized {
                    current = parenthesized
                    continue
                }
                if current.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax conditional &&
                    (conditional.WhenTrue == current || conditional.WhenFalse == current) {
                    current = conditional
                    continue
                }
                if current.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionArmSyntax arm &&
                    arm.Expression == current &&
                    arm.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax switchExpression {
                    current = switchExpression
                    continue
                }
                break
            }
            if current.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                assignment.Right == current {
                var boundMember ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
                if boundMember == nil {
                    let operation IOperation? = this.context.SemanticModel.GetOperation(assignment.Left)
                    if operation is IFieldReferenceOperation field {
                        boundMember = field.Field
                    } else if operation is IPropertyReferenceOperation property {
                        boundMember = property.Property
                    } else if operation is IEventReferenceOperation eventRef {
                        boundMember = eventRef.Event
                    }
                }
                let leftOwner INamedTypeSymbol? = if assignment.Parent is InitializerExpressionSyntax initializer &&
                    initializer.Parent is BaseObjectCreationExpressionSyntax creation {
                    this.GetProjectedReceiverType(creation) ??
                        (
                            this.context.GetRawCSharpExpressionType(
                                creation,
                                RawRoslynTypeReason.OverloadResolution
                            ) as INamedTypeSymbol
                        )
                } else {
                    switch assignment.Left {
                        case leftMember is MemberAccessExpressionSyntax: this.GetProjectedReceiverType(
                            leftMember.Expression
                        )
                        case leftBinding is MemberBindingExpressionSyntax: this.GetProjectedReceiverType(
                            this.GetConditionalBindingReceiver(leftBinding)
                        )
                        case IdentifierNameSyntax: if this
                            .context
                            .SemanticModel
                            .GetEnclosingSymbol(assignment.Left.SpanStart)
                            ?.ContainingType is INamedTypeSymbol enclosingType &&
                            this.HasProjectedBaseType(enclosingType) {
                            enclosingType
                        } else {
                            default(INamedTypeSymbol?)
                        }
                        default: default(INamedTypeSymbol?)
                    }
                }
                if leftOwner != nil &&
                    boundMember != nil &&
                    this.GetProjectedMember(leftOwner, boundMember) is {} projectedLeftMember {
                    let rawLeftMemberType ITypeSymbol? = switch projectedLeftMember {
                        case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                            field,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                            property,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                            ev,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        default: default(ITypeSymbol?)
                    }
                    if this.SubstituteProjectedContainingTypeParameter(
                        leftOwner,
                        rawLeftMemberType
                    ) is {} projectedLeftMemberType {
                        return projectedLeftMemberType
                    }
                }
            }
            if current.Parent is ArgumentSyntax argument {
                if argument.Parent is BracketedArgumentListSyntax{
                    Parent: Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax elemAccess
                } &&
                    this.context.GetSymbolInfo(elemAccess).Symbol is IPropertySymbol indexerSymbol {
                    let elemReceiver = if elemAccess is ElementAccessExpressionSyntax ea {
                        ea.Expression
                    } else {
                        this.GetConditionalBindingReceiver(elemAccess)
                    }
                    if this.GetProjectedReceiverType(elemReceiver) is {} projElemOwner &&
                        this.GetProjectedMember(projElemOwner, indexerSymbol) is IPropertySymbol projIndexer &&
                        this.GetIndexerArgumentParameter(argument, indexerSymbol) is {} indexerParam &&
                        indexerParam.Ordinal < projIndexer.Parameters.Length {
                        return this.SubstituteProjectedContainingTypeParameter(
                            projElemOwner,
                            this.ResolveIndexerArgumentTargetType(
                                argument,
                                indexerParam,
                                projIndexer.Parameters[indexerParam.Ordinal]
                            )
                        )
                    }
                }
                if argument.Parent is ArgumentListSyntax{
                    Parent: Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax callExpr
                } &&
                    this.context.GetSymbolInfo(callExpr).Symbol is IMethodSymbol calledMethod {
                    let callReceiver = switch callExpr {
                        case InvocationExpressionSyntax{Expression: MemberAccessExpressionSyntax ma}: ma.Expression
                        case InvocationExpressionSyntax{
                            Expression: MemberBindingExpressionSyntax mb
                        }: this.GetConditionalBindingReceiver(mb)
                        default: default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
                    }
                    let projCallOwner INamedTypeSymbol? = if callReceiver != nil {
                        this.GetProjectedReceiverType(callReceiver)
                    } else if callExpr is BaseObjectCreationExpressionSyntax {
                        this.GetProjectedReceiverType(callExpr)
                    } else if !calledMethod.IsStatic &&
                        this
                            .context
                            .SemanticModel
                            .GetEnclosingSymbol(callExpr.SpanStart)
                            ?.ContainingType is INamedTypeSymbol enclosingCallOwner &&
                        this.HasProjectedBaseType(enclosingCallOwner) {
                        enclosingCallOwner
                    } else {
                        default(INamedTypeSymbol?)
                    }
                    var projCalledMethod IMethodSymbol? = nil
                    if projCallOwner != nil &&
                        this.GetProjectedMember(projCallOwner, calledMethod) is IMethodSymbol candidateMethod {
                        projCalledMethod = if calledMethod.IsGenericMethod &&
                            callExpr is InvocationExpressionSyntax callInvocation {
                            this.ConstructProjectedGenericMethod(callInvocation, calledMethod, candidateMethod) ??
                                candidateMethod
                        } else {
                            candidateMethod
                        }
                    } else if this.effectiveTypes.GetProjectedCallable(callExpr).ProjectedMethod is {} projectedCall {
                        projCalledMethod = projectedCall
                    }
                    if projCalledMethod != nil &&
                        this.GetArgumentParameter(argument, projCalledMethod) is {} callParam &&
                        callParam.Ordinal < projCalledMethod.Parameters.Length {
                        var paramType = TranslationContext.GetRawCSharpParameterType(
                            projCalledMethod.Parameters[callParam.Ordinal],
                            RawRoslynTypeReason.OverloadResolution
                        )
                        if this.TryGetExpandedParamsElementTarget(argument, callParam, out _, out _) {
                            paramType = switch paramType {
                                case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                case INamedTypeSymbol{
                                    TypeArguments: {Length: 1}
                                } paramsCollection: paramsCollection.TypeArguments[0]
                                default: paramType
                            }
                        }
                        return if projCallOwner == nil {
                            paramType
                        } else {
                            this.SubstituteProjectedContainingTypeParameter(projCallOwner, paramType)
                        }
                    }
                }
            }
            if this.ResolveValueSink(expression) is ILocalSymbol sinkLocal {
                if this.effectiveTypes.TryGetProjectedLocalType(sinkLocal, out var projectedLocalType) &&
                    projectedLocalType != nil {
                    return projectedLocalType
                }
                if IsImplicitlyTypedLocal(sinkLocal) && this.ValueDirectlyDefinesLocalStorage(expression, sinkLocal) {
                    return nil
                }
            }
            return this.context.GetRawCSharpConvertedType(expression, RawRoslynTypeReason.OverloadResolution)
        }

        private func ProjectedReceiverMemberAccessFitsDestination(
            memberNode Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            originalReceiverType ITypeSymbol?,
            projectedReceiverType ITypeSymbol
        ) bool {
            if projectedReceiverType is not INamedTypeSymbol projectedReceiverNamed {
                return true
            }
            if memberNode.Parent is InvocationExpressionSyntax outerInvocation &&
                outerInvocation.Expression == memberNode {
                if this.context.GetSymbolInfo(outerInvocation).Symbol is not IMethodSymbol invokedMethod {
                    return true
                }
                if invokedMethod.MethodKind == MethodKind.ReducedExtension &&
                    invokedMethod.ReducedFrom is {} reducedFrom {
                    if reducedFrom.Parameters.Length == 0 {
                        return true
                    }
                    var projectedExtension IMethodSymbol = reducedFrom
                    if reducedFrom.IsGenericMethod {
                        let openExtension = reducedFrom.OriginalDefinition
                        let openReceiverType = TranslationContext.GetRawCSharpParameterType(
                            openExtension.Parameters[0],
                            RawRoslynTypeReason.OverloadResolution
                        )
                        let typeArguments = invokedMethod.TypeArguments.ToArray()
                        let hasExplicitTypeArgs = outerInvocation.Expression is MemberAccessExpressionSyntax{
                            Name: GenericNameSyntax
                        } ||
                            outerInvocation.Expression is MemberBindingExpressionSyntax{Name: GenericNameSyntax}
                        for var i = 0; i < openExtension.TypeParameters.Length && i < typeArguments.Length; i++ {
                            if !TryGetProjectedTypeArgument(
                                openReceiverType,
                                projectedReceiverType,
                                openExtension.TypeParameters[i],
                                this.context.Compilation,
                                out var inferredTypeArg,
                                out var conflict
                            ) {
                                continue
                            }
                            if conflict {
                                return false
                            }
                            if inferredTypeArg != nil &&
                                !SymbolEqualityComparer.IncludeNullability.Equals(typeArguments[i], inferredTypeArg) {
                                if hasExplicitTypeArgs ||
                                    (
                                        NullabilityImportAdapter.IsDeclaredNullable(inferredTypeArg) &&
                                            NullableTypeArgumentViolatesTranslatedConstraints(
                                                openExtension.TypeParameters[i]
                                            )
                                    ) {
                                    return false
                                }
                                typeArguments[i] = inferredTypeArg
                            }
                        }
                        projectedExtension = openExtension.Construct(typeArguments)
                    }
                    let receiverParameter = projectedExtension.Parameters[0]
                    let receiverMatches = if receiverParameter.RefKind != RefKind.None {
                        SymbolEqualityComparer.IncludeNullability.Equals(
                            projectedReceiverType,
                            TranslationContext.GetRawCSharpParameterType(
                                receiverParameter,
                                RawRoslynTypeReason.OverloadResolution
                            )
                        )
                    } else {
                        this.ProjectionTypeFitsCompositeDestination(
                            projectedReceiverType,
                            TranslationContext.GetRawCSharpParameterType(
                                receiverParameter,
                                RawRoslynTypeReason.OverloadResolution
                            )
                        )
                    }
                    if !receiverMatches {
                        return false
                    }
                    for argument in outerInvocation.ArgumentList.Arguments {
                        let parameter IParameterSymbol? = this.GetArgumentParameter(argument, invokedMethod)
                        if parameter == nil ||
                            parameter.Ordinal >= invokedMethod.Parameters.Length ||
                            parameter.Ordinal +
                            1 >= projectedExtension.Parameters.Length {
                            continue
                        }
                        var originalParameterType ITypeSymbol = TranslationContext.GetRawCSharpParameterType(
                            invokedMethod.Parameters[parameter.Ordinal],
                            RawRoslynTypeReason.OverloadResolution
                        )
                        var projectedParameterType ITypeSymbol = TranslationContext.GetRawCSharpParameterType(
                            projectedExtension.Parameters[parameter.Ordinal + 1],
                            RawRoslynTypeReason.OverloadResolution
                        )
                        if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                            originalParameterType = switch originalParameterType {
                                case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                case INamedTypeSymbol{
                                    TypeArguments: {Length: 1}
                                } paramsCollection: paramsCollection.TypeArguments[0]
                                default: originalParameterType
                            }
                            projectedParameterType = switch projectedParameterType {
                                case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                case INamedTypeSymbol{
                                    TypeArguments: {Length: 1}
                                } paramsCollection: paramsCollection.TypeArguments[0]
                                default: projectedParameterType
                            }
                        }
                        if SymbolEqualityComparer.IncludeNullability.Equals(
                            originalParameterType,
                            projectedParameterType
                        ) {
                            continue
                        }
                        if parameter.RefKind == RefKind.Ref || parameter.RefKind == RefKind.Out {
                            if !this.ProjectedByRefStorageMatches(argument.Expression, projectedParameterType) {
                                return false
                            }
                            continue
                        }
                        if !this.ValueFitsProjectedBaseTarget(argument.Expression, projectedParameterType) {
                            return false
                        }
                    }
                    return this.ProjectedValueFitsConsumerDestination(
                        outerInvocation,
                        TranslationContext.GetRawCSharpReturnType(
                            invokedMethod,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        TranslationContext.GetRawCSharpReturnType(
                            projectedExtension,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
                }
                if this.GetProjectedMember(
                    projectedReceiverNamed,
                    invokedMethod
                ) is not IMethodSymbol projectedOuterMethod {
                    return false
                }
                var effectiveOuterMethod IMethodSymbol = projectedOuterMethod
                if invokedMethod.IsGenericMethod {
                    if this.ConstructProjectedGenericMethod(
                        outerInvocation,
                        invokedMethod,
                        projectedOuterMethod
                    ) is not{} constructedOuterMethod {
                        return false
                    }
                    effectiveOuterMethod = constructedOuterMethod
                }
                if !this.ProjectedCallableResultsMatch(outerInvocation, effectiveOuterMethod, out _) ||
                    !this.ProjectedByRefArgumentsMatch(outerInvocation, effectiveOuterMethod, out _) {
                    return false
                }
                for argument in outerInvocation.ArgumentList.Arguments {
                    let parameter IParameterSymbol? = this.GetArgumentParameter(argument, effectiveOuterMethod)
                    if parameter == nil ||
                        parameter.RefKind == RefKind.Ref ||
                        parameter.RefKind == RefKind.Out ||
                        parameter.Ordinal >= effectiveOuterMethod.Parameters.Length ||
                        parameter.Ordinal >= invokedMethod.Parameters.Length {
                        continue
                    }
                    var originalParameterType ITypeSymbol? = TranslationContext.GetRawCSharpParameterType(
                        invokedMethod.Parameters[parameter.Ordinal],
                        RawRoslynTypeReason.OverloadResolution
                    )
                    var parameterType ITypeSymbol? = this.SubstituteProjectedContainingTypeParameter(
                        projectedReceiverNamed,
                        TranslationContext.GetRawCSharpParameterType(
                            effectiveOuterMethod.Parameters[parameter.Ordinal],
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
                    if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                        originalParameterType = switch originalParameterType {
                            case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                            case INamedTypeSymbol{
                                TypeArguments: {Length: 1}
                            } paramsCollection: paramsCollection.TypeArguments[0]
                            default: originalParameterType
                        }
                        parameterType = switch parameterType {
                            case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                            case INamedTypeSymbol{
                                TypeArguments: {Length: 1}
                            } paramsCollection: paramsCollection.TypeArguments[0]
                            default: parameterType
                        }
                    }
                    if SymbolEqualityComparer.IncludeNullability.Equals(originalParameterType, parameterType) {
                        continue
                    }
                    if !this.ValueFitsProjectedBaseTarget(argument.Expression, parameterType) {
                        return false
                    }
                }
                let projectedReturnType ITypeSymbol? = this.SubstituteProjectedContainingTypeParameter(
                    projectedReceiverNamed,
                    TranslationContext.GetRawCSharpReturnType(
                        effectiveOuterMethod,
                        RawRoslynTypeReason.OverloadResolution
                    )
                )
                return this.ProjectedValueFitsConsumerDestination(
                    outerInvocation,
                    TranslationContext.GetRawCSharpReturnType(invokedMethod, RawRoslynTypeReason.OverloadResolution),
                    projectedReturnType
                )
            }
            if memberNode.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax outerAssignment &&
                outerAssignment.Left == memberNode {
                var member ISymbol? = this.context.GetSymbolInfo(memberNode).Symbol
                if member == nil {
                    let operation IOperation? = this.context.SemanticModel.GetOperation(memberNode)
                    if operation is IFieldReferenceOperation field {
                        member = field.Field
                    } else if operation is IPropertyReferenceOperation property {
                        member = property.Property
                    } else if operation is IEventReferenceOperation eventRef {
                        member = eventRef.Event
                    }
                }
                if member == nil {
                    return true
                }
                if this.GetProjectedMember(projectedReceiverNamed, member) is not{} projectedOuterMember {
                    return false
                }
                let originalOuterMemberType ITypeSymbol? = switch member {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                        ev,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                let rawProjectedOuterMemberType ITypeSymbol? = switch projectedOuterMember {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                        ev,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                let projectedOuterMemberType ITypeSymbol? = this.SubstituteProjectedContainingTypeParameter(
                    projectedReceiverNamed,
                    rawProjectedOuterMemberType
                )
                if projectedOuterMemberType != nil &&
                    !this.ValueFitsProjectedBaseTarget(outerAssignment.Right, projectedOuterMemberType) {
                    return false
                }
                return outerAssignment.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionStatementSyntax ||
                    this.ProjectedValueFitsConsumerDestination(
                        outerAssignment,
                        originalOuterMemberType,
                        projectedOuterMemberType
                    )
            }
            if this.context.GetSymbolInfo(memberNode).Symbol is not{} memberRefSymbol {
                return true
            }
            if this.GetProjectedMember(projectedReceiverNamed, memberRefSymbol) is not{} projectedMemberRef {
                return false
            }
            if memberRefSymbol is IMethodSymbol methodGroupSymbol &&
                projectedMemberRef is IMethodSymbol projectedMethodGroup {
                var effectiveMethodGroup IMethodSymbol = projectedMethodGroup
                if methodGroupSymbol.IsGenericMethod {
                    effectiveMethodGroup = projectedMethodGroup.ConstructedFrom.Construct(
                        methodGroupSymbol.TypeArguments.ToArray()
                    )
                    if !this.ConstructedMethodSatisfiesConstraints(effectiveMethodGroup) {
                        return false
                    }
                }
                return !(
                    GetDelegateInvokeMethod(this.GetProjectedMethodGroupDestinationType(memberNode)) is {} invokeMethod
                ) ||
                    this.MethodGroupMatchesProjectedDelegate(
                        methodGroupSymbol,
                        effectiveMethodGroup,
                        invokeMethod,
                        projectedReceiverNamed
                    )
            }
            let originalMemberType ITypeSymbol? = switch memberRefSymbol {
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.OverloadResolution
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.OverloadResolution
                )
                default: default(ITypeSymbol?)
            }
            let rawProjectedMemberType ITypeSymbol? = switch projectedMemberRef {
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.OverloadResolution
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.OverloadResolution
                )
                default: default(ITypeSymbol?)
            }
            let projectedMemberType ITypeSymbol? = this.SubstituteProjectedContainingTypeParameter(
                projectedReceiverNamed,
                rawProjectedMemberType
            )
            return this.ProjectedValueFitsConsumerDestination(memberNode, originalMemberType, projectedMemberType)
        }

        private func ProjectedReceiverElementAccessFitsDestination(
            elementNode Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            originalReceiverType ITypeSymbol?,
            projectedReceiverType ITypeSymbol
        ) bool {
            if projectedReceiverType is IArrayTypeSymbol projectedArray {
                let originalElementType ITypeSymbol? = (originalReceiverType as IArrayTypeSymbol)?.ElementType
                if elementNode.Parent is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .AssignmentExpressionSyntax arrayAssignment &&
                    arrayAssignment.Left == elementNode {
                    if !this.ValueFitsProjectedBaseTarget(arrayAssignment.Right, projectedArray.ElementType) {
                        return false
                    }
                    return arrayAssignment.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionStatementSyntax ||
                        this.ProjectedValueFitsConsumerDestination(
                            arrayAssignment,
                            originalElementType,
                            projectedArray.ElementType
                        )
                }
                return this.ProjectedValueFitsConsumerDestination(
                    elementNode,
                    originalElementType,
                    projectedArray.ElementType
                )
            }
            if projectedReceiverType is not INamedTypeSymbol projectedReceiverNamed ||
                this.context.GetSymbolInfo(elementNode).Symbol is not IPropertySymbol outerIndexer {
                return true
            }
            if this.GetProjectedMember(projectedReceiverNamed, outerIndexer) is not IPropertySymbol projectedIndexer {
                return false
            }
            let elementArguments = if elementNode is ElementAccessExpressionSyntax elementAccess {
                elementAccess.ArgumentList.Arguments
            } else {
                (elementNode as ElementBindingExpressionSyntax)!!.ArgumentList.Arguments
            }
            for argument in elementArguments {
                let parameter = this.GetIndexerArgumentParameter(argument, outerIndexer)
                if parameter == nil ||
                    parameter.Ordinal >= projectedIndexer.Parameters.Length ||
                    parameter.Ordinal >= outerIndexer.Parameters.Length {
                    continue
                }
                let originalParameterType ITypeSymbol = this.ResolveIndexerArgumentTargetType(
                    argument,
                    parameter,
                    outerIndexer.Parameters[parameter.Ordinal]
                )
                let rawProjectedParameterType ITypeSymbol = this.ResolveIndexerArgumentTargetType(
                    argument,
                    parameter,
                    projectedIndexer.Parameters[parameter.Ordinal]
                )
                let parameterType ITypeSymbol? = this.SubstituteProjectedContainingTypeParameter(
                    projectedReceiverNamed,
                    rawProjectedParameterType
                )
                if SymbolEqualityComparer.IncludeNullability.Equals(originalParameterType, parameterType) {
                    continue
                }
                if !this.ValueFitsProjectedBaseTarget(argument.Expression, parameterType) {
                    return false
                }
            }
            let projectedIndexerType ITypeSymbol? = this.SubstituteProjectedContainingTypeParameter(
                projectedReceiverNamed,
                TranslationContext.GetRawCSharpPropertyType(projectedIndexer, RawRoslynTypeReason.OverloadResolution)
            )
            if elementNode.Parent is Microsoft
                .CodeAnalysis
                .CSharp
                .Syntax
                .AssignmentExpressionSyntax indexerAssignment &&
                indexerAssignment.Left == elementNode {
                if !this.ValueFitsProjectedBaseTarget(indexerAssignment.Right, projectedIndexerType) {
                    return false
                }
                return indexerAssignment.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionStatementSyntax ||
                    this.ProjectedValueFitsConsumerDestination(
                        indexerAssignment,
                        TranslationContext.GetRawCSharpPropertyType(
                            outerIndexer,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        projectedIndexerType
                    )
            }
            return this.ProjectedValueFitsConsumerDestination(
                elementNode,
                TranslationContext.GetRawCSharpPropertyType(outerIndexer, RawRoslynTypeReason.OverloadResolution),
                projectedIndexerType
            )
        }

        private func CollectionExpressionMatchesProjectedBase(
            collection CollectionExpressionSyntax,
            projectedBase INamedTypeSymbol
        ) bool {
            var projectedElementType ITypeSymbol? = nil
            if this.GetCollectionProjectionElementType(collection, projectedBase) is {} openElement {
                projectedElementType = this.SubstituteProjectedContainingTypeParameter(projectedBase, openElement)
            }
            projectedElementType ??= this.GetProjectedEnumerableElementType(projectedBase)
            if projectedElementType == nil {
                return true
            }
            for collectionElement in collection.Elements {
                switch collectionElement {
                    case item is ExpressionElementSyntax {
                        if !this.ValueFitsProjectedBaseTarget(item.Expression, projectedElementType) {
                            return false
                        }
                    }
                    case spread is SpreadElementSyntax {
                        let spreadElementType ITypeSymbol? = this.GetProjectedSpreadElementType(spread)
                        if spreadElementType != nil &&
                            !this.ProjectionTypeFitsCompositeDestination(spreadElementType, projectedElementType) {
                            return false
                        }
                    }
                }
            }
            return true
        }

        private func ArgumentsMatchProjectedBaseMethod(
            call Microsoft.CodeAnalysis.SyntaxNode,
            arguments Microsoft.CodeAnalysis.SeparatedSyntaxList[ArgumentSyntax],
            projectedMethod IMethodSymbol,
            openDefinitionBase INamedTypeSymbol,
            replacements IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]
        ) bool {
            if !this.ProjectedCallableResultsMatch(call, projectedMethod, out _) ||
                !this.ProjectedByRefArgumentsMatch(call, projectedMethod, out _) {
                return false
            }
            let openMethod = this.GetProjectedMember(openDefinitionBase, projectedMethod) as IMethodSymbol ??
                projectedMethod.OriginalDefinition
            let openParameters = openMethod.Parameters
            for argument in arguments {
                let parameter IParameterSymbol? = this.GetArgumentParameter(argument, projectedMethod)
                if parameter == nil ||
                    parameter.RefKind == RefKind.Ref ||
                    parameter.RefKind == RefKind.Out ||
                    parameter.Ordinal >= projectedMethod.Parameters.Length ||
                    parameter.Ordinal >= openParameters.Length {
                    continue
                }
                let openParameterType = TranslationContext.GetRawCSharpParameterType(
                    openParameters[parameter.Ordinal],
                    RawRoslynTypeReason.OverloadResolution
                )
                if !replacements.Keys.Any(
                    (typeParameter ITypeParameterSymbol) -> TypeContainsTypeParameter(openParameterType, typeParameter)
                ) {
                    continue
                }
                var parameterType = TranslationContext.GetRawCSharpParameterType(
                    projectedMethod.Parameters[parameter.Ordinal],
                    RawRoslynTypeReason.OverloadResolution
                )
                if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                    parameterType = switch parameterType {
                        case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                        case INamedTypeSymbol{
                            TypeArguments: {Length: 1}
                        } paramsCollection: paramsCollection.TypeArguments[0]
                        default: parameterType
                    }
                }
                if !this.ValueFitsProjectedBaseTarget(argument.Expression, parameterType) {
                    return false
                }
            }
            return true
        }

        private func InitializerMatchesProjectedBase(
            initializer InitializerExpressionSyntax,
            projectedBase INamedTypeSymbol
        ) bool {
            for element in initializer.Expressions {
                if initializer.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CollectionInitializerExpression) {
                    let boundAddMethod IMethodSymbol? = this
                        .context
                        .SemanticModel
                        .GetCollectionInitializerSymbolInfo(element)
                        .Symbol as IMethodSymbol
                    let addMethod IMethodSymbol? = if boundAddMethod == nil {
                        default(IMethodSymbol?)
                    } else {
                        this.GetProjectedMember(projectedBase, boundAddMethod) as IMethodSymbol ?? boundAddMethod
                    }
                    let values IReadOnlyList[
                        Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
                    ] = if element is InitializerExpressionSyntax complex &&
                        element.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ComplexElementInitializerExpression) {
                        complex.Expressions
                    } else {
                        cast[IReadOnlyList[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]](
                            []Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax{element}
                        )
                    }
                    for var i = 0; addMethod != nil && i < values.Count; i++ {
                        if !this.TryGetCollectionInitializerArgumentTarget(
                            values[i],
                            i,
                            addMethod,
                            boundAddMethod,
                            out var parameterType,
                            out _
                        ) {
                            break
                        }
                        if !this.ValueFitsProjectedBaseTarget(values[i], parameterType) {
                            return false
                        }
                    }
                    continue
                }
                if element is not Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment {
                    continue
                }
                var boundMember ISymbol? = this.context.GetSymbolInfo(assignment.Left).Symbol
                if boundMember == nil {
                    let operation IOperation? = this.context.SemanticModel.GetOperation(assignment.Left)
                    if operation is IFieldReferenceOperation field {
                        boundMember = field.Field
                    } else if operation is IPropertyReferenceOperation property {
                        boundMember = property.Property
                    } else if operation is IEventReferenceOperation eventRef {
                        boundMember = eventRef.Event
                    }
                }
                let member ISymbol? = if boundMember == nil {
                    default(ISymbol?)
                } else {
                    this.GetProjectedMember(projectedBase, boundMember) ?? boundMember
                }
                let memberType ITypeSymbol? = switch member {
                    case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        field,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        property,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    case ev is IEventSymbol: TranslationContext.GetRawCSharpEventType(
                        ev,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    default: default(ITypeSymbol?)
                }
                if assignment.Left is ImplicitElementAccessSyntax implicitAccess &&
                    member is IPropertySymbol indexerProperty {
                    let boundIndexer = (boundMember as IPropertySymbol) ?? indexerProperty
                    for argument in implicitAccess.ArgumentList.Arguments {
                        let parameter = this.GetIndexerArgumentParameter(argument, boundIndexer)
                        if parameter == nil || parameter.Ordinal >= indexerProperty.Parameters.Length {
                            continue
                        }
                        let parameterType = this.ResolveIndexerArgumentTargetType(
                            argument,
                            parameter,
                            indexerProperty.Parameters[parameter.Ordinal]
                        )
                        if !this.ValueFitsProjectedBaseTarget(argument.Expression, parameterType) {
                            return false
                        }
                    }
                }
                if memberType == nil {
                    continue
                }
                if assignment.Right is InitializerExpressionSyntax nested {
                    if memberType is INamedTypeSymbol nestedNamed &&
                        !this.InitializerMatchesProjectedBase(nested, nestedNamed) {
                        return false
                    }
                } else if !this.ValueFitsProjectedBaseTarget(assignment.Right, memberType) {
                    return false
                }
            }
            return true
        }

        private func ValueFitsProjectedBaseTarget(
            valueExpression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            projectedTargetType ITypeSymbol?
        ) bool {
            var valueExpression = valueExpression
            valueExpression = Unparenthesize(valueExpression)
            if valueExpression == nil || projectedTargetType == nil {
                return true
            }
            if valueExpression is TupleExpressionSyntax tuple &&
                projectedTargetType is INamedTypeSymbol{IsTupleType: true} targetTuple &&
                tuple.Arguments.Count == targetTuple.TupleElements.Length {
                for var i = 0; i < tuple.Arguments.Count; i++ {
                    if !this.ValueFitsProjectedBaseTarget(
                        tuple.Arguments[i].Expression,
                        TranslationContext.GetRawCSharpFieldType(
                            targetTuple.TupleElements[i],
                            RawRoslynTypeReason.OverloadResolution
                        )
                    ) {
                        return false
                    }
                }
                return true
            }
            if valueExpression is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax conditional {
                return this.ValueFitsProjectedBaseTarget(conditional.WhenTrue, projectedTargetType) &&
                    this.ValueFitsProjectedBaseTarget(conditional.WhenFalse, projectedTargetType)
            }
            if valueExpression is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax switchExpression {
                return switchExpression.Arms.All(
                    (
                        arm Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionArmSyntax
                    ) -> this.ValueFitsProjectedBaseTarget(arm.Expression, projectedTargetType)
                )
            }
            if valueExpression is AnonymousFunctionExpressionSyntax lambda {
                if GetDelegateInvokeMethod(projectedTargetType) is {} invoke {
                    if this.context.GetSymbolInfo(lambda).Symbol is IMethodSymbol lambdaMethod {
                        for var i = 0; i < lambdaMethod.Parameters.Length && i < invoke.Parameters.Length; i++ {
                            if !this.ProjectionTypeFitsCompositeDestination(
                                TranslationContext.GetRawCSharpParameterType(
                                    invoke.Parameters[i],
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                TranslationContext.GetRawCSharpParameterType(
                                    lambdaMethod.Parameters[i],
                                    RawRoslynTypeReason.OverloadResolution
                                )
                            ) {
                                return false
                            }
                        }
                    }
                    if !invoke.ReturnsVoid && GetLambdaResultTargetType(lambda, invoke) is {} lambdaResultType {
                        return GetLambdaResultExpressions(lambda).All(
                            (
                                result Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
                            ) -> this.LambdaResultFitsProjectedDestination(result, lambdaResultType, lambda, invoke)
                        )
                    }
                }
                return true
            }
            if this.IsNullCompositeArm(valueExpression) ||
                valueExpression.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.DefaultLiteralExpression) ||
                valueExpression is Microsoft.CodeAnalysis.CSharp.Syntax.DefaultExpressionSyntax {
                return NullabilityImportAdapter.IsDeclaredNullable(projectedTargetType) ||
                    !CSharpTypeMapper.IsRecognizedManagedReferenceConsumerType(
                        projectedTargetType,
                        this.context.Compilation
                    )
            }
            if this.context.GetSymbolInfo(valueExpression).Symbol is IMethodSymbol methodGroupSymbol &&
                GetDelegateInvokeMethod(projectedTargetType) is {} targetInvoke {
                let effectiveMethodGroup = this.ResolveProjectedMethodGroup(
                    valueExpression,
                    methodGroupSymbol,
                    out var projectedMethodOwner
                )
                return effectiveMethodGroup != nil &&
                    this.MethodGroupMatchesProjectedDelegate(
                        methodGroupSymbol,
                        effectiveMethodGroup,
                        targetInvoke,
                        projectedMethodOwner
                    )
            }
            let valueEffectiveArg = this.effectiveTypes.GetArgumentType(valueExpression)
            var argumentType ITypeSymbol? = valueEffectiveArg.StructuralEffectiveRoslynType
            if argumentType != nil &&
                !(argumentType is IArrayTypeSymbol) &&
                (
                    this.ArrayExpressionHasNullableElement(valueExpression) ||
                        this.IsNullableArrayElementAccess(valueExpression)
                ) {
                argumentType = NullabilityImportAdapter.WithDeclaredNullable(argumentType)
            }
            if argumentType == nil || this.ProjectionTypeFitsCompositeDestination(argumentType, projectedTargetType) {
                return true
            }
            return this.effectiveTypes.GetExpressionType(valueExpression).StructuralProjectedRoslynType == nil &&
                this.context.SemanticModel.ClassifyConversion(valueExpression, projectedTargetType).IsImplicit &&
                this.NestedProjectionFitsDestination(argumentType, projectedTargetType)
        }

        private func ResolveProjectedBaseForType(
            typeSymbol INamedTypeSymbol,
            definition INamedTypeSymbol,
            replacements IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]
        ) INamedTypeSymbol? {
            var current INamedTypeSymbol? = typeSymbol
            while current != nil && !SameTypeDefinition(current, definition) {
                current = current.BaseType
            }
            if current?.BaseType == nil {
                return nil
            }
            if SymbolEqualityComparer.Default.Equals(current, current.OriginalDefinition) {
                return this.ProjectNamedTypeWithReplacements(current.BaseType, replacements)
            }
            let typeParameterMap = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
            for owner in NamedTypeAndContainingTypes(current) {
                for var i = 0;
                    i < owner.OriginalDefinition.TypeParameters.Length && i < owner.TypeArguments.Length;
                    i++ {
                    typeParameterMap[owner.OriginalDefinition.TypeParameters[i]] = owner.TypeArguments[i]
                }
            }
            let closedReplacements = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
            for entry in replacements {
                closedReplacements[entry.Key] = this.SubstituteTypeParameters(entry.Value, typeParameterMap)
            }
            return this.ProjectNamedTypeWithReplacements(current.BaseType, closedReplacements)
        }

        private func ProjectNamedTypeWithReplacements(
            type INamedTypeSymbol?,
            replacements IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]
        ) INamedTypeSymbol {
            var definition INamedTypeSymbol
            if type!!.ContainingType is {} containingType {
                let projectedContainingType = this.ProjectNamedTypeWithReplacements(containingType, replacements)
                definition = projectedContainingType
                    .GetTypeMembers(type!!.Name, type!!.Arity)
                    .First((candidate INamedTypeSymbol) -> SameTypeDefinition(candidate, type))
            } else {
                definition = type!!.ConstructedFrom
            }
            if type!!.TypeArguments.IsEmpty {
                return definition
            }
            let arguments = type!!.TypeArguments.ToArray()
            for var i = 0; i < arguments.Length; i++ {
                let typeParam = type!!.OriginalDefinition.TypeParameters[i]
                if replacements.TryGetValue(typeParam, out var replacement) {
                    if SymbolEqualityComparer.Default.Equals(
                        replacement.ContainingAssembly,
                        arguments[i].ContainingAssembly
                    ) {
                        arguments[i] = replacement
                    } else if this.ApplyProjectedNullabilityToOpenType(arguments[i], replacement, out var applied) &&
                        applied != nil {
                        arguments[i] = applied
                    }
                    continue
                }
                for entry in replacements {
                    if entry.Key.Ordinal == i &&
                        SameTypeDefinition(entry.Key.ContainingType, type!!.OriginalDefinition) &&
                        this.ApplyProjectedNullabilityToOpenType(arguments[i], entry.Value, out var crossApplied) &&
                        crossApplied != nil {
                        arguments[i] = crossApplied
                        break
                    }
                }
            }
            let immutableArguments = arguments.ToImmutableArray()
            return NullabilityImportAdapter.ConstructWithArgumentNullability(definition, immutableArguments)
        }

        private func SubstituteTypeParameters(
            type ITypeSymbol,
            typeParameterMap IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]
        ) ITypeSymbol {
            if type is ITypeParameterSymbol parameter {
                if typeParameterMap.TryGetValue(parameter.OriginalDefinition, out var replacement) {
                    return if NullabilityImportAdapter.IsDeclaredNullable(type) {
                        NullabilityImportAdapter.WithDeclaredNullable(replacement)
                    } else {
                        replacement
                    }
                }
                return type
            }
            if type is IArrayTypeSymbol array {
                let element = this.SubstituteTypeParameters(array.ElementType, typeParameterMap)
                return NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.CreateArrayTypeSymbol(this.context.Compilation, element, array.Rank),
                    array
                )
            }
            if type is INamedTypeSymbol{IsTupleType: true} tuple {
                let elements = tuple
                    .TupleElements
                    .Select(
                        (element IFieldSymbol) -> this.SubstituteTypeParameters(
                            TranslationContext.GetRawCSharpFieldType(element, RawRoslynTypeReason.OverloadResolution),
                            typeParameterMap
                        )
                    )
                    .ToImmutableArray()
                return NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.CreateTupleTypeSymbol(
                        this.context.Compilation,
                        elements,
                        tuple
                            .TupleElements
                            .Select(
                                (element IFieldSymbol) -> if element.IsImplicitlyDeclared {
                                    default(string?)
                                } else {
                                    element.Name
                                }
                            )
                            .ToImmutableArray()
                    ),
                    tuple
                )
            }
            if type is INamedTypeSymbol named && (named.Arity > 0 || named.ContainingType != nil) {
                var definition = named.ConstructedFrom
                if named.ContainingType != nil &&
                    this.SubstituteTypeParameters(
                        named.ContainingType,
                        typeParameterMap
                    ) is INamedTypeSymbol containing {
                    definition = containing
                        .GetTypeMembers(named.Name, named.Arity)
                        .FirstOrDefault(
                            (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                candidate.OriginalDefinition,
                                named.OriginalDefinition
                            )
                        ) ??
                        definition
                }
                if named.Arity == 0 {
                    return NullabilityImportAdapter.WithAnnotationFrom(definition, named)
                }
                let arguments = named
                    .TypeArguments
                    .Select((argument ITypeSymbol) -> this.SubstituteTypeParameters(argument, typeParameterMap))
                    .ToImmutableArray()
                return NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.ConstructWithArgumentNullability(definition, arguments),
                    named
                )
            }
            return type
        }

        private func ApplyProjectedNullabilityToOpenType(
            openType ITypeSymbol,
            projectedClosedType ITypeSymbol,
            out applied ITypeSymbol?
        ) bool {
            applied = nil
            if openType is ITypeParameterSymbol {
                if CSharpTypeMapper.IsRecognizedManagedReferenceConsumerType(
                    projectedClosedType,
                    this.context.Compilation
                ) {
                    return false
                }
                applied = NullabilityImportAdapter.WithAnnotationFrom(openType, projectedClosedType)
                return true
            }
            if openType is IArrayTypeSymbol openArray &&
                projectedClosedType is IArrayTypeSymbol closedArray &&
                openArray.Rank == closedArray.Rank {
                if !this.ApplyProjectedNullabilityToOpenType(
                    openArray.ElementType,
                    closedArray.ElementType,
                    out var projectedElement
                ) {
                    return false
                }
                applied = NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.CreateArrayTypeSymbol(
                        this.context.Compilation,
                        projectedElement!!,
                        openArray.Rank
                    ),
                    closedArray
                )
                return true
            }
            if openType is INamedTypeSymbol{IsTupleType: true} openTuple &&
                projectedClosedType is INamedTypeSymbol{IsTupleType: true} closedTuple &&
                openTuple.TupleElements.Length == closedTuple.TupleElements.Length {
                let elements = List[ITypeSymbol](openTuple.TupleElements.Length)
                for var i = 0; i < openTuple.TupleElements.Length; i++ {
                    if !this.ApplyProjectedNullabilityToOpenType(
                        TranslationContext.GetRawCSharpFieldType(
                            openTuple.TupleElements[i],
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        TranslationContext.GetRawCSharpFieldType(
                            closedTuple.TupleElements[i],
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        out var projectedElement
                    ) {
                        return false
                    }
                    elements.Add(projectedElement!!)
                }
                let immutableElements = elements.ToImmutableArray()
                applied = NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.CreateTupleTypeSymbol(
                        this.context.Compilation,
                        immutableElements,
                        openTuple
                            .TupleElements
                            .Select(
                                (element IFieldSymbol) -> if element.IsImplicitlyDeclared {
                                    default(string?)
                                } else {
                                    element.Name
                                }
                            )
                            .ToImmutableArray()
                    ),
                    closedTuple
                )
                return true
            }
            if openType is INamedTypeSymbol openNamed &&
                projectedClosedType is INamedTypeSymbol closedNamed &&
                SameTypeDefinition(openNamed, closedNamed) {
                if CSharpTypeMapper.IsRecognizedManagedReferenceConsumerType(openNamed, this.context.Compilation) {
                    applied = NullabilityImportAdapter.WithAnnotationFrom(openNamed, closedNamed)
                    return true
                }
                var definition = openNamed.ConstructedFrom
                if openNamed.ContainingType != nil && closedNamed.ContainingType != nil {
                    if !this.ApplyProjectedNullabilityToOpenType(
                        openNamed.ContainingType,
                        closedNamed.ContainingType,
                        out var projectedContaining
                    ) ||
                        projectedContaining is not INamedTypeSymbol projectedContainingNamed {
                        return false
                    }
                    definition = projectedContainingNamed
                        .GetTypeMembers(openNamed.Name, openNamed.Arity)
                        .FirstOrDefault((candidate INamedTypeSymbol) -> SameTypeDefinition(candidate, openNamed)) ??
                        definition
                }
                if openNamed.Arity == 0 {
                    applied = NullabilityImportAdapter.WithAnnotationFrom(definition, closedNamed)
                    return true
                }
                if openNamed.TypeArguments.Length != closedNamed.TypeArguments.Length {
                    return false
                }
                let arguments = List[ITypeSymbol](openNamed.TypeArguments.Length)
                for var i = 0; i < openNamed.TypeArguments.Length; i++ {
                    if !this.ApplyProjectedNullabilityToOpenType(
                        openNamed.TypeArguments[i],
                        closedNamed.TypeArguments[i],
                        out var projectedArgument
                    ) {
                        return false
                    }
                    arguments.Add(projectedArgument!!)
                }
                let immutableArguments = arguments.ToImmutableArray()
                applied = NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.ConstructWithArgumentNullability(definition, immutableArguments),
                    closedNamed
                )
                return true
            }
            if SymbolEqualityComparer.Default.Equals(openType, projectedClosedType) {
                applied = NullabilityImportAdapter.WithAnnotationFrom(openType, projectedClosedType)
                return true
            }
            return false
        }

        private func FindDerivedInstance(
            type ITypeSymbol?,
            definition INamedTypeSymbol,
            visited HashSet[ITypeSymbol]? = nil
        ) INamedTypeSymbol? {
            if type == nil {
                return nil
            }
            let seen = visited ?? HashSet[ITypeSymbol](SymbolEqualityComparer.Default)
            if !seen.Add(type) {
                return nil
            }
            if type is IArrayTypeSymbol array {
                return this.FindDerivedInstance(array.ElementType, definition, seen)
            }
            if UnwrapNamedOrConstrainedClassType(type) is not{} named {
                return nil
            }
            if DerivesFromOrEquals(named, definition) {
                return named
            }
            for argument in named.TypeArguments {
                if this.FindDerivedInstance(argument, definition, seen) is {} found {
                    return found
                }
            }
            return if named.ContainingType == nil {
                default(INamedTypeSymbol?)
            } else {
                this.FindDerivedInstance(named.ContainingType, definition, seen)
            }
        }

        private func SubstituteBaseTypeInType(type ITypeSymbol, projectedBase INamedTypeSymbol) ITypeSymbol {
            if type is IArrayTypeSymbol array {
                let element = this.SubstituteBaseTypeInType(array.ElementType, projectedBase)
                return NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.CreateArrayTypeSymbol(this.context.Compilation, element, array.Rank),
                    array
                )
            }
            if type is INamedTypeSymbol{IsTupleType: true} tuple {
                let elements = tuple
                    .TupleElements
                    .Select(
                        (element IFieldSymbol) -> this.SubstituteBaseTypeInType(
                            TranslationContext.GetRawCSharpFieldType(element, RawRoslynTypeReason.OverloadResolution),
                            projectedBase
                        )
                    )
                    .ToImmutableArray()
                return NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.CreateTupleTypeSymbol(
                        this.context.Compilation,
                        elements,
                        tuple
                            .TupleElements
                            .Select(
                                (element IFieldSymbol) -> if element.IsImplicitlyDeclared {
                                    default(string?)
                                } else {
                                    element.Name
                                }
                            )
                            .ToImmutableArray()
                    ),
                    tuple
                )
            }
            if type is INamedTypeSymbol named {
                if SameTypeDefinition(named, projectedBase) {
                    return NullabilityImportAdapter.WithAnnotationFrom(projectedBase, named)
                }
                if named.Arity > 0 {
                    let arguments = named
                        .TypeArguments
                        .Select((argument ITypeSymbol) -> this.SubstituteBaseTypeInType(argument, projectedBase))
                        .ToImmutableArray()
                    return NullabilityImportAdapter.WithAnnotationFrom(
                        NullabilityImportAdapter.ConstructWithArgumentNullability(named.ConstructedFrom, arguments),
                        named
                    )
                }
            }
            return type
        }

        private func ExpressionFitsProjectedBaseDestination(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            definition INamedTypeSymbol,
            definitionBase INamedTypeSymbol,
            replacements IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]
        ) bool {
            let expressionType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                expression,
                RawRoslynTypeReason.OverloadResolution
            )
            let convertedExpressionType ITypeSymbol? = this.context.GetRawCSharpConvertedType(
                expression,
                RawRoslynTypeReason.OverloadResolution
            )
            if expressionType == nil || convertedExpressionType == nil {
                return true
            }
            if convertedExpressionType is INamedTypeSymbol directTargetDerived &&
                DerivesFromOrEquals(directTargetDerived, definition) {
                return true
            }
            let derivedInstance INamedTypeSymbol? = this.FindDerivedInstance(expressionType, definition) ??
                this.FindDerivedInstance(convertedExpressionType, definition)
            if derivedInstance == nil {
                return true
            }
            let projectedExpressionBase INamedTypeSymbol? = this.ResolveProjectedBaseForType(
                derivedInstance,
                definition,
                replacements
            )
            if projectedExpressionBase == nil {
                return false
            }
            var current Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax = expression
            while true {
                if current.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax parenthesized {
                    current = parenthesized
                    continue
                }
                if current.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax conditional &&
                    (conditional.WhenTrue == current || conditional.WhenFalse == current) {
                    let compositeType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        conditional,
                        RawRoslynTypeReason.OverloadResolution
                    ) ??
                        this.context.GetRawCSharpConvertedType(conditional, RawRoslynTypeReason.OverloadResolution)
                    let projectedCompositeType ITypeSymbol = if compositeType == nil {
                        projectedExpressionBase
                    } else {
                        this.SubstituteBaseTypeInType(compositeType, projectedExpressionBase)
                    }
                    for arm in[]Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .ExpressionSyntax{conditional.WhenTrue, conditional.WhenFalse} {
                        if arm == current {
                            continue
                        }
                        let effectiveArm ITypeSymbol? = this
                            .effectiveTypes
                            .GetExpressionType(arm)
                            .StructuralEffectiveRoslynType
                        if effectiveArm != nil &&
                            !this.CompositeArmFitsProjectedDestination(arm, effectiveArm, projectedCompositeType) {
                            return false
                        }
                    }
                    current = conditional
                    continue
                }
                if current.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionArmSyntax switchArm &&
                    switchArm.Expression == current &&
                    switchArm.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionSyntax switchExpression {
                    let compositeType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        switchExpression,
                        RawRoslynTypeReason.OverloadResolution
                    ) ??
                        this.context.GetRawCSharpConvertedType(switchExpression, RawRoslynTypeReason.OverloadResolution)
                    let projectedCompositeType ITypeSymbol = if compositeType == nil {
                        projectedExpressionBase
                    } else {
                        this.SubstituteBaseTypeInType(compositeType, projectedExpressionBase)
                    }
                    for arm in switchExpression.Arms {
                        if arm.Expression == current {
                            continue
                        }
                        let effectiveArm ITypeSymbol? = this
                            .effectiveTypes
                            .GetExpressionType(arm.Expression)
                            .StructuralEffectiveRoslynType
                        if effectiveArm != nil &&
                            !this.CompositeArmFitsProjectedDestination(
                                arm.Expression,
                                effectiveArm,
                                projectedCompositeType
                            ) {
                            return false
                        }
                    }
                    current = switchExpression
                    continue
                }
                if current.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.BinaryExpressionSyntax coalesce &&
                    coalesce.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceExpression) {
                    let compositeType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        coalesce,
                        RawRoslynTypeReason.OverloadResolution
                    ) ??
                        this.context.GetRawCSharpConvertedType(coalesce, RawRoslynTypeReason.OverloadResolution)
                    let projectedCompositeType ITypeSymbol = if compositeType == nil {
                        projectedExpressionBase
                    } else {
                        this.SubstituteBaseTypeInType(compositeType, projectedExpressionBase)
                    }
                    let otherArm = if coalesce.Left == current { coalesce.Right } else { coalesce.Left }
                    let effectiveOther ITypeSymbol? = this
                        .effectiveTypes
                        .GetExpressionType(otherArm)
                        .StructuralEffectiveRoslynType
                    if effectiveOther != nil &&
                        !this.CompositeArmFitsProjectedDestination(otherArm, effectiveOther, projectedCompositeType) {
                        return false
                    }
                    current = coalesce
                    continue
                }
                break
            }
            let currentNaturalType ITypeSymbol? = this
                .effectiveTypes
                .GetExpressionType(current)
                .StructuralEffectiveRoslynType
            if currentNaturalType == nil {
                return true
            }
            let currentProjectedType ITypeSymbol = this.SubstituteBaseTypeInType(
                currentNaturalType,
                projectedExpressionBase
            )
            if !this.ProjectedResultMatchesDestination(current, currentProjectedType, out _) {
                return false
            }
            if this.context.GetRawCSharpConvertedType(
                current,
                RawRoslynTypeReason.OverloadResolution
            ) is {} outerConvertedType &&
                !SymbolEqualityComparer.Default.Equals(currentNaturalType, outerConvertedType) &&
                !(
                    outerConvertedType is INamedTypeSymbol outerDerived && DerivesFromOrEquals(outerDerived, definition)
                ) &&
                !(
                    this.ResolveValueSink(current) is ILocalSymbol local &&
                        IsImplicitlyTypedLocal(local) &&
                        this.ValueDirectlyDefinesLocalStorage(current, local)
                ) &&
                !(current.Parent is ArgumentSyntax && this.IsArgumentOfProjectedCallInProgress(current)) &&
                !this.IsValueAssignedToProjectableReceiver(current) &&
                !this.ProjectionTypeFitsResultDestination(currentProjectedType, outerConvertedType) {
                return false
            }
            let expressionProjectedType ITypeSymbol = this.SubstituteBaseTypeInType(
                expressionType,
                projectedExpressionBase
            )
            return this.ProjectedResultMatchesDestination(expression, expressionProjectedType, out _)
        }

        private func ResolveCanonicalCandidate(type INamedTypeSymbol?) INamedTypeSymbol? {
            if type == nil {
                return nil
            }
            let definition = type.OriginalDefinition
            if !definition.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return definition
            }
            if definition.ContainingAssembly == nil ||
                DocumentationCommentId.CreateDeclarationId(definition) is not{} docId {
                return nil
            }
            for compilation in this.KnownCompilations() {
                if compilation.Assembly.Identity.Equals(definition.ContainingAssembly.Identity) &&
                    DocumentationCommentId.GetFirstSymbolForDeclarationId(
                        docId,
                        compilation
                    ) is INamedTypeSymbol resolved &&
                    !resolved.OriginalDefinition.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                    return resolved.OriginalDefinition
                }
            }
            return nil
        }

        private func GetPatternMemberReceiverType(node Microsoft.CodeAnalysis.SyntaxNode) INamedTypeSymbol? {
            var current Microsoft.CodeAnalysis.SyntaxNode? = node
            while current?.Parent is MemberAccessExpressionSyntax parentMember && parentMember.Expression == current {
                current = parentMember
            }
            let subpattern SubpatternSyntax? = (current?.Parent as NameColonSyntax)?.Parent as SubpatternSyntax ??
                (current?.Parent as BaseExpressionColonSyntax)?.Parent as SubpatternSyntax
            if (subpattern?.Parent as PropertyPatternClauseSyntax)?.Parent is not RecursivePatternSyntax recursive {
                return nil
            }
            if this.context.SemanticModel.GetOperation(recursive) is IPatternOperation patternOp {
                return UnwrapNamedOrConstrainedClassType(patternOp.NarrowedType ?? patternOp.InputType)
            }
            return nil
        }

        private func PatternMatchesProjectedInput(
            pattern Microsoft.CodeAnalysis.CSharp.Syntax.PatternSyntax?,
            originalInputType ITypeSymbol?,
            projectedInputType ITypeSymbol?
        ) bool {
            if pattern == nil ||
                originalInputType == nil ||
                projectedInputType == nil ||
                SymbolEqualityComparer.IncludeNullability.Equals(originalInputType, projectedInputType) {
                return true
            }
            let scope_ = this.state.CurrentBodyScope ??
                pattern.Ancestors().OfType[MemberDeclarationSyntax]().FirstOrDefault() ??
                pattern.SyntaxTree.GetRoot()
            let ValidatePatternLocal = func(
                local ILocalSymbol?,
                originalLocalType ITypeSymbol?,
                projectedLocalType ITypeSymbol?
            ) bool {
                if local == nil ||
                    projectedLocalType == nil ||
                    SymbolEqualityComparer.IncludeNullability.Equals(originalLocalType, projectedLocalType) {
                    return true
                }
                let hadPrevious = this.effectiveTypes.TryGetProjectedLocalType(local, out var previousType)
                this.effectiveTypes.SetProjectedLocalType(local, projectedLocalType)
                try {
                    for use in scope_.DescendantNodes().OfType[IdentifierNameSyntax]() {
                        if !this.BindsTo(use, local) {
                            continue
                        }
                        if !this.ProjectedValueFitsConsumerDestination(
                            use,
                            TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.OverloadResolution),
                            projectedLocalType
                        ) {
                            return false
                        }
                    }
                    return true
                } finally {
                    if hadPrevious {
                        this.effectiveTypes.SetProjectedLocalType(local, previousType)
                    } else {
                        this.effectiveTypes.RemoveProjectedLocalType(local)
                    }
                }
            }
            switch pattern {
                case Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .VarPatternSyntax{Designation: SingleVariableDesignationSyntax single} {
                    return ValidatePatternLocal(
                        this.context.GetDeclaredSymbol(single) as ILocalSymbol,
                        originalInputType,
                        projectedInputType
                    )
                }
                case declaration is DeclarationPatternSyntax {
                    let declaredType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                        declaration.Type,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    if declaredType != nil && !this.NestedProjectionFitsDestination(projectedInputType, declaredType) {
                        return false
                    }
                    if declaration.Designation is SingleVariableDesignationSyntax single &&
                        this.context.GetDeclaredSymbol(single) is ILocalSymbol local {
                        return ValidatePatternLocal(
                            local,
                            TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.OverloadResolution),
                            if declaredType is {} __nonNullType {
                                NullabilityImportAdapter.WithDeclaredNonNull(__nonNullType)
                            } else {
                                default(ITypeSymbol?)
                            }
                        )
                    }
                    return true
                }
                case typePattern is Microsoft.CodeAnalysis.CSharp.Syntax.TypePatternSyntax {
                    return !(
                        this.context.GetRawCSharpExpressionType(
                            typePattern.Type,
                            RawRoslynTypeReason.OverloadResolution
                        ) is {} targetType
                    ) ||
                        this.NestedProjectionFitsDestination(projectedInputType, targetType)
                }
                case recursive is RecursivePatternSyntax {
                    if recursive.Type != nil &&
                        this.context.GetRawCSharpExpressionType(
                            recursive.Type,
                            RawRoslynTypeReason.OverloadResolution
                        ) is {} recursiveTarget &&
                        !this.NestedProjectionFitsDestination(projectedInputType, recursiveTarget) {
                        return false
                    }
                    if recursive.Designation is SingleVariableDesignationSyntax single &&
                        this.context.GetDeclaredSymbol(single) is ILocalSymbol local &&
                        !ValidatePatternLocal(local, originalInputType, projectedInputType) {
                        return false
                    }
                    var effectiveOriginalInputType ITypeSymbol? = originalInputType
                    var effectiveProjectedInputType ITypeSymbol? = projectedInputType
                    if recursive.Type != nil &&
                        this.context.GetRawCSharpExpressionType(
                            recursive.Type,
                            RawRoslynTypeReason.OverloadResolution
                        ) is INamedTypeSymbol recursiveTarget {
                        effectiveOriginalInputType = recursiveTarget
                        effectiveProjectedInputType = if UnwrapNamedOrConstrainedClassType(
                            projectedInputType
                        ) is {} projectedNamed {
                            this
                                .GetReceiverTypeHierarchy(projectedNamed)
                                .FirstOrDefault(
                                    (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                        candidate,
                                        recursiveTarget
                                    )
                                ) ??
                                recursiveTarget
                        } else {
                            recursiveTarget
                        }
                    }
                    if recursive.PropertyPatternClause != nil &&
                        UnwrapNamedOrConstrainedClassType(effectiveProjectedInputType) is {} projectedReceiverNamed {
                        for sub in recursive.PropertyPatternClause!!.Subpatterns {
                            var subMember ISymbol? = nil
                            if sub.NameColon != nil {
                                subMember = this.GetPatternMemberSymbol(sub.NameColon!!.Name)
                            } else if sub.ExpressionColon != nil {
                                subMember = this.context.GetSymbolInfo(sub.ExpressionColon!!.Expression).Symbol
                            }
                            if subMember == nil {
                                continue
                            }
                            let originalSubType ITypeSymbol? = switch subMember {
                                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                                    field,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                                    property,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                                default: default(ITypeSymbol?)
                            }
                            let projectedSubType ITypeSymbol? = this.GetProjectedPatternMemberType(
                                projectedReceiverNamed,
                                subMember
                            )
                            if !this.PatternMatchesProjectedInput(sub.Pattern, originalSubType, projectedSubType) {
                                return false
                            }
                        }
                    }
                    if recursive.PositionalPatternClause != nil {
                        let subs = recursive.PositionalPatternClause!!.Subpatterns
                        let positional PositionalSlots? = this.TryGetPositionalMembers(
                            recursive,
                            subs.Count,
                            out var positionalFailure
                        )
                        for var i = 0; i < subs.Count; i++ {
                            let originalSubType ITypeSymbol? = this.GetProjectedPositionalSubpatternType(
                                recursive,
                                i,
                                positional,
                                positionalFailure,
                                effectiveOriginalInputType
                            )
                            let projectedSubType ITypeSymbol? = this.GetProjectedPositionalSubpatternType(
                                recursive,
                                i,
                                positional,
                                positionalFailure,
                                effectiveProjectedInputType
                            )
                            if originalSubType != nil &&
                                projectedSubType != nil &&
                                !this.PatternMatchesProjectedInput(subs[i].Pattern, originalSubType, projectedSubType) {
                                return false
                            }
                        }
                    }
                    return true
                }
                case list is Microsoft.CodeAnalysis.CSharp.Syntax.ListPatternSyntax {
                    let originalElem = this.GetProjectedEnumerableElementType(originalInputType)
                    let projectedElem = this.GetProjectedEnumerableElementType(projectedInputType)
                    for elem in list.Patterns {
                        if elem is Microsoft.CodeAnalysis.CSharp.Syntax.SlicePatternSyntax slice {
                            if slice.Pattern != nil &&
                                !this.PatternMatchesProjectedInput(
                                    slice.Pattern,
                                    originalInputType,
                                    projectedInputType
                                ) {
                                return false
                            }
                        } else if !this.PatternMatchesProjectedInput(elem, originalElem, projectedElem) {
                            return false
                        }
                    }
                    return true
                }
                case parenthesized is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedPatternSyntax {
                    return this.PatternMatchesProjectedInput(
                        parenthesized.Pattern,
                        originalInputType,
                        projectedInputType
                    )
                }
                case unary is UnaryPatternSyntax {
                    return this.PatternMatchesProjectedInput(unary.Pattern, originalInputType, projectedInputType)
                }
                case binary is Microsoft.CodeAnalysis.CSharp.Syntax.BinaryPatternSyntax {
                    return this.PatternMatchesProjectedInput(binary.Left, originalInputType, projectedInputType) &&
                        this.PatternMatchesProjectedInput(binary.Right, originalInputType, projectedInputType)
                }
                default {
                    return true
                }
            }
        }

        private func GenericInstantiationMatchesProjectedBase(
            typeParameters ImmutableArray[ITypeParameterSymbol],
            typeArguments ImmutableArray[ITypeSymbol],
            definition INamedTypeSymbol
        ) bool {
            if typeParameters.Length != typeArguments.Length ||
                !typeArguments.Any((argument ITypeSymbol) -> this.FindDerivedInstance(argument, definition) != nil) {
                return true
            }
            return this.ConstructedTypeParametersSatisfyConstraints(typeParameters, typeArguments)
        }

        private func ConstructedNamedTypeSatisfiesConstraints(type INamedTypeSymbol?) bool {
            if type == nil {
                return true
            }
            let enclosingMap = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
            for owner in NamedTypeAndContainingTypes(type) {
                for var i = 0;
                    i < owner.OriginalDefinition.TypeParameters.Length && i < owner.TypeArguments.Length;
                    i++ {
                    enclosingMap[owner.OriginalDefinition.TypeParameters[i]] = owner.TypeArguments[i]
                }
            }
            for owner in NamedTypeAndContainingTypes(type) {
                if owner.Arity > 0 &&
                    !this.ConstructedTypeParametersSatisfyConstraints(
                        owner.OriginalDefinition.TypeParameters,
                        owner.TypeArguments,
                        enclosingMap
                    ) {
                    return false
                }
            }
            return true
        }

        private func ConstructProjectedGenericMethod(
            call InvocationExpressionSyntax,
            invokedMethod IMethodSymbol,
            projectedMember IMethodSymbol
        ) IMethodSymbol? {
            let typeArguments = invokedMethod.TypeArguments.ToArray()
            let hasExplicitTypeArgs = call.Expression is GenericNameSyntax ||
                call.Expression is MemberAccessExpressionSyntax{Name: GenericNameSyntax} ||
                call.Expression is MemberBindingExpressionSyntax{Name: GenericNameSyntax}
            if !hasExplicitTypeArgs {
                let openMethod = projectedMember.OriginalDefinition
                let addedInProgress = this.state.ManagedReferenceArrayProjectedCallsInProgress.Add(call)
                try {
                    for argument in call.ArgumentList.Arguments {
                        let parameter IParameterSymbol? = this.GetArgumentParameter(argument, projectedMember)
                        if parameter == nil || parameter.Ordinal >= openMethod.Parameters.Length {
                            continue
                        }
                        var openParameterType = TranslationContext.GetRawCSharpParameterType(
                            openMethod.Parameters[parameter.Ordinal],
                            RawRoslynTypeReason.OverloadResolution
                        )
                        if this.TryGetExpandedParamsElementTarget(argument, parameter, out _, out _) {
                            openParameterType = switch openParameterType {
                                case paramsArray is IArrayTypeSymbol: paramsArray.ElementType
                                case INamedTypeSymbol{
                                    TypeArguments: {Length: 1}
                                } paramsCollection: paramsCollection.TypeArguments[0]
                                default: openParameterType
                            }
                        }
                        var argumentType ITypeSymbol? = this
                            .effectiveTypes
                            .GetArgumentType(argument.Expression)
                            .StructuralEffectiveRoslynType
                        if argumentType != nil &&
                            !(argumentType is IArrayTypeSymbol) &&
                            (
                                this.ArrayExpressionHasNullableElement(argument.Expression) ||
                                    this.IsNullableArrayElementAccess(argument.Expression)
                            ) {
                            argumentType = NullabilityImportAdapter.WithDeclaredNullable(argumentType)
                        }
                        for var i = 0; i < openMethod.TypeParameters.Length && i < typeArguments.Length; i++ {
                            if !this.TryGetProjectedTypeArgument(
                                openParameterType,
                                argumentType,
                                openMethod.TypeParameters[i],
                                this.context.Compilation,
                                out var projectedTypeArg,
                                out var conflict
                            ) {
                                continue
                            }
                            if conflict {
                                return nil
                            }
                            if projectedTypeArg != nil {
                                typeArguments[i] = projectedTypeArg
                            }
                        }
                    }
                } finally {
                    if addedInProgress {
                        this.state.ManagedReferenceArrayProjectedCallsInProgress.Remove(call)
                    }
                }
            }
            let constructed = projectedMember.ConstructedFrom.Construct(typeArguments)
            return if this.ConstructedMethodSatisfiesConstraints(constructed) {
                constructed
            } else {
                default(IMethodSymbol?)
            }
        }

        private func ConstructedMethodSatisfiesConstraints(method IMethodSymbol) bool {
            if !method.IsGenericMethod {
                return true
            }
            let enclosingMap = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
            if method.ContainingType != nil {
                for owner in NamedTypeAndContainingTypes(method.ContainingType) {
                    for var i = 0;
                        i < owner.OriginalDefinition.TypeParameters.Length && i < owner.TypeArguments.Length;
                        i++ {
                        enclosingMap[owner.OriginalDefinition.TypeParameters[i]] = owner.TypeArguments[i]
                    }
                }
            }
            return this.ConstructedTypeParametersSatisfyConstraints(
                method.OriginalDefinition.TypeParameters,
                method.TypeArguments,
                enclosingMap
            )
        }

        private func ConstructedTypeParametersSatisfyConstraints(
            typeParameters ImmutableArray[ITypeParameterSymbol],
            typeArguments ImmutableArray[ITypeSymbol],
            enclosingSubstitution IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]? = nil
        ) bool {
            if typeParameters.Length != typeArguments.Length {
                return true
            }
            let typeParamMap = Dictionary[ITypeParameterSymbol, ITypeSymbol](SymbolEqualityComparer.Default)
            if enclosingSubstitution != nil {
                for entry in enclosingSubstitution {
                    typeParamMap[entry.Key.OriginalDefinition] = entry.Value
                }
            }
            for var k = 0; k < typeParameters.Length; k++ {
                typeParamMap[typeParameters[k].OriginalDefinition] = typeArguments[k]
            }
            for var i = 0; i < typeParameters.Length; i++ {
                let typeParam = typeParameters[i]
                let typeArg = typeArguments[i]
                for constraint in typeParam.ConstraintTypes {
                    let substitutedConstraint = this.SubstituteTypeParameters(constraint, typeParamMap)
                    if !this.NestedProjectionFitsDestination(typeArg, substitutedConstraint) {
                        return false
                    }
                }
            }
            return true
        }

        private func OverrideUsesReplacedTypeParameter(
            owner INamedTypeSymbol,
            openBaseType INamedTypeSymbol,
            replacements IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol],
            index ProjectedBaseCompilationIndex
        ) bool {
            let MemberUsesReplacedParameter = func(openMember ISymbol) bool {
                for parameter in replacements.Keys {
                    let usesParameter = switch openMember {
                        case openMethod is IMethodSymbol: TypeContainsTypeParameter(
                            TranslationContext.GetRawCSharpReturnType(
                                openMethod,
                                RawRoslynTypeReason.OverloadResolution
                            ),
                            parameter
                        ) ||
                            openMethod.Parameters.Any(
                                (p IParameterSymbol) -> TypeContainsTypeParameter(
                                    TranslationContext.GetRawCSharpParameterType(
                                        p,
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    parameter
                                )
                            )
                        case openProperty is IPropertySymbol: TypeContainsTypeParameter(
                            TranslationContext.GetRawCSharpPropertyType(
                                openProperty,
                                RawRoslynTypeReason.OverloadResolution
                            ),
                            parameter
                        ) ||
                            openProperty.Parameters.Any(
                                (p IParameterSymbol) -> TypeContainsTypeParameter(
                                    TranslationContext.GetRawCSharpParameterType(
                                        p,
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    parameter
                                )
                            )
                        case openEvent is IEventSymbol: TypeContainsTypeParameter(
                            TranslationContext.GetRawCSharpEventType(openEvent, RawRoslynTypeReason.OverloadResolution),
                            parameter
                        )
                        default: false
                    }
                    if usesParameter {
                        return true
                    }
                }
                return false
            }
            let candidates IReadOnlyList[INamedTypeSymbol] = if index.DerivedTypesByCandidate.TryGetValue(
                owner,
                out var derivedTypes
            ) {
                cast[IReadOnlyList[INamedTypeSymbol]](derivedTypes)
            } else {
                cast[IReadOnlyList[INamedTypeSymbol]]([]INamedTypeSymbol{owner})
            }
            for candidate in candidates {
                for member in candidate.GetMembers() {
                    if !member.IsOverride {
                        continue
                    }
                    var overridden ISymbol? = switch member {
                        case method is IMethodSymbol: cast[ISymbol](method.OverriddenMethod)
                        case property is IPropertySymbol: cast[ISymbol](property.OverriddenProperty)
                        case ev is IEventSymbol: cast[ISymbol](ev.OverriddenEvent)
                        default: default(ISymbol?)
                    }
                    while overridden != nil {
                        if this.GetProjectedMember(openBaseType, overridden) is {} openOverridden {
                            if MemberUsesReplacedParameter(openOverridden) {
                                return true
                            }
                            break
                        }
                        overridden = switch overridden {
                            case method is IMethodSymbol: cast[ISymbol](method.OverriddenMethod)
                            case property is IPropertySymbol: cast[ISymbol](property.OverriddenProperty)
                            case ev is IEventSymbol: cast[ISymbol](ev.OverriddenEvent)
                            default: default(ISymbol?)
                        }
                    }
                }
                for directContract in candidate.Interfaces {
                    for contract in([]INamedTypeSymbol{directContract}).Concat(directContract.AllInterfaces) {
                        for interfaceMember in contract.GetMembers() {
                            if candidate.FindImplementationForInterfaceMember(interfaceMember) is {} implementation &&
                                this.GetProjectedMember(openBaseType, implementation) is {} openImplementation &&
                                MemberUsesReplacedParameter(openImplementation) {
                                return true
                            }
                        }
                    }
                }
            }
            return false
        }

        private func TryGetProjectedTypeArgument(
            parameterType ITypeSymbol?,
            argumentType ITypeSymbol?,
            target ITypeParameterSymbol,
            compilation Compilation,
            out projectedArgument ITypeSymbol?,
            out conflictingProjection bool,
            includeAllArguments bool = false
        ) bool {
            let candidates = List[ITypeSymbol]()
            this.CollectProjectedTypeArguments(
                parameterType,
                argumentType,
                target,
                compilation,
                candidates,
                includeAllArguments: includeAllArguments
            )
            let firstCandidate ITypeSymbol? = candidates.FirstOrDefault()
            projectedArgument = firstCandidate
            conflictingProjection = candidates
                .Skip(1)
                .Any(
                    (candidate ITypeSymbol) -> !SymbolEqualityComparer.IncludeNullability.Equals(
                        firstCandidate,
                        candidate
                    )
                )
            return projectedArgument != nil
        }

        private func CollectProjectedTypeArguments(
            parameterType ITypeSymbol?,
            argumentType ITypeSymbol?,
            target ITypeParameterSymbol,
            compilation Compilation,
            projectedArguments List[ITypeSymbol],
            visitedMethodParameters HashSet[ITypeParameterSymbol]? = nil,
            includeAllArguments bool = false
        ) {
            if parameterType == nil || argumentType == nil {
                return
            }
            if parameterType is ITypeParameterSymbol parameter {
                if SymbolEqualityComparer.Default.Equals(parameter.OriginalDefinition, target.OriginalDefinition) &&
                    (
                        includeAllArguments ||
                            CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                                argumentType,
                                compilation
                            )
                    ) {
                    projectedArguments.Add(argumentType)
                } else if parameter.TypeParameterKind == TypeParameterKind.Method &&
                    target.TypeParameterKind == TypeParameterKind.Type {
                    let seen = visitedMethodParameters ?? HashSet[ITypeParameterSymbol](SymbolEqualityComparer.Default)
                    if !seen.Add(parameter.OriginalDefinition) {
                        return
                    }
                    for constraint in parameter.ConstraintTypes {
                        this.CollectProjectedTypeArguments(
                            constraint,
                            argumentType,
                            target,
                            compilation,
                            projectedArguments,
                            seen,
                            includeAllArguments
                        )
                    }
                }
                return
            }
            if parameterType is IArrayTypeSymbol parameterArray && argumentType is IArrayTypeSymbol argumentArray {
                this.CollectProjectedTypeArguments(
                    parameterArray.ElementType,
                    argumentArray.ElementType,
                    target,
                    compilation,
                    projectedArguments,
                    visitedMethodParameters,
                    includeAllArguments
                )
                return
            }
            if parameterType is IPointerTypeSymbol parameterPointer &&
                argumentType is IPointerTypeSymbol argumentPointer {
                this.CollectProjectedTypeArguments(
                    parameterPointer.PointedAtType,
                    argumentPointer.PointedAtType,
                    target,
                    compilation,
                    projectedArguments,
                    visitedMethodParameters,
                    includeAllArguments
                )
                return
            }
            if parameterType is not INamedTypeSymbol parameterNamed ||
                UnwrapNamedOrConstrainedClassType(argumentType) is not{} argumentNamed {
                return
            }
            let matchingArgument INamedTypeSymbol? = this
                .GetReceiverTypeHierarchy(argumentNamed)
                .FirstOrDefault(
                    (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                        candidate.OriginalDefinition,
                        parameterNamed.OriginalDefinition
                    )
                )
            if matchingArgument == nil {
                return
            }
            for var i = 0; i < parameterNamed.TypeArguments.Length && i < matchingArgument.TypeArguments.Length; i++ {
                this.CollectProjectedTypeArguments(
                    GetEffectiveTypeArgument(parameterNamed, i),
                    GetEffectiveTypeArgument(matchingArgument, i),
                    target,
                    compilation,
                    projectedArguments,
                    visitedMethodParameters,
                    includeAllArguments
                )
            }
            if parameterNamed.ContainingType != nil && matchingArgument.ContainingType != nil {
                this.CollectProjectedTypeArguments(
                    parameterNamed.ContainingType,
                    matchingArgument.ContainingType,
                    target,
                    compilation,
                    projectedArguments,
                    visitedMethodParameters,
                    includeAllArguments
                )
            }
        }

        private class CallSiteCapturedArgument {
            init(
                expr GExpression,
                parameter IParameterSymbol?,
                sourceType ITypeSymbol?,
                sourceSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
                isRefAlias bool,
                isReadOnlyAlias bool,
                effectiveType GTypeReference? = nil,
                sourceOperation IOperation? = nil,
                initializer GExpression? = nil
            ) {
                Expr = expr
                Parameter = parameter
                SourceType = sourceType
                SourceSyntax = sourceSyntax
                IsRefAlias = isRefAlias
                IsReadOnlyAlias = isReadOnlyAlias
                EffectiveType = effectiveType
                SourceOperation = sourceOperation
                Initializer = initializer
            }

            let Expr GExpression
            let Parameter IParameterSymbol?
            let SourceType ITypeSymbol?
            let SourceSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
            let IsRefAlias bool
            let IsReadOnlyAlias bool
            let EffectiveType GTypeReference?
            let SourceOperation IOperation?
            let Initializer GExpression?
        }

        private class CallSiteHandlerCaptureState {
            init(isSourceCallee bool, callSyntax Microsoft.CodeAnalysis.SyntaxNode) {
                IsSourceCallee = isSourceCallee
                CallSyntax = callSyntax
                Arguments = Dictionary[int32, CallSiteCapturedArgument]()
            }

            let IsSourceCallee bool
            let CallSyntax Microsoft.CodeAnalysis.SyntaxNode
            var ReceiverExpr GExpression?
            var ReceiverType ITypeSymbol?
            var ReceiverSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
            var ReceiverIsRefAlias bool
            var ReceiverIsReadOnlyAlias bool
            let Arguments Dictionary[int32, CallSiteCapturedArgument]
        }

        private func TryGetInterpolatedStringHandlerCreation(
            node Microsoft.CodeAnalysis.SyntaxNode?,
            out handlerOp IInterpolatedStringHandlerCreationOperation?
        ) bool {
            handlerOp = nil
            if node == nil {
                return false
            }
            let operation = this.context.SemanticModel.GetOperation(node)
            if node is CastExpressionSyntax {
                if operation is IInterpolatedStringHandlerCreationOperation direct {
                    handlerOp = direct
                    return true
                }
                if operation is IConversionOperation{Operand: IInterpolatedStringHandlerCreationOperation inner} conv &&
                    TranslationContext.GetRawCSharpOpType(conv, RawRoslynTypeReason.OverloadResolution) != nil &&
                    TranslationContext.GetRawCSharpOpType(inner, RawRoslynTypeReason.OverloadResolution) != nil &&
                    SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpOpType(conv, RawRoslynTypeReason.OverloadResolution),
                        TranslationContext.GetRawCSharpOpType(inner, RawRoslynTypeReason.OverloadResolution)
                    ) {
                    handlerOp = inner
                    return true
                }
                return false
            }
            if node is Microsoft.CodeAnalysis.CSharp.Syntax.BinaryExpressionSyntax binary &&
                binary.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddExpression) {
                if operation is IInterpolatedStringHandlerCreationOperation direct {
                    handlerOp = direct
                    return true
                }
                if operation is IInterpolatedStringAdditionOperation addition &&
                    addition.Parent is IInterpolatedStringHandlerCreationOperation parentHandler &&
                    parentHandler.Syntax == node {
                    handlerOp = parentHandler
                    return true
                }
                return false
            }
            if node is Microsoft.CodeAnalysis.CSharp.Syntax.InterpolatedStringExpressionSyntax {
                if operation is IInterpolatedStringHandlerCreationOperation direct && direct.Syntax == node {
                    handlerOp = direct
                    return true
                }
                if operation is IInterpolatedStringOperation interp &&
                    interp.Parent is IInterpolatedStringHandlerCreationOperation parentHandler &&
                    parentHandler.Syntax == node {
                    handlerOp = parentHandler
                    return true
                }
                return false
            }
            return false
        }

        private func TryGetDirectHandlerCreation(
            operation IOperation?,
            out handlerOp IInterpolatedStringHandlerCreationOperation?
        ) bool {
            var current = operation
            while current is IConversionOperation conversion {
                current = conversion.Operand
            }
            if current is IInterpolatedStringHandlerCreationOperation direct {
                handlerOp = direct
                return true
            }
            handlerOp = nil
            return false
        }

        private func ContainsHandlerCreationOperation(operation IOperation?) bool {
            if operation == nil {
                return false
            }
            if operation is IInterpolatedStringHandlerCreationOperation {
                return true
            }
            if operation is IInvocationOperation or
                IObjectCreationOperation or
                IPropertyReferenceOperation or
                IAnonymousFunctionOperation or
                ILocalFunctionOperation {
                return false
            }
            for child in operation.ChildOperations {
                if ContainsHandlerCreationOperation(child) {
                    return true
                }
            }
            return false
        }

        private func HandlerCreationNeedsCoordination(
            handlerOp IInterpolatedStringHandlerCreationOperation,
            parameter IParameterSymbol?
        ) bool {
            if parameter != nil &&
                (
                    parameter.RefKind == RefKind.Ref ||
                        parameter.RefKind == RefKind.In ||
                        parameter.RefKind == RefKind.RefReadOnlyParameter ||
                        parameter.RefKind == RefKind.Out
                ) {
                return true
            }
            if handlerOp.HandlerCreation is not IObjectCreationOperation ctorOp {
                return false
            }
            for ctorArg in ctorOp.Arguments {
                var value = ctorArg.Value
                while value is IConversionOperation conversion {
                    value = conversion.Operand
                }
                if value is IInterpolatedStringHandlerArgumentPlaceholderOperation placeholder &&
                    (
                        placeholder.PlaceholderKind == InterpolatedStringArgumentPlaceholderKind.CallsiteReceiver ||
                            placeholder.PlaceholderKind == InterpolatedStringArgumentPlaceholderKind.CallsiteArgument
                    ) {
                    return true
                }
            }
            return false
        }

        private func ArgumentContainsCoordinatedHandler(argument IArgumentOperation) bool {
            if argument.Value is IInterpolatedStringHandlerCreationOperation direct {
                return HandlerCreationNeedsCoordination(direct, argument.Parameter)
            }
            if this.TryGetDirectHandlerCreation(argument.Value, out var unwrapped) {
                return HandlerCreationNeedsCoordination(unwrapped!!, argument.Parameter)
            }
            return this.ContainsCoordinatedHandlerInSubtree(argument.Value, argument.Parameter)
        }

        private func ContainsCoordinatedHandlerInSubtree(operation IOperation?, parameter IParameterSymbol?) bool {
            if operation == nil {
                return false
            }
            if operation is IInterpolatedStringHandlerCreationOperation handlerOp {
                return HandlerCreationNeedsCoordination(handlerOp, parameter)
            }
            if operation is IInvocationOperation or
                IObjectCreationOperation or
                IPropertyReferenceOperation or
                IAnonymousFunctionOperation or
                ILocalFunctionOperation {
                return false
            }
            for child in operation.ChildOperations {
                if this.ContainsCoordinatedHandlerInSubtree(child, parameter) {
                    return true
                }
            }
            return false
        }

        private func CallNeedsHandlerCoordination(operationArguments ImmutableArray[IArgumentOperation]) bool {
            if operationArguments.IsDefaultOrEmpty {
                return false
            }
            for argument in operationArguments {
                if this.ArgumentContainsCoordinatedHandler(argument) {
                    return true
                }
            }
            return false
        }

        private func CallNeedsHandlerCoordinationForSyntax(callSyntax Microsoft.CodeAnalysis.SyntaxNode?) bool {
            if callSyntax == nil {
                return false
            }
            return switch this.context.SemanticModel.GetOperation(callSyntax) {
                case invocationOp is IInvocationOperation: this.CallNeedsHandlerCoordination(invocationOp.Arguments)
                case creationOp is IObjectCreationOperation: this.CallNeedsHandlerCoordination(creationOp.Arguments)
                case propertyOp is IPropertyReferenceOperation: this.CallNeedsHandlerCoordination(propertyOp.Arguments)
                default: false
            }
        }

        private func CallRequiresHandlerBlockForSyntax(callSyntax Microsoft.CodeAnalysis.SyntaxNode?) bool {
            if callSyntax == nil {
                return false
            }
            return switch this.context.SemanticModel.GetOperation(callSyntax) {
                case invocationOp is IInvocationOperation: this.CallRequiresHandlerBlock(
                    callSyntax,
                    invocationOp.Arguments
                )
                case creationOp is IObjectCreationOperation: this.CallRequiresHandlerBlock(
                    callSyntax,
                    creationOp.Arguments
                )
                case propertyOp is IPropertyReferenceOperation: this.CallRequiresHandlerBlock(
                    callSyntax,
                    propertyOp.Arguments
                )
                default: false
            }
        }

        private func ContainsCallCoupledInterpolatedStringHandler(node Microsoft.CodeAnalysis.SyntaxNode?) bool {
            if node == nil {
                return false
            }
            for candidate in node.DescendantNodesAndSelf(
                descendIntoChildren: (child Microsoft.CodeAnalysis.SyntaxNode) -> !(
                    child is AnonymousFunctionExpressionSyntax ||
                        child is LocalFunctionStatementSyntax ||
                        child is ConditionalAccessExpressionSyntax
                )
            ) {
                if candidate is InvocationExpressionSyntax or
                    BaseObjectCreationExpressionSyntax or
                    ElementAccessExpressionSyntax or
                    ElementBindingExpressionSyntax {
                    if this.CallRequiresHandlerBlockForSyntax(candidate) {
                        return true
                    }
                }
            }
            return false
        }

        private func CallContainsInterpolatedStringHandler(operationArguments ImmutableArray[IArgumentOperation]) bool {
            if operationArguments.IsDefaultOrEmpty {
                return false
            }
            for argument in operationArguments {
                if ContainsHandlerCreationOperation(argument.Value) {
                    return true
                }
            }
            return false
        }

        private func CallContainsRefLikeHandler(operationArguments ImmutableArray[IArgumentOperation]) bool {
            if operationArguments.IsDefaultOrEmpty {
                return false
            }
            for argument in operationArguments {
                if this.ContainsRefLikeHandlerInSubtree(argument.Value) {
                    return true
                }
            }
            return false
        }

        private func ContainsRefLikeHandlerInSubtree(operation IOperation?) bool {
            if operation == nil {
                return false
            }
            if operation is IInterpolatedStringHandlerCreationOperation handlerOp {
                return TranslationContext
                    .GetRawCSharpOpType(handlerOp, RawRoslynTypeReason.OverloadResolution)
                    ?.IsRefLikeType == true
            }
            if operation is IInvocationOperation or
                IObjectCreationOperation or
                IPropertyReferenceOperation or
                IAnonymousFunctionOperation or
                ILocalFunctionOperation {
                return false
            }
            for child in operation.ChildOperations {
                if this.ContainsRefLikeHandlerInSubtree(child) {
                    return true
                }
            }
            return false
        }

        private func IsTopLevelEntryPointCall(node Microsoft.CodeAnalysis.SyntaxNode) bool -> !this
            .state
            .InTopLevelLambdaFrame &&
            this.entryType != nil &&
            SymbolEqualityComparer.Default.Equals(
                this.context.SemanticModel.GetEnclosingSymbol(node.SpanStart),
                this.context.Compilation.GetEntryPoint(default(CancellationToken))
            )

        private func ContainsDirectStandaloneRefLikeHandler(
            node Microsoft.CodeAnalysis.SyntaxNode?,
            allowRefLikeRoot bool = false
        ) bool {
            if node == nil {
                return false
            }
            if !allowRefLikeRoot {
                if node is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.AwaitExpressionSyntax or
                    IsPatternExpressionSyntax or
                    AnonymousFunctionExpressionSyntax or
                    MemberBindingExpressionSyntax or
                    ElementBindingExpressionSyntax {
                    return false
                }
                if node is Microsoft.CodeAnalysis.CSharp.Syntax.MemberAccessExpressionSyntax member &&
                    member.Parent is InvocationExpressionSyntax parentInv &&
                    object.ReferenceEquals(parentInv.Expression, member) {
                    return false
                }
                if node is ElementAccessExpressionSyntax && this.IsElementAssignmentTarget(node) {
                    return false
                }
                if this.CallRequiresHandlerBlockForSyntax(node) {
                    return false
                }
                if node is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax rootExpr &&
                    this
                        .context
                        .GetRawCSharpExpressionType(rootExpr, RawRoslynTypeReason.OverloadResolution)
                        ?.IsRefLikeType == true {
                    return false
                }
            }
            let HasDirectHandler = func(candidate Microsoft.CodeAnalysis.SyntaxNode) bool {
                for child in candidate.ChildNodes() {
                    if child is Microsoft.CodeAnalysis.CSharp.Syntax.InterpolatedStringExpressionSyntax ||
                        child is CastExpressionSyntax ||
                        (
                            child is Microsoft.CodeAnalysis.CSharp.Syntax.BinaryExpressionSyntax binary &&
                                binary.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddExpression)
                        ) {
                        if this.TryGetInterpolatedStringHandlerCreation(child, out var handlerOp) &&
                            TranslationContext
                                .GetRawCSharpOpType(handlerOp, RawRoslynTypeReason.OverloadResolution)
                                ?.IsRefLikeType == true {
                            return true
                        }
                    }
                }
                return false
            }
            let CanDescend = func(child Microsoft.CodeAnalysis.SyntaxNode) bool {
                if child is AnonymousFunctionExpressionSyntax or
                    LocalFunctionStatementSyntax or
                    Microsoft.CodeAnalysis.CSharp.Syntax.AwaitExpressionSyntax or
                    IsPatternExpressionSyntax {
                    return false
                }
                if this.CallRequiresHandlerBlockForSyntax(child) {
                    return false
                }
                if child is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax expr &&
                    expr is not Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                    if expr is Microsoft.CodeAnalysis.CSharp.Syntax.MemberAccessExpressionSyntax member &&
                        member.Parent is InvocationExpressionSyntax inv &&
                        object.ReferenceEquals(inv.Expression, member) {
                        return true
                    }
                    let childType = this.context.GetRawCSharpExpressionType(
                        expr,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    if childType != nil && !childType.IsRefLikeType {
                        return false
                    }
                }
                return true
            }
            let work = Queue[Microsoft.CodeAnalysis.SyntaxNode]()
            work.Enqueue(node)
            while work.Count > 0 {
                let current = work.Dequeue()
                if HasDirectHandler(current) {
                    return true
                }
                for child in current.ChildNodes() {
                    if CanDescend(child) {
                        work.Enqueue(child)
                    }
                }
            }
            return false
        }

        private func TryWrapTopLevelStandaloneHandlerConsumer(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            out result GExpression?
        ) bool {
            result = nil
            if !this.IsTopLevelEntryPointCall(expression) || !this.ContainsDirectStandaloneRefLikeHandler(expression) {
                return false
            }
            this.PredeclareTopLevelFrameOutVariables(expression)
            let frameStmts = List[GStatement]()
            let replacements = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            let outerSpillPrologue = this.state.PendingSpillPrologue
            let prevFrame = this.state.InTopLevelLambdaFrame
            let prevCaptures = this.state.ActiveCallSiteHandlerCaptures
            this.state.PendingSpillPrologue = frameStmts
            this.state.InTopLevelLambdaFrame = true
            this.state.ActiveCallSiteHandlerCaptures = nil
            let embedded = this.HoistAssignmentsInOrder(expression, includeSelf: true, frameStmts, replacements)
            try {
                let innerExpr = this.TranslateExpression(expression)
                let returnsVoid = this
                    .context
                    .GetRawCSharpExpressionType(expression, RawRoslynTypeReason.OverloadResolution)
                    ?.SpecialType == SpecialType.System_Void
                if returnsVoid {
                    frameStmts.Add(ExpressionStatement(innerExpr, isVoid: true))
                } else {
                    frameStmts.Add(ReturnStatement(innerExpr))
                }
                result = InvocationExpression(
                    ParenthesizedExpression(
                        LambdaExpression(Array.Empty[Parameter](), blockBody: BlockStatement(frameStmts))
                    ),
                    Array.Empty[GExpression]()
                )
            } finally {
                this.ReleaseHoistedAssignments(embedded, replacements)
                this.state.ActiveCallSiteHandlerCaptures = prevCaptures
                this.state.InTopLevelLambdaFrame = prevFrame
                this.state.PendingSpillPrologue = outerSpillPrologue
            }
            return true
        }

        private func IsInCoordinatedHandlerCallOrHole(
            node Microsoft.CodeAnalysis.SyntaxNode,
            root Microsoft.CodeAnalysis.SyntaxNode?
        ) bool {
            if this.IsInInterpolatedStringHandlerHole(node, root) {
                return true
            }
            for var current Microsoft.CodeAnalysis.SyntaxNode? = node.Parent;
                current != nil && (root == nil || root.Span.Contains(current.Span));
                current = current!!.Parent {
                if current is InvocationExpressionSyntax or
                    BaseObjectCreationExpressionSyntax or
                    ElementAccessExpressionSyntax or
                    ElementBindingExpressionSyntax {
                    if this.CallRequiresHandlerBlockForSyntax(current) {
                        return true
                    }
                }
                if current is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assign &&
                    Unparenthesize(assign.Left) is ElementAccessExpressionSyntax leftElem &&
                    this.CallRequiresHandlerBlockForSyntax(leftElem) {
                    return true
                }
                if current == root {
                    break
                }
            }
            return false
        }

        private func WrapBlockStatementsInTopLevelLambda(statements List[GStatement]) GStatement -> ExpressionStatement(
            InvocationExpression(
                ParenthesizedExpression(
                    LambdaExpression(Array.Empty[Parameter](), blockBody: BlockStatement(statements))
                ),
                Array.Empty[GExpression]()
            ),
            isVoid: true
        )

        private func IsInInterpolatedStringHandlerHole(
            node Microsoft.CodeAnalysis.SyntaxNode,
            root Microsoft.CodeAnalysis.SyntaxNode?
        ) bool {
            for var current Microsoft.CodeAnalysis.SyntaxNode? = node;
                current != nil && current != root;
                current = current!!.Parent {
                if current is InterpolationSyntax interp {
                    var handlerNode Microsoft.CodeAnalysis.SyntaxNode? = interp.Parent
                    while handlerNode != nil {
                        if this.TryGetInterpolatedStringHandlerCreation(handlerNode, out _) {
                            return true
                        }
                        if handlerNode.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.BinaryExpressionSyntax binary &&
                            binary.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AddExpression) {
                            handlerNode = binary
                            continue
                        }
                        if handlerNode.Parent is CastExpressionSyntax or
                            Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                            handlerNode = handlerNode.Parent
                            continue
                        }
                        break
                    }
                }
            }
            return false
        }

        private func GetCoordinatedElementAssignmentRhsType(
            leftElement ElementAccessExpressionSyntax,
            assignment Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax,
            rhsExpr GExpression?
        ) GTypeReference? {
            let targetSymbol = this.GetProjectedAssignmentTarget(
                leftElement,
                this.context.GetSymbolInfo(leftElement).Symbol
            )
            if this.TryGetEmittedNonNullGenericSlotType(
                targetSymbol,
                assignment.Right.GetLocation(),
                out var nonNullSlotType
            ) {
                return nonNullSlotType
            }
            let targetType = this.GetAssignmentTargetType(leftElement, targetSymbol)
            if targetType == nil {
                return nil
            }
            var mapped = this.typeMapper.Map(targetType, this.context, assignment.Right.GetLocation())
            if mapped != nil &&
                !mapped.IsNullable &&
                targetType.IsReferenceType &&
                (
                    this.LocalStoreAcceptsNil(targetSymbol) ||
                        (targetSymbol is IPropertySymbol indexer && this.ShouldPromoteToNullableReference(indexer)) ||
                        (
                            this.ElementStoreSlotAcceptsNil(leftElement) &&
                                !this.FlowsThroughUserDefinedConversion(assignment.Right)
                        ) ||
                        this.IsNullablePromotedValue(assignment.Right) ||
                        IsNullOrSuppressedNull(assignment.Right)
                ) {
                mapped = MakeNullable(mapped)
            }
            return mapped
        }

        private func TryTranslateCoordinatedElementIncDecExpression(
            operand Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            operatorText string,
            isPrefix bool,
            out result GExpression?
        ) bool {
            result = nil
            if Unparenthesize(operand) is not ElementAccessExpressionSyntax leftElement ||
                this.context.SemanticModel.GetOperation(leftElement) is not IPropertyReferenceOperation propOp ||
                !this.CallRequiresHandlerBlock(leftElement, propOp.Arguments) {
                return false
            }
            this.PredeclareBlockCallOutVariables(leftElement.ArgumentList)
            result = this.TranslateWithCoordinatedHandlers(
                leftElement,
                leftElement.Expression,
                propOp.Arguments,
                isExtensionReceiverInArgs: false,
                nullableThisExtension: false,
                () -> cast[GExpression](
                    IncrementDecrementExpression(
                        this.TranslateElementAccessCore(leftElement),
                        operatorText,
                        isPrefix: isPrefix
                    )
                )
            )
            return true
        }

        private func TryTranslateCoordinatedElementIncDecStatement(
            operand Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            operatorText string,
            out result GStatement?
        ) bool {
            result = nil
            if Unparenthesize(operand) is not ElementAccessExpressionSyntax leftElement ||
                this.context.SemanticModel.GetOperation(leftElement) is not IPropertyReferenceOperation propOp ||
                !this.CallRequiresHandlerBlock(leftElement, propOp.Arguments) {
                return false
            }
            this.PredeclareBlockCallOutVariables(leftElement.ArgumentList)
            let statements = List[GStatement]()
            let _ = this.BuildCoordinatedHandlerCall(
                leftElement,
                leftElement.Expression,
                propOp.Arguments,
                isExtensionReceiverInArgs: false,
                nullableThisExtension: false,
                statements,
                () -> {
                    statements.Add(
                        IncrementDecrementStatement(this.TranslateElementAccessCore(leftElement), operatorText)
                    )
                    return LiteralExpression.Null()
                }
            )
            if this.IsTopLevelEntryPointCall(leftElement) &&
                (
                    statements
                        .OfType[LocalDeclarationStatement]()
                        .Any((s LocalDeclarationStatement) -> s.IsRefAlias || s.IsReadOnlyRefAlias) ||
                        this.CallContainsRefLikeHandler(propOp.Arguments)
                ) {
                result = this.WrapBlockStatementsInTopLevelLambda(statements)
            } else {
                result = BlockStatement(statements)
            }
            return true
        }

        private func CallRequiresHandlerBlock(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode,
            operationArguments ImmutableArray[IArgumentOperation]
        ) bool -> this.CallNeedsHandlerCoordination(operationArguments) ||
            this.CallContainsInterpolatedStringHandler(operationArguments)

        private func CallRequiresDefensiveCopyOnReadOnlyReceiver(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode,
            recvType ITypeSymbol?
        ) bool {
            if recvType == nil || recvType.IsReferenceType || recvType.IsReadOnly {
                return false
            }
            return switch this.context.SemanticModel.GetOperation(callSyntax) {
                case inv is IInvocationOperation: !inv.TargetMethod.IsReadOnly
                case propOp is IPropertyReferenceOperation: if this.IsElementAssignmentTarget(callSyntax) {
                    if propOp.Property.ReturnsByRef || propOp.Property.ReturnsByRefReadonly {
                        propOp.Property.GetMethod?.IsReadOnly != true
                    } else if propOp.Property.SetMethod != nil {
                        let isCompoundOrIncDec = callSyntax.Parent is Microsoft
                            .CodeAnalysis
                            .CSharp
                            .Syntax
                            .AssignmentExpressionSyntax assign &&
                            !assign.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) ||
                            callSyntax.Parent is PostfixUnaryExpressionSyntax or
                            PrefixUnaryExpressionSyntax
                        !propOp.Property.SetMethod!!.IsReadOnly ||
                            (isCompoundOrIncDec && propOp.Property.GetMethod?.IsReadOnly != true)
                    } else {
                        propOp.Property.GetMethod?.IsReadOnly != true
                    }
                } else {
                    propOp.Property.GetMethod?.IsReadOnly != true
                }
                default: false
            }
        }

        private func CallRequiresDeferredReceiverAssertion(invocation InvocationExpressionSyntax) bool {
            let key = (this.context.SemanticModel, invocation)
            if !this.deferredReceiverAssertions.TryGetValue(key, out var required) {
                required = this.ComputeDeferredReceiverAssertion(invocation)
                this.deferredReceiverAssertions[key] = required
            }
            return required
        }

        private func ComputeDeferredReceiverAssertion(invocation InvocationExpressionSyntax) bool {
            if this.IsWithinExpressionTreeLambda(invocation) ||
                this.context.SemanticModel.GetOperation(invocation) is not IInvocationOperation op ||
                op.TargetMethod.IsStatic ||
                op.TargetMethod.IsExtensionMethod ||
                op.TargetMethod.MethodKind == MethodKind.LocalFunction {
                return false
            }
            if !op.Arguments.Any(
                (argument IArgumentOperation) ->
                argument.ArgumentKind != ArgumentKind.DefaultValue &&
                    argument.Value.Syntax is not AnonymousFunctionExpressionSyntax &&
                    !this.OperandEffectIsAtMostNullDereference(argument.Value)
            ) {
                return false
            }
            return this.AdmitsDeferredReceiverCheck(
                invocation,
                this.GetInvocationReceiverSyntax(invocation, op.TargetMethod),
                seamKeepsConditionalGuard: true
            )
        }

        /// Issue #6016: the one eligibility rule for evaluating operands before an asserted
        /// receiver's check. The receiver must be asserted and definitely a reference type:
        /// capturing a struct (or an unconstrained `T`) copies it, so a mutating call would
        /// update the copy. A receiver that is or contains a `?.` member or element binding,
        /// or an access inside a conditional access's `WhenNotNull`, cannot be hoisted out of
        /// its guard by the store and element seam, so it keeps the inline form. The call seam
        /// (`TranslateWithLocalAssignmentSeam`) translates inside the guard, so it passes
        /// [`seamKeepsConditionalGuard`](paramref) and keeps `a?.B!.M(Mark())` in C# order.
        private func AdmitsDeferredReceiverCheck(
            access Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            receiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            seamKeepsConditionalGuard bool = false
        ) bool {
            if receiver == nil ||
                receiver is ThisExpressionSyntax or
                BaseExpressionSyntax ||
                this.IsWithinExpressionTreeLambda(access) ||
                this
                    .context
                    .GetRawCSharpExpressionType(receiver, RawRoslynTypeReason.SyntaxDispatch)
                    ?.IsReferenceType != true {
                return false
            }
            if !seamKeepsConditionalGuard &&
                receiver
                    .DescendantNodesAndSelf(
                        descendIntoChildren: (
                            node Microsoft.CodeAnalysis.SyntaxNode
                        ) -> node is not AnonymousFunctionExpressionSyntax
                    )
                    .Any(
                        (node Microsoft.CodeAnalysis.SyntaxNode) -> node is MemberBindingExpressionSyntax or
                            ElementBindingExpressionSyntax
                    ) {
                return false
            }
            var child Microsoft.CodeAnalysis.SyntaxNode = access
            var parent = access.Parent
            while !seamKeepsConditionalGuard &&
                parent != nil &&
                parent is not Microsoft.CodeAnalysis.CSharp.Syntax.StatementSyntax &&
                parent is not AnonymousFunctionExpressionSyntax {
                if parent is ConditionalAccessExpressionSyntax conditional &&
                    object.ReferenceEquals(conditional.WhenNotNull, child) {
                    return false
                }
                child = parent
                parent = parent.Parent
            }
            let unwrappedReceiver = Unparenthesize(receiver)
            let suppressedReceiver = unwrappedReceiver is PostfixUnaryExpressionSyntax postfix &&
                postfix.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression)
            // A run-time null test that G# also narrows on, such as an early `return` when a parameter is
            // null, proves the receiver non-null whatever flows into it, so its check never fails.
            if !suppressedReceiver &&
                (
                    !this.ReceiverRequiresNonNullAssertion(receiver) ||
                        this.IsGSharpFlowNarrowedLocal(
                            unwrappedReceiver,
                            requireRoslynFlowNotNull: false,
                            requireRuntimeNonNullProof: true
                        )
                ) {
                return false
            }
            // Only the run-time value matters here, not its G# type: a receiver that C# proves non-null,
            // and whose emitted value is not nilable beyond its C# type, never fails its check, so the
            // order of the check is not observable. Roslyn reports a suppressed operand as non-null, so a
            // suppression gives no such proof. Without flow state (oblivious code), only a local that is
            // only ever assigned new objects is proven non-null.
            if suppressedReceiver {
                return true
            }
            let hasFlowState = this.context.HasFlowState(unwrappedReceiver)
            return hasFlowState &&
                !this.context.IsFlowNonNull(unwrappedReceiver) ||
                this.MayHoldNullDespiteCSharpFlow(
                    unwrappedReceiver!!,
                    HashSet[ISymbol](SymbolEqualityComparer.Default),
                    requireCreation: !hasFlowState
                )
        }

        // Whether `value` can be null at run time although C# flow proves it non-null: it is, or a local
        // that it reads was assigned, a value that is nilable beyond its C# type. A local's own G# type does
        // not matter here, only the values stored into it. With [`requireCreation`](paramref) there is no C#
        // flow proof, so every value must be an object, array or delegate creation.
        private func MayHoldNullDespiteCSharpFlow(
            value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            visited HashSet[ISymbol],
            requireCreation bool = false
        ) bool {
            let unwrapped = Unparenthesize(value)!!
            if this.context.GetSymbolInfo(unwrapped).Symbol is not ILocalSymbol local ||
                local.RefKind != RefKind.None ||
                local.DeclaringSyntaxReferences.Length != 1 ||
                local.DeclaringSyntaxReferences[0].GetSyntax() is not VariableDeclaratorSyntax declarator ||
                declarator.Initializer == nil ||
                declarator.Parent?.Parent is not LocalDeclarationStatementSyntax {
                if requireCreation {
                    return this
                        .context
                        .SemanticModel
                        .GetOperation(unwrapped) is not(
                            IObjectCreationOperation or
                                IArrayCreationOperation or
                                IAnonymousObjectCreationOperation or
                                IDelegateCreationOperation
                        )
                }
                return this.YieldsValueNilableBeyondItsCSharpType(unwrapped)
            }
            if !visited.Add(local) {
                return false
            }
            if this.MayHoldNullDespiteCSharpFlow(declarator.Initializer!!.Value, visited, requireCreation) {
                return true
            }
            let enclosing Microsoft
                .CodeAnalysis
                .SyntaxNode = declarator
                .Ancestors()
                .FirstOrDefault(
                    (node Microsoft.CodeAnalysis.SyntaxNode) -> node is MemberDeclarationSyntax or
                        Microsoft.CodeAnalysis.CSharp.Syntax.CompilationUnitSyntax
                ) ??
                declarator.AncestorsAndSelf().Last()
            for node in enclosing.DescendantNodes() {
                if node is ArgumentSyntax argument &&
                    argument.RefKindKeyword.RawKind != 0 &&
                    SymbolEqualityComparer.Default.Equals(
                        this.context.GetSymbolInfo(argument.Expression).Symbol,
                        local
                    ) {
                    return true
                }
                if node is Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax assignment &&
                    SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(assignment.Left).Symbol, local) &&
                    (
                        !assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) &&
                            !assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceAssignmentExpression) ||
                            this.MayHoldNullDespiteCSharpFlow(assignment.Right, visited, requireCreation)
                    ) {
                    return true
                }
            }
            return false
        }

        /// Issue #6016: C# evaluates an asserted instance receiver, then the
        /// index operands and stored value, and only then throws when the
        /// store, accessor or element access dereferences a null receiver.
        /// Returns the operands to evaluate before the receiver check, or
        /// `nil` when the access keeps its inline form.
        private func DeferredReceiverCheckOperands(
            access Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            assignment Microsoft.CodeAnalysis.CSharp.Syntax.AssignmentExpressionSyntax?
        ) List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]? {
            let receiver Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax? = switch access {
                case member is MemberAccessExpressionSyntax when assignment != nil: member.Expression
                case element is ElementAccessExpressionSyntax: element.Expression
                default: nil
            }
            if !this.AdmitsDeferredReceiverCheck(access, receiver) {
                return nil
            }
            let instanceAccess = switch this.context.SemanticModel.GetOperation(access) {
                case field is IFieldReferenceOperation: !field.Field.IsStatic
                case property is IPropertyReferenceOperation: !property.Property.IsStatic &&
                    !property.Property.ReturnsByRef &&
                    !property.Property.ReturnsByRefReadonly
                case _ is IArrayElementReferenceOperation: true
                default: false
            }
            if !instanceAccess {
                return nil
            }
            let operands = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            if access is ElementAccessExpressionSyntax elementAccess {
                for argument in elementAccess.ArgumentList.Arguments {
                    if argument.RefKindKeyword.RawKind != 0 ||
                        argument.NameColon != nil ||
                        argument.Expression is Microsoft.CodeAnalysis.CSharp.Syntax.RangeExpressionSyntax ||
                        argument.Expression.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.IndexExpression) {
                        return nil
                    }
                    operands.Add(argument.Expression)
                }
            }
            if assignment != nil {
                if assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.CoalesceAssignmentExpression) {
                    return nil
                }
                // A compound assignment reads through the receiver first, so
                // its value is evaluated after the check, as in C#.
                if assignment.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SimpleAssignmentExpression) {
                    if assignment.Right is RefExpressionSyntax {
                        return nil
                    }
                    operands.Add(assignment.Right)
                }
            }
            if operands.All(
                (operand Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) ->
                this.SeamOperandOperation(operand) is IOperation op && this.OperandEffectIsAtMostNullDereference(op)
            ) {
                return nil
            }
            let effectful = operands
                .Where(
                    (operand Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) ->
                    this.SeamOperandOperation(operand) is not IOperation op || !this.ArgumentIsInert(op)
                )
                .ToList()
            if effectful.Count == 0 ||
                effectful.Any(
                    (operand Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) ->
                    this.context.GetRawCSharpExpressionType(operand, RawRoslynTypeReason.SyntaxDispatch) == nil
                ) {
                return nil
            }
            return effectful
        }

        // Roslyn gives a suppression (`x!`) no operation of its own, so look through suppressions and
        // parentheses to the value they wrap.
        private func SeamOperandOperation(operand Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) IOperation? {
            var current = operand
            while true {
                if current is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax parenthesized {
                    current = parenthesized.Expression
                } else if current is PostfixUnaryExpressionSyntax postfix &&
                    postfix.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression) {
                    current = postfix.Operand
                } else {
                    return this.context.SemanticModel.GetOperation(current)
                }
            }
        }

        /// Issue #6016: captures the receiver without its assertion, then the
        /// effectful operands in evaluation order, so the access built by
        /// [`translate`](paramref) checks the receiver after them, as C# does.
        private func TranslateWithDeferredReceiverCheck(
            access Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            operands List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax],
            statements List[GStatement],
            translate() -> GExpression?
        ) GExpression? {
            let receiver = if access is MemberAccessExpressionSyntax member {
                member.Expression
            } else {
                cast[ElementAccessExpressionSyntax](access).Expression
            }
            let outerSpillPrologue List[GStatement]? = this.state.PendingSpillPrologue
            this.state.PendingSpillPrologue = statements
            let replacements = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            var receiverRegistered = false
            try {
                let rawReceiver = this.TranslateExpression(receiver)
                let capturedReceiver = WithoutNonNullAssertion(rawReceiver)
                let receiverName = this.NewSpillName()
                statements.Add(
                    LocalDeclarationStatement(BindingKind.Let, receiverName, type: nil, initializer: capturedReceiver)
                )
                this
                    .state
                    .HoistedHandlerReceivers[receiver] = (
                        IdentifierExpression(receiverName),
                        !object.ReferenceEquals(rawReceiver, capturedReceiver)
                    )
                receiverRegistered = true
                for operand in operands {
                    let value = this.TranslateExpression(operand)
                    let temp = this.NewSpillName()
                    statements.Add(LocalDeclarationStatement(BindingKind.Let, temp, type: nil, initializer: value))
                    this.state.HoistedExpressionValues[operand] = IdentifierExpression(temp)
                    replacements.Add(operand)
                }
                return translate()
            } finally {
                if receiverRegistered {
                    this.state.HoistedHandlerReceivers.Remove(receiver)
                }
                for replacement in replacements {
                    this.state.HoistedExpressionValues.Remove(replacement)
                }
                this.state.PendingSpillPrologue = outerSpillPrologue
            }
        }

        private func ArgumentIsInert(value IOperation) bool -> switch value {
            case _ is IOperation{ConstantValue: {HasValue: true}}: true
            case _ is ILiteralOperation or IDefaultValueOperation or IAnonymousFunctionOperation: true
            case delegateCreation is IDelegateCreationOperation when delegateCreation.Target is IAnonymousFunctionOperation: true
            case _ is ILocalReferenceOperation or IParameterReferenceOperation: true
            case field is IFieldReferenceOperation: field.Field.IsConst
            case property is IPropertyReferenceOperation when property.Property.Name == "Length" &&
                property.Property.ContainingType.SpecialType == SpecialType.System_String &&
                property.Instance is {} instance &&
                instance.Syntax is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax receiver &&
                !Unparenthesize(receiver).IsKind(
                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.SuppressNullableWarningExpression
                ) &&
                this.context.IsFlowNonNull(receiver) &&
                !this.EmittedValueIsNilableBeyondItsCSharpType(receiver):
            this.ArgumentIsInert(instance)
            case binary is IBinaryOperation when binary.OperatorMethod == nil &&
                !binary.IsChecked &&
                binary.OperatorKind != BinaryOperatorKind.Divide &&
                binary.OperatorKind != BinaryOperatorKind.Remainder &&
                this
                    .context
                    .GetRawCSharpOperationType(binary, RawRoslynTypeReason.SyntaxDispatch)
                    ?.SpecialType != SpecialType.System_String &&
                this
                    .context
                    .GetRawCSharpOperationType(binary, RawRoslynTypeReason.SyntaxDispatch)
                    ?.TypeKind != TypeKind.Delegate &&
                this
                    .context
                    .GetRawCSharpOperationType(binary, RawRoslynTypeReason.SyntaxDispatch)
                    ?.TypeKind != TypeKind.Dynamic &&
                this
                    .context
                    .GetRawCSharpOperationType(binary.LeftOperand, RawRoslynTypeReason.SyntaxDispatch)
                    ?.TypeKind != TypeKind.Dynamic &&
                this
                    .context
                    .GetRawCSharpOperationType(binary.RightOperand, RawRoslynTypeReason.SyntaxDispatch)
                    ?.TypeKind != TypeKind.Dynamic:
            this.ArgumentIsInert(binary.LeftOperand) && this.ArgumentIsInert(binary.RightOperand)
            case unary is IUnaryOperation when unary.OperatorMethod == nil &&
                !unary.IsChecked &&
                this
                    .context
                    .GetRawCSharpOperationType(unary.Operand, RawRoslynTypeReason.SyntaxDispatch)
                    ?.TypeKind != TypeKind.Dynamic:
            this.ArgumentIsInert(unary.Operand)
            case declaration is IDeclarationExpressionOperation: this.ArgumentIsInert(declaration.Expression)
            case conversion is IConversionOperation when conversion.IsImplicit &&
                !conversion.IsChecked &&
                !conversion.Conversion.IsUserDefined &&
                (
                    conversion.Operand is ILiteralOperation{ConstantValue: {HasValue: true, Value: nil}} ||
                        conversion.Operand is IDefaultValueOperation ||
                        conversion.Conversion.IsIdentity ||
                        conversion.Conversion.IsReference ||
                        conversion.Conversion.IsNumeric ||
                        conversion.Conversion.IsNullable
                ): this.ArgumentIsInert(conversion.Operand)
            default: false
        }

        /// Issue #6016: whether evaluating [`value`](paramref) can have no observable effect other than a
        /// `NullReferenceException`. When every operand of a call, store or element access is such a value,
        /// checking the receiver before them is indistinguishable from C#'s order, so the access keeps its
        /// inline form. One rule for the call seam and the store and element seam.
        private func OperandEffectIsAtMostNullDereference(value IOperation) bool -> switch value {
            case _ is IInstanceReferenceOperation: true
            case field is IFieldReferenceOperation when !field.Field.IsStatic && field.Instance != nil:
            this.OperandEffectIsAtMostNullDereference(field.Instance!!)
            case property is IPropertyReferenceOperation when property.Arguments.IsEmpty &&
                property.Instance != nil &&
                this.PropertyGetterIsAutoImplemented(property.Property):
            this.OperandEffectIsAtMostNullDereference(property.Instance!!)
            case conversion is IConversionOperation when !conversion.IsChecked &&
                !conversion.Conversion.IsUserDefined &&
                (
                    conversion.IsTryCast ||
                        conversion.IsImplicit &&
                        (conversion.Conversion.IsIdentity || conversion.Conversion.IsReference)
                ): this.OperandEffectIsAtMostNullDereference(conversion.Operand)
            case creation is IArrayCreationOperation when creation.DimensionSizes.All(
                (size IOperation) -> size.ConstantValue.HasValue &&
                    size.ConstantValue.Value is int dimension &&
                    dimension >= 0
            ): creation.Initializer == nil ||
                creation
                    .Initializer!!
                    .ElementValues
                    .All((element IOperation) -> this.OperandEffectIsAtMostNullDereference(element))
            default: this.ArgumentIsInert(value)
        }

        // A source property whose getter is compiler-generated: an auto-property or a record's
        // positional property. Its read only loads the backing field.
        private func PropertyGetterIsAutoImplemented(property IPropertySymbol) bool {
            if property.IsVirtual ||
                property.IsOverride ||
                property.IsAbstract ||
                property.IsStatic ||
                property.GetMethod == nil ||
                property.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                return false
            }
            for reference in property.DeclaringSyntaxReferences {
                let syntax = reference.GetSyntax()
                if syntax is Microsoft.CodeAnalysis.CSharp.Syntax.ParameterSyntax {
                    continue
                }
                if syntax is not Microsoft.CodeAnalysis.CSharp.Syntax.PropertyDeclarationSyntax declaration {
                    return false
                }
                if declaration.ExpressionBody != nil {
                    if !this.GetterOnlyReadsAField(declaration.ExpressionBody!!.Expression, property.ContainingType) {
                        return false
                    }
                    continue
                }
                if declaration.AccessorList == nil {
                    return false
                }
                for accessor in declaration.AccessorList!!.Accessors {
                    if accessor.Body == nil && accessor.ExpressionBody == nil {
                        continue
                    }
                    let isGetter = accessor.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.GetAccessorDeclaration)
                    let read Microsoft
                        .CodeAnalysis
                        .CSharp
                        .Syntax
                        .ExpressionSyntax? = if accessor.ExpressionBody != nil {
                            accessor.ExpressionBody!!.Expression
                        } else if accessor.Body!!.Statements.Count == 1 &&
                            accessor
                                .Body!!
                                .Statements[0] is Microsoft
                                .CodeAnalysis
                                .CSharp
                                .Syntax
                                .ReturnStatementSyntax returnStatement {
                            returnStatement.Expression
                        } else {
                            default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
                        }
                    if !isGetter || !this.GetterOnlyReadsAField(read, property.ContainingType) {
                        return false
                    }
                }
            }
            return true
        }

        // A getter body such as `=> field` or `{ return this.field; }` reads a field of its own type and has no
        // other effect.
        private func GetterOnlyReadsAField(
            read Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            containingType INamedTypeSymbol
        ) bool {
            let unwrapped = Unparenthesize(read)
            let name string? = switch unwrapped {
                case identifier is IdentifierNameSyntax: identifier.Identifier.ValueText
                case member is MemberAccessExpressionSyntax when member.Expression is ThisExpressionSyntax &&
                    member.Name is IdentifierNameSyntax: member.Name.Identifier.ValueText
                default: default(string?)
            }
            return name != nil && containingType.GetMembers(name).Any((member ISymbol) -> member is IFieldSymbol)
        }

        private func GetInvocationReceiverSyntax(invocation InvocationExpressionSyntax, method IMethodSymbol) Microsoft
            .CodeAnalysis
            .CSharp
            .Syntax
            .ExpressionSyntax? {
            if method.MethodKind == MethodKind.DelegateInvoke {
                if invocation.Expression is MemberAccessExpressionSyntax member &&
                    member.Name.Identifier.ValueText == "Invoke" {
                    return member.Expression
                }
                return if invocation.Expression is not MemberBindingExpressionSyntax {
                    invocation.Expression
                } else {
                    default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
                }
            }
            return if !method.IsStatic &&
                method.MethodKind != MethodKind.LocalFunction &&
                invocation.Expression is MemberAccessExpressionSyntax member {
                member.Expression
            } else {
                default(Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?)
            }
        }

        private func TryGetCoordinatedInvocationCall(
            invocation InvocationExpressionSyntax,
            out operationArguments ImmutableArray[IArgumentOperation],
            out receiverSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            out isExtensionReceiverInArgs bool,
            out nullableThisExtension bool,
            deferReceiverAssertion bool = false
        ) bool {
            operationArguments = default(ImmutableArray[IArgumentOperation])
            receiverSyntax = nil
            isExtensionReceiverInArgs = false
            nullableThisExtension = false
            if this.context.SemanticModel.GetOperation(invocation) is not IInvocationOperation invocationOp ||
                (!deferReceiverAssertion && !this.CallRequiresHandlerBlock(invocation, invocationOp.Arguments)) {
                return false
            }
            operationArguments = invocationOp.Arguments
            let targetMethod = invocationOp.TargetMethod
            if targetMethod.IsExtensionMethod {
                isExtensionReceiverInArgs = true
                if invocation.Expression is MemberAccessExpressionSyntax extMember {
                    nullableThisExtension = this.MemberBindsToNullableThisExtension(extMember)
                }
                return true
            }
            receiverSyntax = this.GetInvocationReceiverSyntax(invocation, targetMethod)
            return true
        }

        private func IsOperationReadOnlyStorage(op IOperation) bool -> switch op {
            case localRef is ILocalReferenceOperation: localRef.Local.IsConst ||
                localRef.Local.RefKind == RefKind.In ||
                localRef.Local.RefKind == RefKind.RefReadOnly ||
                !this.IsSymbolReassigned(localRef.Local, this.state.CurrentBodyScope)
            case paramRef is IParameterReferenceOperation: paramRef.Parameter.RefKind == RefKind.In ||
                paramRef.Parameter.RefKind == RefKind.RefReadOnly ||
                paramRef.Parameter.RefKind == RefKind.RefReadOnlyParameter ||
                !this.IsSymbolReassigned(paramRef.Parameter, this.state.CurrentBodyScope)
            case fieldRef is IFieldReferenceOperation: fieldRef.Field.IsReadOnly ||
                (
                    fieldRef.Instance != nil &&
                        TranslationContext
                            .GetRawCSharpOpType(fieldRef.Instance!!, RawRoslynTypeReason.OverloadResolution)
                            ?.IsValueType == true &&
                        this.IsOperationReadOnlyStorage(fieldRef.Instance!!)
                )
            case _ is IArrayElementReferenceOperation: false
            case condOp is IConditionalOperation when condOp.IsRef: this.IsOperationReadOnlyStorage(condOp.WhenTrue) ||
                (condOp.WhenFalse != nil && this.IsOperationReadOnlyStorage(condOp.WhenFalse!!))
            case propRef is IPropertyReferenceOperation: propRef.Property.ReturnsByRefReadonly
            case invRef is IInvocationOperation: invRef.TargetMethod.ReturnsByRefReadonly
            default: true
        }

        private func CanCaptureValueTypeAsRefAlias(
            syntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            out isReadOnly bool
        ) bool {
            isReadOnly = false
            let op = this.context.SemanticModel.GetOperation(Unparenthesize(syntax) ?? syntax)
            if op == nil {
                return false
            }
            if this.IsReadOnlyAddressableStorageOperation(op) {
                isReadOnly = this.IsOperationReadOnlyStorage(op)
                return op is ILocalReferenceOperation or
                    IParameterReferenceOperation or
                    IFieldReferenceOperation or
                    IArrayElementReferenceOperation ||
                    (op is IConditionalOperation condOp && condOp.IsRef) ||
                    (
                        op is IPropertyReferenceOperation propOp &&
                            (propOp.Property.ReturnsByRef || propOp.Property.ReturnsByRefReadonly)
                    ) ||
                    (
                        op is IInvocationOperation invOp &&
                            (invOp.TargetMethod.ReturnsByRef || invOp.TargetMethod.ReturnsByRefReadonly)
                    )
            }
            return false
        }

        private func TryUnwrapPackedParamsElements(
            operation IOperation?,
            out elements ImmutableArray[IOperation]
        ) bool {
            var packedValue = operation
            while packedValue is IConversionOperation packedConv {
                packedValue = packedConv.Operand
            }
            switch packedValue {
                case arrayOp is IArrayCreationOperation: {
                    elements = arrayOp.Initializer?.ElementValues ?? ImmutableArray[IOperation].Empty
                    return true
                }
                case collOp is ICollectionExpressionOperation: {
                    elements = collOp.Elements
                    return true
                }
                default: {
                    elements = ImmutableArray[IOperation].Empty
                    return false
                }
            }
        }

        private func TranslateWithPrologueAssignments(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            prologue List[GStatement],
            translate() -> GExpression?
        ) GExpression? {
            let replacements = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            let embedded = this.HoistAssignmentsInOrder(expression, includeSelf: true, prologue, replacements)
            try {
                return translate()
            } finally {
                this.ReleaseHoistedAssignments(embedded, replacements)
            }
        }

        private func GetCapturedArgumentTempType(
            parameter IParameterSymbol?,
            site Microsoft.CodeAnalysis.SyntaxNode
        ) GTypeReference? {
            if parameter == nil {
                return nil
            }
            if parameter.IsParams {
                let carrierType = this.typeMapper.Map(
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    this.context,
                    site.GetLocation()
                )
                return this.PromoteIfUsedAsNullable(carrierType, parameter)
            }
            if this.TryGetEmittedNonNullGenericSlotType(parameter, site.GetLocation(), out var nonNullSlotType) {
                return nonNullSlotType
            }
            var mapped GTypeReference? = this
                .MapParameter(parameter, site, spellingLocation: site.GetLocation(), includeDefault: false)
                .Type
            if site is ArgumentSyntax argument &&
                this.context.SemanticModel.GetOperation(argument) is IArgumentOperation{Parent: {} call} {
                mapped = this.ProjectThroughCallTypeArguments(mapped, parameter, call)
            } else if site.FirstAncestorOrSelf[InvocationExpressionSyntax]() is {} invocation &&
                this.context.SemanticModel.GetOperation(invocation) is IInvocationOperation call {
                mapped = this.ProjectThroughCallTypeArguments(mapped, parameter, call)
            }
            let exprSyntax = (site as ArgumentSyntax)?.Expression ??
                (site as Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax)
            if mapped != nil &&
                !mapped.IsNullable &&
                TranslationContext
                    .GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                    .IsReferenceType &&
                !this.TargetWillRemainNonNullableReference(
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    parameter,
                    exprSyntax
                ) {
                mapped = MakeNullable(mapped)
            }
            return mapped
        }

        private func TranslateWithCoordinatedHandlers(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode,
            receiverSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            operationArguments ImmutableArray[IArgumentOperation],
            isExtensionReceiverInArgs bool,
            nullableThisExtension bool,
            translateCall() -> GExpression,
            overrideExtReceiver GExpression? = nil,
            overrideExtReceiverType ITypeSymbol? = nil,
            deferReceiverAssertion bool = false,
            overrideExtReceiverIsReadOnlyAlias bool = false,
            receiverPrologue IReadOnlyList[GStatement]? = nil
        ) GExpression {
            let prologue = List[GStatement]()
            let callExpr = this.BuildCoordinatedHandlerCall(
                callSyntax,
                receiverSyntax,
                operationArguments,
                isExtensionReceiverInArgs,
                nullableThisExtension,
                prologue,
                translateCall,
                overrideExtReceiver,
                overrideExtReceiverType,
                deferReceiverAssertion,
                overrideExtReceiverIsReadOnlyAlias
            )
            // The receiver bridge precedes the handlers, inside any top-level wrapper lambda.
            if receiverPrologue != nil {
                prologue.InsertRange(0, receiverPrologue)
            }
            if prologue.Count == 0 {
                return callExpr
            }
            let block = BlockExpression(prologue, callExpr)
            if this.IsTopLevelEntryPointCall(callSyntax) &&
                (
                    prologue
                        .OfType[LocalDeclarationStatement]()
                        .Any((s LocalDeclarationStatement) -> s.IsRefAlias || s.IsReadOnlyRefAlias) ||
                        this.CallContainsRefLikeHandler(operationArguments)
                ) {
                let statements = block.Statements.ToList()
                let callOp = this.context.SemanticModel.GetOperation(callSyntax)
                let (returnsByRef, returnsByRefReadonly, refReturnType) = switch callOp {
                    case inv is IInvocationOperation: (
                        inv.TargetMethod.ReturnsByRef,
                        inv.TargetMethod.ReturnsByRefReadonly,
                        TranslationContext.GetRawCSharpReturnType(
                            inv.TargetMethod,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
                    case prop is IPropertyReferenceOperation when !this.IsElementAssignmentTarget(callSyntax): (
                        prop.Property.ReturnsByRef,
                        prop.Property.ReturnsByRefReadonly,
                        TranslationContext.GetRawCSharpPropertyType(
                            prop.Property,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
                    default: (false, false, default(ITypeSymbol?))
                }
                if returnsByRef || returnsByRefReadonly {
                    this.context.ReportUnsupported(
                        callSyntax,
                        "top-level ref-returning coordinated handler call has no canonical G# wrapper lambda (issue #5965)."
                    )
                }
                let returnsVoid = !returnsByRef &&
                    callSyntax is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax exprNode &&
                    this
                        .context
                        .GetRawCSharpExpressionType(exprNode, RawRoslynTypeReason.OverloadResolution)
                        ?.SpecialType == SpecialType.System_Void
                if let value = block.Value {
                    statements.Add(
                        if returnsVoid {
                            cast[GStatement](ExpressionStatement(value, isVoid: true))
                        } else {
                            cast[GStatement](ReturnStatement(value, isRef: returnsByRef))
                        }
                    )
                }
                let mappedRefReturnType = if returnsByRef && refReturnType != nil {
                    this.typeMapper.Map(refReturnType, this.context, callSyntax.GetLocation())
                } else {
                    default(GTypeReference?)
                }
                return InvocationExpression(
                    ParenthesizedExpression(
                        LambdaExpression(
                            Array.Empty[Parameter](),
                            blockBody: BlockStatement(statements),
                            returnType: mappedRefReturnType,
                            isFunctionLiteral: returnsByRef,
                            isRefReturn: returnsByRef
                        )
                    ),
                    Array.Empty[GExpression]()
                )
            }
            return block
        }

        private func BuildCoordinatedHandlerCall(
            callSyntax Microsoft.CodeAnalysis.SyntaxNode,
            receiverSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            operationArguments ImmutableArray[IArgumentOperation],
            isExtensionReceiverInArgs bool,
            nullableThisExtension bool,
            prologue List[GStatement],
            translateCall() -> GExpression,
            overrideExtReceiver GExpression? = nil,
            overrideExtReceiverType ITypeSymbol? = nil,
            deferReceiverAssertion bool = false,
            overrideExtReceiverIsReadOnlyAlias bool = false
        ) GExpression {
            let isSourceCallee = switch this.context.SemanticModel.GetOperation(callSyntax) {
                case invOp is IInvocationOperation: !invOp.TargetMethod.DeclaringSyntaxReferences.IsDefaultOrEmpty
                case ctorOp is IObjectCreationOperation: !(
                    ctorOp.Constructor?.DeclaringSyntaxReferences.IsDefaultOrEmpty ?? true
                )
                case propOp is IPropertyReferenceOperation: !propOp.Property.DeclaringSyntaxReferences.IsDefaultOrEmpty
                default: false
            }
            let captures = CallSiteHandlerCaptureState(isSourceCallee, callSyntax)
            let addedArguments = List[ArgumentSyntax]()
            let addedReceivers = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            let previousCaptures = this.state.ActiveCallSiteHandlerCaptures
            let outerSpillPrologue = this.state.PendingSpillPrologue
            this.state.PendingSpillPrologue = prologue
            try {
                // Capture call-site receiver once before evaluating arguments.
                if receiverSyntax != nil {
                    let receiverSymbol = this.context.GetSymbolInfo(receiverSyntax).Symbol
                    if receiverSyntax is ThisExpressionSyntax || receiverSyntax is BaseExpressionSyntax {
                        captures.ReceiverExpr = ThisExpression()
                        captures.ReceiverType = this.context.GetRawCSharpExpressionType(
                            receiverSyntax,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        captures.ReceiverSyntax = receiverSyntax
                    } else if receiverSymbol is not INamedTypeSymbol && receiverSymbol is not INamespaceSymbol {
                        let recvType = this.context.GetRawCSharpExpressionType(
                            receiverSyntax,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        let rawTranslatedRecv = this.TranslateWithPrologueAssignments(
                            receiverSyntax,
                            prologue,
                            () -> this.TranslateExpression(receiverSyntax)
                        )!!
                        let translatedRecv = WithoutNonNullAssertion(rawTranslatedRecv)!!
                        let canSkipImmutableReceiverTemp = receiverSyntax is IdentifierNameSyntax &&
                            receiverSymbol is ILocalSymbol or
                            IParameterSymbol &&
                            recvType?.IsReferenceType == true &&
                            rawTranslatedRecv is IdentifierExpression &&
                            !this.IsSymbolReassigned(receiverSymbol, this.state.CurrentBodyScope) &&
                            !this.IsClosureAssignedVariable(receiverSymbol) &&
                            !this.ReceiverNeedsNullForgiveness(receiverSyntax, isDereferenceReceiver: true) &&
                            !this.YieldsValueNilableBeyondItsCSharpType(receiverSyntax)
                        if canSkipImmutableReceiverTemp {
                            captures.ReceiverExpr = translatedRecv
                            captures.ReceiverType = recvType
                            captures.ReceiverSyntax = receiverSyntax
                        } else {
                            let recvName = this.NewHandlerTempName()
                            let canAliasReceiverStorage = recvType != nil &&
                                !recvType.IsReferenceType &&
                                !(
                                    rawTranslatedRecv is NonNullAssertionExpression &&
                                        NullabilityImportAdapter.IsDeclaredNullable(recvType)
                                )
                            if canAliasReceiverStorage &&
                                this.CanCaptureValueTypeAsRefAlias(receiverSyntax, out var isReadOnlyRecv) &&
                                !(
                                    isReadOnlyRecv &&
                                        this.CallRequiresDefensiveCopyOnReadOnlyReceiver(callSyntax, recvType)
                                ) {
                                if recvType is ITypeParameterSymbol typeParam &&
                                    !typeParam.HasValueTypeConstraint &&
                                    !typeParam.IsReferenceType {
                                    let aliasName = this.NewHandlerTempName()
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            if isReadOnlyRecv { BindingKind.Let } else { BindingKind.Var },
                                            aliasName,
                                            type: nil,
                                            WithoutNonNullAssertion(translatedRecv),
                                            isRefAlias: !isReadOnlyRecv,
                                            isReadOnlyRefAlias: isReadOnlyRecv
                                        )
                                    )
                                    let mappedRecvType = this.typeMapper.Map(
                                        recvType,
                                        this.context,
                                        receiverSyntax.GetLocation()
                                    )
                                    let isValName = this.NewHandlerTempName()
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Let,
                                            isValName,
                                            type: nil,
                                            initializer: MemberAccessExpression(
                                                TypeOfExpression(mappedRecvType),
                                                "IsValueType"
                                            )
                                        )
                                    )
                                    let isValExpr = IdentifierExpression(isValName)
                                    let aliasExpr = IdentifierExpression(aliasName)
                                    let snapName = this.NewHandlerTempName()
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Var,
                                            snapName,
                                            type: nil,
                                            initializer: IfExpression(
                                                isValExpr,
                                                DefaultValueExpression(mappedRecvType),
                                                aliasExpr
                                            )
                                        )
                                    )
                                    let snapExpr = IdentifierExpression(snapName)
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            if isReadOnlyRecv { BindingKind.Let } else { BindingKind.Var },
                                            recvName,
                                            type: nil,
                                            IfExpression(isValExpr, aliasExpr, snapExpr),
                                            isRefAlias: !isReadOnlyRecv,
                                            isReadOnlyRefAlias: isReadOnlyRecv
                                        )
                                    )
                                } else {
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            if isReadOnlyRecv { BindingKind.Let } else { BindingKind.Var },
                                            recvName,
                                            type: nil,
                                            WithoutNonNullAssertion(translatedRecv),
                                            isRefAlias: !isReadOnlyRecv,
                                            isReadOnlyRefAlias: isReadOnlyRecv
                                        )
                                    )
                                }
                                captures.ReceiverIsRefAlias = !isReadOnlyRecv
                                captures.ReceiverIsReadOnlyAlias = isReadOnlyRecv
                            } else if canAliasReceiverStorage {
                                prologue.Add(
                                    LocalDeclarationStatement(
                                        BindingKind.Var,
                                        recvName,
                                        type: nil,
                                        initializer: translatedRecv
                                    )
                                )
                            } else {
                                let recvTempType GTypeReference? = if IsNullOrSuppressedNull(receiverSyntax) &&
                                    recvType != nil {
                                    MakeNullable(
                                        this.typeMapper.Map(recvType, this.context, receiverSyntax.GetLocation())
                                    )
                                } else {
                                    default(GTypeReference?)
                                }
                                prologue.Add(
                                    LocalDeclarationStatement(
                                        BindingKind.Let,
                                        recvName,
                                        type: recvTempType,
                                        initializer: translatedRecv
                                    )
                                )
                            }
                            let recvId = IdentifierExpression(recvName)
                            this
                                .state
                                .HoistedHandlerReceivers[receiverSyntax] = (
                                    recvId,
                                    !object.ReferenceEquals(rawTranslatedRecv, translatedRecv)
                                )
                            addedReceivers.Add(receiverSyntax)
                            captures.ReceiverExpr = recvId
                            captures.ReceiverType = recvType
                            captures.ReceiverSyntax = receiverSyntax
                        }
                    }
                } else if this.state.ConditionalReceiverReplacement != nil &&
                    (
                        (
                            callSyntax is InvocationExpressionSyntax invBind &&
                                invBind.Expression is MemberBindingExpressionSyntax
                        ) ||
                            callSyntax is ElementBindingExpressionSyntax
                    ) {
                    captures.ReceiverExpr = this.state.ConditionalReceiverReplacement
                } else if callSyntax is InvocationExpressionSyntax inv &&
                    (inv.Expression is IdentifierNameSyntax || inv.Expression is GenericNameSyntax) &&
                    this.context.GetSymbolInfo(inv).Symbol is IMethodSymbol{IsStatic: false} {
                    captures.ReceiverExpr = ThisExpression()
                }
                var lastCoordinatedIndex = -1
                for var idx = 0; idx < operationArguments.Length; idx++ {
                    if this.ArgumentContainsCoordinatedHandler(operationArguments[idx]) ||
                        this.ContainsRefLikeHandlerInSubtree(operationArguments[idx].Value) ||
                        ContainsHandlerCreationOperation(operationArguments[idx].Value) ||
                        (
                            operationArguments[idx]
                                .Value
                                .Syntax is Microsoft
                                .CodeAnalysis
                                .CSharp
                                .Syntax
                                .ExpressionSyntax argValExpr &&
                                CollectEmbeddedAssignments(argValExpr, includeSelf: true).Count > 0
                        ) {
                        lastCoordinatedIndex = idx
                    }
                }
                let hasDeferredCheckedReceiver = receiverSyntax != nil &&
                    receiverSyntax is not ThisExpressionSyntax &&
                    receiverSyntax is not BaseExpressionSyntax &&
                    this.state.HoistedHandlerReceivers.ContainsKey(receiverSyntax)
                let lastSpillIndex = if hasDeferredCheckedReceiver {
                    operationArguments.Length - 1
                } else {
                    lastCoordinatedIndex
                }
                this.state.ActiveCallSiteHandlerCaptures = captures
                for var i = 0; i <= lastSpillIndex; i++ {
                    let argOp = operationArguments[i]
                    if argOp.ArgumentKind == ArgumentKind.DefaultValue || IsEmptyParamsArgument(argOp) {
                        continue
                    }
                    if deferReceiverAssertion &&
                        lastCoordinatedIndex < 0 &&
                        argOp.Syntax is ArgumentSyntax lambdaArgument &&
                        Unparenthesize(lambdaArgument.Expression) is AnonymousFunctionExpressionSyntax lambda &&
                        this.IsExpressionTreeLambda(lambda) {
                        continue
                    }
                    if i == 0 && isExtensionReceiverInArgs && overrideExtReceiver != nil {
                        captures.Arguments[0] = CallSiteCapturedArgument(
                            overrideExtReceiver,
                            argOp.Parameter,
                            overrideExtReceiverType ??
                                TranslationContext.GetRawCSharpOpType(
                                    argOp.Value,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                            nil,
                            isRefAlias: overrideExtReceiverIsReadOnlyAlias,
                            isReadOnlyAlias: overrideExtReceiverIsReadOnlyAlias
                        )
                        continue
                    }
                    if i == 0 && isExtensionReceiverInArgs && argOp.Syntax is not ArgumentSyntax {
                        // Reduced extension receiver: recv.M(args)
                        if argOp.Syntax is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax extRecvExpr {
                            let extRecvType = this.context.GetRawCSharpExpressionType(
                                extRecvExpr,
                                RawRoslynTypeReason.OverloadResolution
                            )
                            let extRefKind = argOp.Parameter?.RefKind ?? RefKind.None
                            if extRecvExpr is ThisExpressionSyntax &&
                                (extRefKind != RefKind.None || extRecvType?.IsReferenceType == true) {
                                captures.Arguments[0] = CallSiteCapturedArgument(
                                    ThisExpression(),
                                    argOp.Parameter,
                                    TranslationContext.GetRawCSharpOpType(
                                        argOp.Value,
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    extRecvExpr,
                                    isRefAlias: false,
                                    isReadOnlyAlias: false
                                )
                            } else {
                                let translatedExtRecv = this.TranslateWithPrologueAssignments(
                                    extRecvExpr,
                                    prologue,
                                    () -> this.TranslateExpression(extRecvExpr)
                                )!!
                                let extName = this.NewHandlerTempName()
                                let bridgedReceiver = if extRefKind == RefKind.In &&
                                    argOp.Parameter?.ContainingSymbol is IMethodSymbol extension &&
                                    this.TryGetStaticExtensionHelper(extension, out _, out _) {
                                    this.BridgeInExtensionReceiver(extRecvExpr, translatedExtRecv, extension, prologue)
                                } else {
                                    translatedExtRecv
                                }
                                if bridgedReceiver is UnaryExpression{Operator: "in ", Operand: {} bridgedStorage} {
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Let,
                                            extName,
                                            type: nil,
                                            bridgedStorage,
                                            isRefAlias: true,
                                            isReadOnlyRefAlias: true
                                        )
                                    )
                                    let extId = IdentifierExpression(extName)
                                    this
                                        .state
                                        .HoistedHandlerReceivers[extRecvExpr] = (UnaryExpression("in ", extId), false)
                                    addedReceivers.Add(extRecvExpr)
                                    captures.Arguments[0] = CallSiteCapturedArgument(
                                        extId,
                                        argOp.Parameter,
                                        TranslationContext.GetRawCSharpParameterType(
                                            argOp.Parameter!!,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        extRecvExpr,
                                        isRefAlias: true,
                                        isReadOnlyAlias: true
                                    )
                                } else if extRefKind == RefKind.Ref {
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Var,
                                            extName,
                                            type: nil,
                                            WithoutNonNullAssertion(translatedExtRecv),
                                            isRefAlias: true
                                        )
                                    )
                                    let extId = IdentifierExpression(extName)
                                    this.state.HoistedHandlerReceivers[extRecvExpr] = (extId, false)
                                    addedReceivers.Add(extRecvExpr)
                                    captures.Arguments[0] = CallSiteCapturedArgument(
                                        extId,
                                        argOp.Parameter,
                                        extRecvType,
                                        extRecvExpr,
                                        isRefAlias: true,
                                        isReadOnlyAlias: false
                                    )
                                } else if (extRefKind == RefKind.In || extRefKind == RefKind.RefReadOnlyParameter) &&
                                    this.IsReadOnlyAddressableStorageOperation(argOp.Value) &&
                                    argOp.Parameter != nil &&
                                    SymbolEqualityComparer.IncludeNullability.Equals(
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        TranslationContext.GetRawCSharpParameterType(
                                            argOp.Parameter!!,
                                            RawRoslynTypeReason.OverloadResolution
                                        )
                                    ) {
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Let,
                                            extName,
                                            type: nil,
                                            WithoutNonNullAssertion(translatedExtRecv),
                                            isRefAlias: true,
                                            isReadOnlyRefAlias: true
                                        )
                                    )
                                    let extId = IdentifierExpression(extName)
                                    this.state.HoistedHandlerReceivers[extRecvExpr] = (extId, false)
                                    addedReceivers.Add(extRecvExpr)
                                    captures.Arguments[0] = CallSiteCapturedArgument(
                                        extId,
                                        argOp.Parameter,
                                        extRecvType,
                                        extRecvExpr,
                                        isRefAlias: true,
                                        isReadOnlyAlias: true
                                    )
                                } else {
                                    var tempType = if argOp.Parameter != nil {
                                        this.GetCapturedArgumentTempType(argOp.Parameter, extRecvExpr)
                                    } else {
                                        default(GTypeReference?)
                                    }
                                    if !nullableThisExtension &&
                                        tempType != nil &&
                                        !tempType.IsNullable &&
                                        (
                                            IsNullOrSuppressedNull(extRecvExpr) ||
                                                NullabilityImportAdapter.IsDeclaredNullable(extRecvType) ||
                                                this.ReceiverIsNullableReferenceFieldOrProperty(extRecvExpr) ||
                                                this.YieldsValueNilableBeyondItsCSharpType(extRecvExpr)
                                        ) {
                                        tempType = MakeNullable(tempType)
                                    }
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Let,
                                            extName,
                                            tempType,
                                            WithoutNonNullAssertion(translatedExtRecv)
                                        )
                                    )
                                    let extId = IdentifierExpression(extName)
                                    this
                                        .state
                                        .HoistedHandlerReceivers[extRecvExpr] = (
                                            extId,
                                            !nullableThisExtension && translatedExtRecv is NonNullAssertionExpression
                                        )
                                    addedReceivers.Add(extRecvExpr)
                                    captures.Arguments[0] = CallSiteCapturedArgument(
                                        extId,
                                        argOp.Parameter,
                                        extRecvType,
                                        extRecvExpr,
                                        isRefAlias: false,
                                        isReadOnlyAlias: false,
                                        effectiveType: tempType,
                                        sourceOperation: argOp.Value
                                    )
                                }
                            }
                        } else if this.state.ConditionalReceiverReplacement != nil &&
                            callSyntax is InvocationExpressionSyntax extBind &&
                            extBind.Expression is MemberBindingExpressionSyntax {
                            captures.Arguments[0] = CallSiteCapturedArgument(
                                this.state.ConditionalReceiverReplacement!!,
                                argOp.Parameter,
                                TranslationContext.GetRawCSharpOpType(
                                    argOp.Value,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                nil,
                                isRefAlias: false,
                                isReadOnlyAlias: false
                            )
                        }
                        continue
                    }
                    let resolvedArg = if argOp.ArgumentKind == ArgumentKind.Explicit {
                        ResolveOperationArgumentSyntax(argOp)
                    } else {
                        argOp.Syntax as ArgumentSyntax
                    }
                    // A synthesized params argument can point at the enclosing call or
                    // its parent argument, not an argument belonging to this call.
                    let argSyntax = if resolvedArg?.Parent?.Parent == callSyntax {
                        resolvedArg
                    } else {
                        default(ArgumentSyntax?)
                    }
                    if argSyntax == nil {
                        if (
                            argOp.ArgumentKind == ArgumentKind.ParamArray ||
                                argOp.ArgumentKind == ArgumentKind.ParamCollection
                        ) &&
                            this.TryUnwrapPackedParamsElements(argOp.Value, out var elements) {
                            for elemOp in elements {
                                let elemArgSyntax = ResolveOperationSyntaxToArgument(elemOp)
                                if elemArgSyntax == nil || elemArgSyntax.Parent?.Parent != callSyntax {
                                    continue
                                }
                                let translatedElem = this.TranslateWithPrologueAssignments(
                                    elemArgSyntax.Expression,
                                    prologue,
                                    () -> this.TranslateArgumentValue(elemArgSyntax)
                                )!!
                                if elemOp.ConstantValue.HasValue &&
                                    (
                                        translatedElem is LiteralExpression ||
                                            translatedElem is TypeExpression ||
                                            translatedElem is DefaultValueExpression
                                    ) {
                                    continue
                                }
                                var elemTempType GTypeReference? = nil
                                if this.TryGetExpandedParamsElementTarget(
                                    elemArgSyntax,
                                    argOp.Parameter,
                                    out var elemTargetType,
                                    out _
                                ) {
                                    elemTempType = this.typeMapper.Map(
                                        elemTargetType,
                                        this.context,
                                        elemArgSyntax.GetLocation()
                                    )
                                    if elemTempType != nil &&
                                        !elemTempType.IsNullable &&
                                        elemTargetType!!.IsReferenceType &&
                                        (
                                            IsNullOrSuppressedNull(elemArgSyntax.Expression) ||
                                                this.ObliviousParamsElementIsPromoted(argOp.Parameter!!) ||
                                                (
                                                    this.SinkInfersTypeFromValue(
                                                        argOp.Parameter,
                                                        elemArgSyntax.Expression
                                                    ) &&
                                                        this.EmittedExpandedParamsElementMayBeNull(
                                                            elemArgSyntax.Expression
                                                        )
                                                ) ||
                                                (
                                                    !this.FlowsThroughUserDefinedConversion(elemArgSyntax.Expression) &&
                                                        !this.TargetWillRemainNonNullableReference(
                                                            elemTargetType,
                                                            argOp.Parameter,
                                                            elemArgSyntax.Expression
                                                        )
                                                )
                                        ) {
                                        elemTempType = MakeNullable(elemTempType)
                                    }
                                }
                                let elemTemp = this.NewHandlerTempName()
                                prologue.Add(
                                    LocalDeclarationStatement(BindingKind.Let, elemTemp, elemTempType, translatedElem)
                                )
                                this.state.HoistedHandlerArguments[elemArgSyntax] = IdentifierExpression(elemTemp)
                                addedArguments.Add(elemArgSyntax)
                            }
                        }
                        continue
                    }
                    if argOp.Value is IInterpolatedStringHandlerCreationOperation directHandlerOp {
                        let handlerExpr = this.EmitInterpolatedStringHandlerStatements(
                            directHandlerOp,
                            captures,
                            prologue
                        )
                        let param = argOp.Parameter
                        let adaptedHandler = this.AdaptHandlerValueForTargetParameter(handlerExpr, param)
                        this.state.HoistedHandlerArguments[argSyntax] = adaptedHandler
                        addedArguments.Add(argSyntax)
                        captures.Arguments[i] = CallSiteCapturedArgument(
                            handlerExpr,
                            param,
                            TranslationContext.GetRawCSharpOpType(
                                argOp.Value,
                                RawRoslynTypeReason.OverloadResolution
                            ) ??
                                TranslationContext.GetRawCSharpOpType(
                                    directHandlerOp,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                            argSyntax.Expression,
                            isRefAlias: false,
                            isReadOnlyAlias: false
                        )
                        continue
                    }
                    let param = argOp.Parameter
                    let refKind = param?.RefKind ?? RefKind.None
                    if argSyntax.Expression is DeclarationExpressionSyntax{
                        Designation: SingleVariableDesignationSyntax single
                    } {
                        if this.state.PredeclaredOutDesignations.Contains(single) {
                            let outName = this.EmittedName(single, single.Identifier)!!
                            let outId = IdentifierExpression(outName)
                            this.state.HoistedHandlerArguments[argSyntax] = OutArgumentExpression("out", outName)
                            addedArguments.Add(argSyntax)
                            captures.Arguments[i] = CallSiteCapturedArgument(
                                outId,
                                param,
                                TranslationContext.GetRawCSharpOpType(
                                    argOp.Value,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                argSyntax.Expression,
                                isRefAlias: true,
                                isReadOnlyAlias: false
                            )
                        }
                        continue
                    }
                    let _ = this.TranslateWithPrologueAssignments(
                        argSyntax.Expression,
                        prologue,
                        () -> {
                            if refKind == RefKind.Out {
                                let unwrappedOut = Unparenthesize(argSyntax.Expression)
                                if unwrappedOut is IdentifierNameSyntax &&
                                    this.context.GetSymbolInfo(unwrappedOut).Symbol is ILocalSymbol or
                                    IParameterSymbol &&
                                    !(
                                        unwrappedOut is IdentifierNameSyntax{
                                            Identifier: {ValueText: "_"}
                                        } discardCheck &&
                                            this.IsTrueDiscard(discardCheck)
                                    ) {
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        this.TranslateExpression(unwrappedOut)!!,
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: true,
                                        isReadOnlyAlias: false
                                    )
                                } else if unwrappedOut is ThisExpressionSyntax {
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        ThisExpression(),
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: true,
                                        isReadOnlyAlias: false
                                    )
                                } else if !(
                                    unwrappedOut is IdentifierNameSyntax{Identifier: {ValueText: "_"}} discardOut &&
                                        this.IsTrueDiscard(discardOut)
                                ) {
                                    let outTemp = this.NewHandlerTempName()
                                    let outTarget = WithoutNonNullAssertion(
                                        this.TranslateExpression(argSyntax.Expression)
                                    )
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Var,
                                            outTemp,
                                            type: nil,
                                            outTarget,
                                            isRefAlias: true
                                        )
                                    )
                                    let idExpr = IdentifierExpression(outTemp)
                                    this.state.HoistedHandlerArguments[argSyntax] = UnaryExpression("&", idExpr)
                                    addedArguments.Add(argSyntax)
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        idExpr,
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: true,
                                        isReadOnlyAlias: false
                                    )
                                }
                                return nil
                            }
                            if refKind == RefKind.Ref {
                                let unwrappedRef = Unparenthesize(argSyntax.Expression)
                                if unwrappedRef is ThisExpressionSyntax {
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        ThisExpression(),
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: true,
                                        isReadOnlyAlias: false
                                    )
                                } else {
                                    let refTemp = this.NewHandlerTempName()
                                    let refTarget = WithoutNonNullAssertion(
                                        this.TranslateExpression(argSyntax.Expression)
                                    )
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Var,
                                            refTemp,
                                            type: nil,
                                            refTarget,
                                            isRefAlias: true
                                        )
                                    )
                                    let idExpr = IdentifierExpression(refTemp)
                                    this.state.HoistedHandlerArguments[argSyntax] = UnaryExpression("&", idExpr)
                                    addedArguments.Add(argSyntax)
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        idExpr,
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: true,
                                        isReadOnlyAlias: false
                                    )
                                }
                                return nil
                            }
                            if refKind is RefKind.In or RefKind.RefReadOnlyParameter {
                                let translatedInArg = this.TranslateArgumentValue(argSyntax)!!
                                if translatedInArg is OutArgumentExpression{Keyword: "in" or "ref", Name: "this"} ||
                                    translatedInArg is UnaryExpression{
                                        Operator: "in " or "&",
                                        Operand: ThisExpression
                                    } {
                                    let adaptedThis GExpression = if param != nil &&
                                        !param.ContainingSymbol.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                                        cast[GExpression](OutArgumentExpression("in", "this"))
                                    } else {
                                        ReadOnlyAddressOf(ThisExpression())
                                    }
                                    this.state.HoistedHandlerArguments[argSyntax] = adaptedThis
                                    addedArguments.Add(argSyntax)
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        ThisExpression(),
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: false,
                                        isReadOnlyAlias: true
                                    )
                                } else if translatedInArg is OutArgumentExpression{Keyword: "in" or "ref"} inOut {
                                    let refTemp = this.NewHandlerTempName()
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Let,
                                            refTemp,
                                            type: nil,
                                            IdentifierExpression(inOut.Name),
                                            isRefAlias: true,
                                            isReadOnlyRefAlias: true
                                        )
                                    )
                                    let idExpr = IdentifierExpression(refTemp)
                                    this.state.HoistedHandlerArguments[argSyntax] = OutArgumentExpression("in", refTemp)
                                    addedArguments.Add(argSyntax)
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        idExpr,
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: true,
                                        isReadOnlyAlias: true
                                    )
                                } else if translatedInArg is UnaryExpression{Operator: "in " or "&"} inAddr {
                                    let refTemp = this.NewHandlerTempName()
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Let,
                                            refTemp,
                                            type: nil,
                                            inAddr.Operand,
                                            isRefAlias: true,
                                            isReadOnlyRefAlias: true
                                        )
                                    )
                                    let idExpr = IdentifierExpression(refTemp)
                                    this.state.HoistedHandlerArguments[argSyntax] = UnaryExpression("in ", idExpr)
                                    addedArguments.Add(argSyntax)
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        idExpr,
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: true,
                                        isReadOnlyAlias: true
                                    )
                                } else if argSyntax.RefKindKeyword.IsKind(
                                    Microsoft.CodeAnalysis.CSharp.SyntaxKind.None
                                ) &&
                                    this.IsReadOnlyAddressableStorageOperation(argOp.Value) &&
                                    translatedInArg is not NonNullAssertionExpression {
                                    let refTemp = this.NewHandlerTempName()
                                    prologue.Add(
                                        LocalDeclarationStatement(
                                            BindingKind.Let,
                                            refTemp,
                                            type: nil,
                                            translatedInArg,
                                            isRefAlias: true,
                                            isReadOnlyRefAlias: true
                                        )
                                    )
                                    let idExpr = IdentifierExpression(refTemp)
                                    this.state.HoistedHandlerArguments[argSyntax] = idExpr
                                    addedArguments.Add(argSyntax)
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        idExpr,
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: true,
                                        isReadOnlyAlias: true
                                    )
                                } else {
                                    let valTemp = this.NewHandlerTempName()
                                    let tempType = this.GetCapturedArgumentTempType(param, argSyntax)
                                    prologue.Add(
                                        LocalDeclarationStatement(BindingKind.Let, valTemp, tempType, translatedInArg)
                                    )
                                    let idExpr = IdentifierExpression(valTemp)
                                    let adaptedIn GExpression = if param != nil &&
                                        !param.ContainingSymbol.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                                        cast[GExpression](OutArgumentExpression("in", valTemp))
                                    } else {
                                        idExpr
                                    }
                                    this.state.HoistedHandlerArguments[argSyntax] = adaptedIn
                                    addedArguments.Add(argSyntax)
                                    captures.Arguments[i] = CallSiteCapturedArgument(
                                        idExpr,
                                        param,
                                        TranslationContext.GetRawCSharpOpType(
                                            argOp.Value,
                                            RawRoslynTypeReason.OverloadResolution
                                        ),
                                        argSyntax.Expression,
                                        isRefAlias: false,
                                        isReadOnlyAlias: false,
                                        effectiveType: tempType,
                                        sourceOperation: argOp.Value,
                                        initializer: translatedInArg
                                    )
                                }
                                return nil
                            }
                            let translatedArg = if i == 0 && isExtensionReceiverInArgs {
                                this.TranslateStaticExtensionReceiver(argOp)!!
                            } else {
                                this.TranslateArgumentValue(argSyntax)!!
                            }
                            if argOp.Value.ConstantValue.HasValue &&
                                (translatedArg is LiteralExpression || translatedArg is TypeExpression) {
                                captures.Arguments[i] = CallSiteCapturedArgument(
                                    translatedArg,
                                    param,
                                    TranslationContext.GetRawCSharpOpType(
                                        argOp.Value,
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    argSyntax.Expression,
                                    isRefAlias: false,
                                    isReadOnlyAlias: false
                                )
                                return nil
                            }
                            let argTemp = this.NewHandlerTempName()
                            let argTempType = this.GetCapturedArgumentTempType(param, argSyntax)
                            prologue.Add(
                                LocalDeclarationStatement(BindingKind.Let, argTemp, argTempType, translatedArg)
                            )
                            let argId = IdentifierExpression(argTemp)
                            this.state.HoistedHandlerArguments[argSyntax] = argId
                            addedArguments.Add(argSyntax)
                            if i == 0 && isExtensionReceiverInArgs {
                                this.state.HoistedHandlerReceivers[argSyntax.Expression] = (argId, false)
                                addedReceivers.Add(argSyntax.Expression)
                            }
                            captures.Arguments[i] = CallSiteCapturedArgument(
                                argId,
                                param,
                                TranslationContext.GetRawCSharpOpType(
                                    argOp.Value,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                argSyntax.Expression,
                                isRefAlias: false,
                                isReadOnlyAlias: false,
                                effectiveType: argTempType,
                                sourceOperation: argOp.Value,
                                initializer: translatedArg
                            )
                            return nil
                        }
                    )
                }
                return translateCall()
            } finally {
                this.state.PendingSpillPrologue = outerSpillPrologue
                this.state.ActiveCallSiteHandlerCaptures = previousCaptures
                for arg in addedArguments {
                    this.state.HoistedHandlerArguments.Remove(arg)
                }
                for recv in addedReceivers {
                    this.state.HoistedHandlerReceivers.Remove(recv)
                }
            }
        }

        private func AdaptHandlerValueForTargetParameter(
            handlerExpr GExpression,
            parameter IParameterSymbol?
        ) GExpression {
            if parameter == nil {
                return handlerExpr
            }
            if parameter.RefKind == RefKind.Ref || parameter.RefKind == RefKind.Out {
                return UnaryExpression("&", handlerExpr)
            }
            if (parameter.RefKind == RefKind.In || parameter.RefKind == RefKind.RefReadOnlyParameter) &&
                !parameter.ContainingSymbol.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                handlerExpr is IdentifierExpression handlerId {
                return OutArgumentExpression("in", handlerId.Name)
            }
            return handlerExpr
        }

        private func TranslateInterpolatedStringHandlerCreation(
            handlerOp IInterpolatedStringHandlerCreationOperation
        ) GExpression {
            let handlerTypeSymbol = TranslationContext.GetRawCSharpOpType(
                handlerOp,
                RawRoslynTypeReason.OverloadResolution
            ) ??
                TranslationContext.GetRawCSharpOpType(
                    (handlerOp.HandlerCreation as IObjectCreationOperation),
                    RawRoslynTypeReason.OverloadResolution
                )
            if this.IsTopLevelEntryPointCall(handlerOp.Syntax) && handlerTypeSymbol?.IsRefLikeType == true {
                this.context.ReportUnsupported(
                    handlerOp.Syntax,
                    "standalone ref-struct interpolated-string handler cannot be declared in top-level scope (issue #5965)."
                )
            }
            let statements = List[GStatement]()
            var ownerCur IOperation? = handlerOp.Parent
            while ownerCur is IConversionOperation or
                IParenthesizedOperation or
                IArrayInitializerOperation or
                IArrayCreationOperation {
                ownerCur = ownerCur?.Parent
            }
            let ownerCallSyntax = (ownerCur as IArgumentOperation)?.Parent?.Syntax
            let activeCaptures = this.state.ActiveCallSiteHandlerCaptures as CallSiteHandlerCaptureState
            let captures = if activeCaptures != nil && ownerCallSyntax == activeCaptures.CallSyntax {
                activeCaptures
            } else {
                nil
            }
            let handlerExpr = this.EmitInterpolatedStringHandlerStatements(handlerOp, captures, statements)
            return if statements.Count == 0 {
                handlerExpr
            } else {
                cast[GExpression](BlockExpression(statements, handlerExpr))
            }
        }

        private func TryTranslateExplicitCoordinatedHandlerArgument(argument ArgumentSyntax) GExpression? {
            if StripParentheses(argument.Expression) is not BaseObjectCreationExpressionSyntax creation ||
                this.context.SemanticModel.GetOperation(argument) is not IArgumentOperation operation ||
                operation.Parameter is not IParameterSymbol parameter ||
                parameter.RefKind != RefKind.None ||
                !operation.InConversion.IsIdentity ||
                TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
            is not INamedTypeSymbol target || target.TypeArguments.Length == 0 {
                return nil
            }
            let call = operation.Parent
            if call == nil {
                return nil
            }
            let definition = parameter.OriginalDefinition
            let declared = this.typeMapper.Map(
                TranslationContext.GetRawCSharpParameterType(definition, RawRoslynTypeReason.OverloadResolution),
                this.context,
                argument.GetLocation()
            )
            if object.ReferenceEquals(declared, this.ProjectHandlerParameterDeclaration(definition, declared)) {
                return nil
            }
            let (source, mapped) = this.MapConstructionType(creation)
            if source is not INamedTypeSymbol named ||
                !SymbolEqualityComparer.Default.Equals(named, target) ||
                mapped is not NamedTypeReference original ||
                this.ProjectThroughCallTypeArguments(original, parameter, call) is not NamedTypeReference projected ||
                EffectiveType.GTypeReferenceEquals(original, projected) {
                return nil
            }
            if original.Name != projected.Name ||
                original.IsNullable != projected.IsNullable ||
                !EffectiveType.GTypeReferenceEquals(original.ContainingType, projected.ContainingType) ||
                original.TypeArguments.Count != projected.TypeArguments.Count ||
                original.TypeArguments.Count != named.TypeArguments.Length {
                return nil
            }
            for var i = 0; i < original.TypeArguments.Count; i++ {
                let from = original.TypeArguments[i]
                let to = projected.TypeArguments[i]
                if !EffectiveType.GTypeReferenceEquals(from, to) &&
                    (
                        !named.TypeArguments[i].IsReferenceType ||
                            !EffectiveType.GTypeReferenceEquals(MakeNullable(from), to)
                    ) {
                    return nil
                }
            }
            if this
                .context
                .Compilation
                .GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe") is not{} unsafeType {
                return nil
            }
            // Both types erase to the same CLR type. Keep the C# constructor and its arguments unchanged.
            let name = this.NewHandlerTempName()
            let temp = LocalDeclarationStatement(
                BindingKind.Var,
                name,
                original,
                this.TranslateExpression(argument.Expression)
            )
            let bridge = InvocationExpression(
                MemberAccessExpression(this.StaticQualifierReceiver(unsafeType, argument.GetLocation()), "As"),
                []GExpression{AddressOf(IdentifierExpression(name))},
                []GTypeReference{original, projected}
            )
            return BlockExpression([]GStatement{temp}, bridge)
        }

        // Use the emitted call type arguments for the handler's type arguments.
        private func ProjectHandlerTypeThroughCall(
            handlerOp IInterpolatedStringHandlerCreationOperation,
            mapped GTypeReference?
        ) GTypeReference? {
            var owner IOperation? = handlerOp.Parent
            while owner is IConversionOperation or IParenthesizedOperation {
                owner = owner?.Parent
            }
            return if owner is IArgumentOperation{Parameter: {} parameter} argument && argument.Parent is {} call {
                this.ProjectThroughCallTypeArguments(mapped, parameter, call)
            } else {
                mapped
            }
        }

        // Match the forwarded arguments to the constructor's translated slots.
        // A class-bound T? keeps its annotation where an unconstrained handler slot loses it.
        private func ProjectHandlerParameterDeclaration(
            parameter IParameterSymbol,
            mapped GTypeReference?
        ) GTypeReference? {
            if mapped is not NamedTypeReference named ||
                named.TypeArguments.Count == 0 ||
                TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
            is not INamedTypeSymbol handler ||
                handler.OriginalDefinition.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
                parameter.ContainingSymbol is not IMethodSymbol owner {
                return mapped
            }
            let attribute = parameter
                .GetAttributes()
                .FirstOrDefault(
                    (attribute AttributeData) -> attribute.AttributeClass?.ToDisplayString() ==
                    "System.Runtime.CompilerServices.InterpolatedStringHandlerArgumentAttribute"
                )
            if attribute == nil || attribute.ConstructorArguments.Length != 1 {
                return mapped
            }
            let constant = attribute.ConstructorArguments[0]
            let names = if constant.Kind == TypedConstantKind.Array {
                constant.Values
            } else {
                ImmutableArray.Create(constant)
            }
            if names.IsDefaultOrEmpty {
                return mapped
            }
            let forwarded = List[ITypeSymbol]()
            for name in names {
                if name.Value is not string text {
                    return mapped
                }
                if text.Length == 0 {
                    forwarded.Add(owner.ContainingType)
                } else {
                    let source = owner.Parameters.FirstOrDefault((candidate IParameterSymbol) -> candidate.Name == text)
                    if source == nil {
                        return mapped
                    }
                    forwarded.Add(
                        TranslationContext.GetRawCSharpParameterType(source, RawRoslynTypeReason.OverloadResolution)
                    )
                }
            }
            var projected HashSet[int]? = nil
            for ctor in handler.InstanceConstructors {
                if !this.context.Compilation.IsSymbolAccessibleWithin(ctor, owner.ContainingType) {
                    continue
                }
                let args = ctor.Parameters
                let count = forwarded.Count + 2
                if args.Length != count &&
                    !(
                        args.Length == count +
                            1 &&
                            args[count].RefKind == RefKind.Out &&
                            TranslationContext
                                .GetRawCSharpParameterType(args[count], RawRoslynTypeReason.OverloadResolution)
                                .SpecialType == SpecialType.System_Boolean
                    ) {
                    continue
                }
                if TranslationContext
                    .GetRawCSharpParameterType(args[0], RawRoslynTypeReason.OverloadResolution)
                    .SpecialType != SpecialType.System_Int32 ||
                    TranslationContext
                        .GetRawCSharpParameterType(args[1], RawRoslynTypeReason.OverloadResolution)
                        .SpecialType != SpecialType.System_Int32 {
                    continue
                }
                let slots = HashSet[int]()
                var matches = true
                for var i = 0; i < forwarded.Count; i++ {
                    let slot = args[i + 2]
                    if !SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpParameterType(slot, RawRoslynTypeReason.OverloadResolution),
                        forwarded[i]
                    ) {
                        matches = false
                        break
                    }
                    this.CollectAnnotatedTypeParameterBindings(
                        TranslationContext.GetRawCSharpParameterType(
                            slot.OriginalDefinition,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        forwarded[i],
                        slots,
                        handler.OriginalDefinition
                    )
                }
                if matches {
                    if projected != nil && !projected.SetEquals(slots) {
                        return mapped
                    }
                    projected = slots
                }
            }
            if projected == nil || projected.Count == 0 {
                return mapped
            }
            let arguments = List[GTypeReference]()
            for var i = 0; i < named.TypeArguments.Count; i++ {
                arguments.Add(
                    if projected.Contains(i) &&
                        !NullableTypeArgumentViolatesTranslatedConstraints(
                            handler.OriginalDefinition.TypeParameters[i]
                        ) {
                        MakeNullable(named.TypeArguments[i])
                    } else {
                        named.TypeArguments[i]
                    }
                )
            }
            return NamedTypeReference(named.Name, arguments, named.ContainingType){IsNullable = named.IsNullable}
        }

        // Issue #6750: the one projection of a call parameter's type through the call, shared by
        // the coordinated handler construction and the temps that hoist the handler's arguments.
        // The type structure comes from the call-site parameter type, which Roslyn has already
        // substituted for both the containing type's and the method's type arguments; only the
        // nullable annotation of a type-parameter slot comes from the callee's declaration.
        private func ProjectThroughCallTypeArguments(
            mapped GTypeReference?,
            parameter IParameterSymbol,
            call IOperation
        ) GTypeReference? {
            let target IMethodSymbol? = switch call {
                case invocation is IInvocationOperation: this.EffectiveCallTarget(invocation)
                case creation is IObjectCreationOperation: creation.Constructor
                default: default(IMethodSymbol?)
            }
            if mapped == nil ||
                target == nil ||
                !SymbolEqualityComparer.Default.Equals(
                    parameter.ContainingSymbol?.OriginalDefinition,
                    target.OriginalDefinition
                ) {
                return mapped
            }
            let declared = TranslationContext.GetRawCSharpParameterType(
                parameter.OriginalDefinition,
                RawRoslynTypeReason.OverloadResolution
            )
            let site = TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
            if SymbolEqualityComparer.IncludeNullability.Equals(declared, site) &&
                call is not IObjectCreationOperation {
                return this.ProjectHandlerParameterDeclaration(parameter.OriginalDefinition, mapped)
            }
            let location = call.Syntax.GetLocation()
            let declaredMapped = this.ProjectHandlerParameterDeclaration(
                parameter.OriginalDefinition,
                this.typeMapper.Map(declared, this.context, location)
            )
            let siteMapped = this.typeMapper.Map(
                this.ProjectCallSiteType(
                    declared,
                    site,
                    target,
                    call.SemanticModel?.Compilation ?? this.context.Compilation
                ),
                this.context,
                location
            )
            if declaredMapped == nil || siteMapped == nil {
                return mapped
            }
            let emitted = if target.IsGenericMethod && call.Syntax is InvocationExpressionSyntax invocation {
                this.EmittedCallTypeArguments(invocation)
            } else {
                nil
            }
            let emittedOwner = if call is IObjectCreationOperation &&
                call.Syntax is BaseObjectCreationExpressionSyntax creationSyntax {
                this.MapConstructionType(creationSyntax).Item2 as NamedTypeReference
            } else {
                default(NamedTypeReference?)
            }
            let projected = this.ProjectDeclarationAnnotations(
                declared,
                site,
                declaredMapped,
                siteMapped,
                target,
                if emitted?.Count == target.TypeParameters.Length { emitted } else { nil },
                emittedOwner
            )
            return if declared is not ITypeParameterSymbol && mapped.IsNullable && !projected.IsNullable {
                CSharpTypeMapper.WithNullable(projected, true)
            } else {
                projected
            }
        }

        // Issue #6750: walks the declared parameter type beside its call-site substitution. A
        // type-parameter slot takes the call's type argument (for a method type parameter, the
        // one the call emits) and is annotated when that argument already is, or when the
        // declaration annotated the slot and the declaration mapping could annotate the
        // argument. Every other node keeps the call-site structure with the declaration's `?`.
        private func ProjectDeclarationAnnotations(
            declared ITypeSymbol?,
            site ITypeSymbol?,
            declaredMapped GTypeReference,
            siteMapped GTypeReference,
            target IMethodSymbol,
            emitted IReadOnlyList[GTypeReference]?,
            emittedOwner NamedTypeReference?
        ) GTypeReference {
            switch declared {
                case typeParameter is ITypeParameterSymbol {
                    let typeArgument = this.CallTypeArgument(typeParameter, target)
                    let argument = if typeParameter.TypeParameterKind == TypeParameterKind.Method &&
                        emitted != nil &&
                        typeParameter.Ordinal < emitted.Count {
                        emitted[typeParameter.Ordinal]
                    } else {
                        GetEmittedOwnerTypeArgument(typeParameter, target.ContainingType, emittedOwner) ??
                            this.typeMapper.Map(typeArgument, this.context, nil) ??
                            siteMapped
                    }
                    return if !argument.IsNullable &&
                        this.SubstitutedSlotKeepsAnnotation(declaredMapped.IsNullable, typeArgument) {
                        CSharpTypeMapper.WithNullable(argument, true)!!
                    } else {
                        argument
                    }
                }
                case array is IArrayTypeSymbol {
                    if site is IArrayTypeSymbol siteArray &&
                        declaredMapped is ArrayTypeReference declaredArray &&
                        siteMapped is ArrayTypeReference siteMappedArray {
                        return ArrayTypeReference(
                            this.ProjectDeclarationAnnotations(
                                array.ElementType,
                                siteArray.ElementType,
                                declaredArray.ElementType,
                                siteMappedArray.ElementType,
                                target,
                                emitted,
                                emittedOwner
                            ),
                            siteMappedArray.Rank
                        ){IsNullable = declaredArray.IsNullable}
                    }
                }
                case named is INamedTypeSymbol {
                    if site is not INamedTypeSymbol siteNamed {
                        return siteMapped
                    }
                    if named.IsTupleType &&
                        siteNamed.IsTupleType &&
                        declaredMapped is TupleTypeReference declaredTuple &&
                        siteMapped is TupleTypeReference siteTuple &&
                        siteTuple.ElementTypes.Count == named.TupleElements.Length &&
                        declaredTuple.ElementTypes.Count == siteTuple.ElementTypes.Count &&
                        siteNamed.TupleElements.Length == named.TupleElements.Length {
                        let elements = List[GTypeReference]()
                        for var i = 0; i < siteTuple.ElementTypes.Count; i++ {
                            elements.Add(
                                this.ProjectDeclarationAnnotations(
                                    TranslationContext.GetRawCSharpFieldType(
                                        named.TupleElements[i],
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    TranslationContext.GetRawCSharpFieldType(
                                        siteNamed.TupleElements[i],
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    declaredTuple.ElementTypes[i],
                                    siteTuple.ElementTypes[i],
                                    target,
                                    emitted,
                                    emittedOwner
                                )
                            )
                        }
                        return TupleTypeReference(elements, siteTuple.ElementNames){
                            IsNullable = declaredTuple.IsNullable
                        }
                    }
                    if declaredMapped is NamedTypeReference declaredNamed &&
                        siteMapped is NamedTypeReference siteMappedNamed &&
                        siteMappedNamed.TypeArguments.Count == named.TypeArguments.Length &&
                        declaredNamed.TypeArguments.Count == named.TypeArguments.Length &&
                        siteNamed.TypeArguments.Length == named.TypeArguments.Length {
                        let arguments = List[GTypeReference]()
                        for var i = 0; i < named.TypeArguments.Length; i++ {
                            arguments.Add(
                                this.ProjectDeclarationAnnotations(
                                    named.TypeArguments[i],
                                    siteNamed.TypeArguments[i],
                                    declaredNamed.TypeArguments[i],
                                    siteMappedNamed.TypeArguments[i],
                                    target,
                                    emitted,
                                    emittedOwner
                                )
                            )
                        }
                        let containing = if declaredNamed.ContainingType is {} declaredContaining &&
                            siteMappedNamed.ContainingType is {} siteContaining {
                            this.ProjectDeclarationAnnotations(
                                named.ContainingType,
                                siteNamed.ContainingType,
                                declaredContaining,
                                siteContaining,
                                target,
                                emitted,
                                emittedOwner
                            )
                        } else {
                            siteMappedNamed.ContainingType
                        }
                        return NamedTypeReference(siteMappedNamed.Name, arguments, containing){
                            IsNullable = declaredNamed.IsNullable
                        }
                    }
                }
            }
            return siteMapped
        }

        // Issue #6860: the call's target with the type arguments the translation's G# inference
        // binds. A method type parameter that G# declares without its `?` (an unconstrained
        // `T?` slot, see (cref:CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp)) infers
        // the argument's own annotation there: `Row<string?>[]` for `Row<T?>[]` binds `T` to
        // `string?` in G#, where Roslyn binds `string`. The type argument then keeps that
        // annotation, so every projection of the call (the hoisted temps, the handler type and
        // the argument's sinks) reads the argument's annotation at that slot, at every depth.
        // An explicit type-argument list is the call's own decision and is kept.
        private func EffectiveCallTarget(call IInvocationOperation) IMethodSymbol {
            let target = call.TargetMethod
            if !target.IsGenericMethod || HasExplicitTypeArgumentList(call.Syntax) {
                return target
            }
            let annotated = HashSet[int]()
            for argument in call.Arguments {
                if argument.Parameter is not{} parameter || argument.Value == nil {
                    continue
                }
                var value IOperation = argument.Value
                while value is IConversionOperation conversion && conversion.IsImplicit {
                    value = conversion.Operand
                }
                this.CollectAnnotatedTypeParameterBindings(
                    TranslationContext.GetRawCSharpParameterType(
                        parameter.OriginalDefinition,
                        RawRoslynTypeReason.OverloadResolution
                    ),
                    TranslationContext.GetRawCSharpOpType(value, RawRoslynTypeReason.OverloadResolution),
                    annotated
                )
            }
            if annotated.Count == 0 {
                return target
            }
            let arguments = ImmutableArray.CreateBuilder[ITypeSymbol](target.TypeArguments.Length)
            for var i = 0; i < target.TypeArguments.Length; i++ {
                let typeArgument = target.TypeArguments[i]
                arguments.Add(
                    if annotated.Contains(i) &&
                        !typeArgument.IsValueType &&
                        !NullabilityImportAdapter.IsDeclaredNullable(typeArgument) {
                        NullabilityImportAdapter.WithDeclaredNullable(typeArgument)
                    } else {
                        typeArgument
                    }
                )
            }
            return NullabilityImportAdapter.ConstructMethodWithArgumentNullability(
                target.ConstructedFrom,
                arguments.MoveToImmutable()
            )
        }

        private func HasExplicitTypeArgumentList(syntax Microsoft.CodeAnalysis.SyntaxNode) bool {
            if syntax is not InvocationExpressionSyntax invocation {
                return false
            }
            let name = switch invocation.Expression {
                case access is MemberAccessExpressionSyntax: access.Name
                case conditional is MemberBindingExpressionSyntax: conditional.Name
                default: invocation.Expression
            }
            return name is GenericNameSyntax
        }

        // Issue #6860: walks a declared parameter type beside the argument's own type and
        // records each method type parameter that G# declares without its `?` and that the
        // argument fills with an annotated reference type.
        private func CollectAnnotatedTypeParameterBindings(
            declared ITypeSymbol?,
            actual ITypeSymbol?,
            annotated HashSet[int],
            handlerDefinition INamedTypeSymbol? = nil
        ) {
            if declared == nil || actual == nil {
                return
            }
            switch declared {
                case typeParameter is ITypeParameterSymbol {
                    if (
                        if handlerDefinition == nil {
                            typeParameter.TypeParameterKind == TypeParameterKind.Method
                        } else {
                            typeParameter.TypeParameterKind == TypeParameterKind.Type &&
                                SymbolEqualityComparer.Default.Equals(
                                    typeParameter.ContainingType,
                                    handlerDefinition
                                ) &&
                                CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(actual)
                        }
                    ) &&
                        NullabilityImportAdapter.IsDeclaredNullable(typeParameter) &&
                        !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(typeParameter) &&
                        !actual.IsValueType &&
                        NullabilityImportAdapter.IsDeclaredNullable(actual) {
                        annotated.Add(typeParameter.Ordinal)
                    }
                }
                case array is IArrayTypeSymbol {
                    if actual is IArrayTypeSymbol actualArray {
                        this.CollectAnnotatedTypeParameterBindings(
                            array.ElementType,
                            actualArray.ElementType,
                            annotated,
                            handlerDefinition
                        )
                    }
                }
                case named is INamedTypeSymbol {
                    if actual is not INamedTypeSymbol actualNamed {
                        return
                    }
                    if named.IsTupleType {
                        if actualNamed.IsTupleType && actualNamed.TupleElements.Length == named.TupleElements.Length {
                            for var i = 0; i < named.TupleElements.Length; i++ {
                                this.CollectAnnotatedTypeParameterBindings(
                                    TranslationContext.GetRawCSharpFieldType(
                                        named.TupleElements[i],
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    NullabilityImportAdapter.GetEffectiveTupleElementType(actualNamed, i),
                                    annotated,
                                    handlerDefinition
                                )
                            }
                        }
                    } else if SymbolEqualityComparer.Default.Equals(
                        named.OriginalDefinition,
                        actualNamed.OriginalDefinition
                    ) &&
                        named.TypeArguments.Length == actualNamed.TypeArguments.Length {
                        for var i = 0; i < named.TypeArguments.Length; i++ {
                            this.CollectAnnotatedTypeParameterBindings(
                                NullabilityImportAdapter.GetEffectiveTypeArgument(named, i),
                                NullabilityImportAdapter.GetEffectiveTypeArgument(actualNamed, i),
                                annotated,
                                handlerDefinition
                            )
                        }
                    }
                }
                default { }
            }
        }

        // The type argument that the call's target supplies for a declared type parameter of
        // the method or of one of its containing types.
        private func CallTypeArgument(typeParameter ITypeParameterSymbol, target IMethodSymbol) ITypeSymbol? {
            if typeParameter.TypeParameterKind == TypeParameterKind.Method {
                return if typeParameter.Ordinal < target.TypeArguments.Length {
                    target.TypeArguments[typeParameter.Ordinal]
                } else {
                    nil
                }
            }
            var owner INamedTypeSymbol? = target.ContainingType
            while owner != nil {
                if SymbolEqualityComparer.Default.Equals(owner.OriginalDefinition, typeParameter.ContainingSymbol) &&
                    typeParameter.Ordinal < owner.TypeArguments.Length {
                    return owner.TypeArguments[typeParameter.Ordinal]
                }
                owner = owner.ContainingType
            }
            return nil
        }

        private func GetEmittedOwnerTypeArgument(
            typeParameter ITypeParameterSymbol,
            owner INamedTypeSymbol?,
            spelling NamedTypeReference?
        ) GTypeReference? {
            var owner = owner
            var spelling = spelling
            while owner != nil && spelling != nil {
                if SymbolEqualityComparer.Default.Equals(owner.OriginalDefinition, typeParameter.ContainingSymbol) &&
                    typeParameter.Ordinal < spelling.TypeArguments.Count {
                    return spelling.TypeArguments[typeParameter.Ordinal]
                }
                owner = owner.ContainingType
                spelling = spelling.ContainingType as NamedTypeReference
            }
            return nil
        }

        // Issue #6750: the one rule for a substituted type-parameter slot. The declaration's
        // `?` reaches the type argument only when the declaration mapping kept it and the
        // argument can carry it in G#.
        private func SubstitutedSlotKeepsAnnotation(
            declarationAnnotatesSlot bool,
            typeArgument ITypeSymbol?
        ) bool -> declarationAnnotatesSlot &&
            typeArgument != nil &&
            CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(typeArgument)

        // Issue #6750: a call parameter's type as the translation spells it at the call. The
        // structure is Roslyn's substituted call-site type; at every depth, a type-parameter
        // slot keeps the declaration's `?` only by (cref:SubstitutedSlotKeepsAnnotation), so a
        // `Row<T?>[]` of an unconstrained `T` is `Row<string>[]`, as G# declares `[]Row[T]`.
        // The hoisted handler temps, the argument's sink positions and an argument array
        // literal all read this one projection.
        private func ProjectedArgumentParameterType(argument IArgumentOperation?) ITypeSymbol? {
            let parameter = argument?.Parameter
            if parameter == nil {
                return nil
            }
            let site = TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
            let target IMethodSymbol? = switch argument?.Parent {
                case invocation is IInvocationOperation: this.EffectiveCallTarget(invocation)
                case creation is IObjectCreationOperation: creation.Constructor
                default: nil
            }
            if target == nil ||
                site == nil ||
                !SymbolEqualityComparer.Default.Equals(
                    parameter.ContainingSymbol?.OriginalDefinition,
                    target.OriginalDefinition
                ) {
                return site
            }
            let declared = TranslationContext.GetRawCSharpParameterType(
                parameter.OriginalDefinition,
                RawRoslynTypeReason.OverloadResolution
            )
            if SymbolEqualityComparer.IncludeNullability.Equals(declared, site) {
                return site
            }
            let compilation = argument?.SemanticModel?.Compilation ?? this.context.Compilation
            return this.ProjectCallSiteType(declared, site, target, compilation)
        }

        private func ProjectCallSiteType(
            declared ITypeSymbol?,
            site ITypeSymbol,
            target IMethodSymbol,
            compilation Compilation
        ) ITypeSymbol {
            switch declared {
                case typeParameter is ITypeParameterSymbol {
                    let typeArgument = this.CallTypeArgument(typeParameter, target) ?? site
                    return if !NullabilityImportAdapter.IsDeclaredNullable(typeArgument) &&
                        !typeArgument.IsValueType &&
                        this.SubstitutedSlotKeepsAnnotation(
                            NullabilityImportAdapter.IsDeclaredNullable(typeParameter) &&
                                CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(typeParameter),
                            typeArgument
                        ) {
                        NullabilityImportAdapter.WithDeclaredNullable(typeArgument)
                    } else {
                        typeArgument
                    }
                }
                case array is IArrayTypeSymbol {
                    if site is IArrayTypeSymbol siteArray {
                        return NullabilityImportAdapter.WithAnnotationFrom(
                            NullabilityImportAdapter.CreateArrayTypeSymbol(
                                compilation,
                                this.ProjectCallSiteType(array.ElementType, siteArray.ElementType, target, compilation),
                                siteArray.Rank
                            ),
                            site
                        )
                    }
                }
                case named is INamedTypeSymbol {
                    if site is not INamedTypeSymbol siteNamed {
                        return site
                    }
                    if named.IsTupleType &&
                        siteNamed.IsTupleType &&
                        named.TupleElements.Length == siteNamed.TupleElements.Length {
                        let elements = ImmutableArray.CreateBuilder[ITypeSymbol](siteNamed.TupleElements.Length)
                        let names = ImmutableArray.CreateBuilder[string?](siteNamed.TupleElements.Length)
                        for var i = 0; i < siteNamed.TupleElements.Length; i++ {
                            elements.Add(
                                this.ProjectCallSiteType(
                                    TranslationContext.GetRawCSharpFieldType(
                                        named.TupleElements[i],
                                        RawRoslynTypeReason.OverloadResolution
                                    ),
                                    NullabilityImportAdapter.GetEffectiveTupleElementType(siteNamed, i),
                                    target,
                                    compilation
                                )
                            )
                            names.Add(
                                if siteNamed.TupleElements[i].IsExplicitlyNamedTupleElement {
                                    siteNamed.TupleElements[i].Name
                                } else {
                                    nil
                                }
                            )
                        }
                        return NullabilityImportAdapter.WithAnnotationFrom(
                            NullabilityImportAdapter.CreateTupleTypeSymbol(
                                compilation,
                                elements.MoveToImmutable(),
                                names.MoveToImmutable()
                            ),
                            site
                        )
                    }
                    if !named.IsTupleType &&
                        named.TypeArguments.Length > 0 &&
                        named.TypeArguments.Length == siteNamed.TypeArguments.Length &&
                        siteNamed.ContainingType?.IsGenericType != true {
                        let arguments = ImmutableArray.CreateBuilder[ITypeSymbol](named.TypeArguments.Length)
                        for var i = 0; i < named.TypeArguments.Length; i++ {
                            arguments.Add(
                                this.ProjectCallSiteType(
                                    NullabilityImportAdapter.GetEffectiveTypeArgument(named, i),
                                    NullabilityImportAdapter.GetEffectiveTypeArgument(siteNamed, i),
                                    target,
                                    compilation
                                )
                            )
                        }
                        return NullabilityImportAdapter.WithAnnotationFrom(
                            NullabilityImportAdapter.ConstructWithArgumentNullability(
                                siteNamed.OriginalDefinition,
                                arguments.MoveToImmutable()
                            ),
                            site
                        )
                    }
                }
            }
            return site
        }

        private func EmitInterpolatedStringHandlerStatements(
            handlerOp IInterpolatedStringHandlerCreationOperation,
            captures CallSiteHandlerCaptureState?,
            statements List[GStatement]
        ) GExpression {
            if handlerOp.HandlerCreation is not IObjectCreationOperation ctorOp {
                if handlerOp.Syntax is Microsoft.CodeAnalysis.CSharp.Syntax.InterpolatedStringExpressionSyntax interp {
                    return this.TranslateInterpolatedStringLiteralParts(interp)
                }
                return LiteralExpression.Null()
            }
            let location = handlerOp.Syntax.GetLocation()
            let handlerTypeSymbol = TranslationContext.GetRawCSharpOpType(
                handlerOp,
                RawRoslynTypeReason.OverloadResolution
            ) ??
                TranslationContext.GetRawCSharpOpType(ctorOp, RawRoslynTypeReason.OverloadResolution)
            let handlerType = this.ProjectHandlerTypeThroughCall(
                handlerOp,
                this.typeMapper.Map(handlerTypeSymbol, this.context, location)
            )
            let hasSuccessParam = handlerOp.HandlerCreationHasSuccessParameter
            var validName string? = nil
            if hasSuccessParam {
                validName = this.NewHandlerTempName()
                statements.Add(
                    LocalDeclarationStatement(
                        BindingKind.Var,
                        validName,
                        type: nil,
                        initializer: LiteralExpression.Bool(false)
                    )
                )
            }
            let ctorArgs = List[GExpression](ctorOp.Arguments.Length)
            for ctorArg in ctorOp.Arguments {
                ctorArgs.Add(this.TranslateHandlerConstructorArgument(ctorArg, handlerOp, captures, validName)!!)
            }
            let handlerName = this.NewHandlerTempName()
            let constructExpr = BuildConstruction(handlerType, ctorArgs)
            statements.Add(
                LocalDeclarationStatement(BindingKind.Var, handlerName, type: nil, initializer: constructExpr)
            )
            let appendOps = List[IInterpolatedStringAppendOperation]()
            CollectHandlerAppendOperations(handlerOp.Content, appendOps)
            if appendOps.Count > 0 {
                if !hasSuccessParam && !handlerOp.HandlerAppendCallsReturnBool {
                    for appendOp in appendOps {
                        let appendCallExpr = this.BuildHandlerAppendCall(handlerName, appendOp)
                        let returnsVoid = appendOp.AppendCall is IInvocationOperation inv &&
                            inv.TargetMethod.ReturnsVoid
                        statements.Add(ExpressionStatement(appendCallExpr, isVoid: returnsVoid))
                    }
                } else if hasSuccessParam && !handlerOp.HandlerAppendCallsReturnBool {
                    let bodyStatements = List[GStatement](appendOps.Count)
                    for appendOp in appendOps {
                        let appendCallExpr = this.BuildHandlerAppendCall(handlerName, appendOp)
                        let returnsVoid = appendOp.AppendCall is IInvocationOperation inv &&
                            inv.TargetMethod.ReturnsVoid
                        bodyStatements.Add(ExpressionStatement(appendCallExpr, isVoid: returnsVoid))
                    }
                    statements.Add(IfStatement(IdentifierExpression(validName!!), BlockStatement(bodyStatements)))
                } else {
                    let contName = this.NewHandlerTempName()
                    let seedExpr GExpression = if hasSuccessParam {
                        cast[GExpression](IdentifierExpression(validName!!))
                    } else {
                        cast[GExpression](LiteralExpression.Bool(true))
                    }
                    statements.Add(
                        LocalDeclarationStatement(BindingKind.Var, contName, type: nil, initializer: seedExpr)
                    )
                    for var idx = 0; idx < appendOps.Count; idx++ {
                        let appendOp = appendOps[idx]
                        let isLast = idx == appendOps.Count - 1
                        let appendCallExpr = this.BuildHandlerAppendCall(handlerName, appendOp)
                        let returnsBool = appendOp.AppendCall is IInvocationOperation inv &&
                            TranslationContext
                                .GetRawCSharpReturnType(inv.TargetMethod, RawRoslynTypeReason.OverloadResolution)
                                .SpecialType == SpecialType.System_Boolean
                        let bodyStmt GStatement = if returnsBool && !isLast {
                            cast[GStatement](
                                AssignmentStatement(IdentifierExpression(contName), appendCallExpr, isVoid: true)
                            )
                        } else {
                            cast[GStatement](ExpressionStatement(appendCallExpr, isVoid: !returnsBool))
                        }
                        statements.Add(
                            IfStatement(IdentifierExpression(contName), BlockStatement(List[GStatement]{bodyStmt}))
                        )
                    }
                }
            }
            return IdentifierExpression(handlerName)
        }

        private func CollectHandlerAppendOperations(
            content IOperation?,
            into List[IInterpolatedStringAppendOperation]
        ) {
            switch content {
                case interp is IInterpolatedStringOperation {
                    for part in interp.Parts {
                        if part is IInterpolatedStringAppendOperation appendOp {
                            into.Add(appendOp)
                        }
                    }
                }
                case addition is IInterpolatedStringAdditionOperation {
                    CollectHandlerAppendOperations(addition.Left, into)
                    CollectHandlerAppendOperations(addition.Right, into)
                }
            }
        }

        private func TranslateHandlerConstructorArgument(
            ctorArg IArgumentOperation,
            handlerOp IInterpolatedStringHandlerCreationOperation,
            captures CallSiteHandlerCaptureState?,
            validName string?
        ) GExpression? {
            var value = ctorArg.Value
            while value is IConversionOperation conversion {
                value = conversion.Operand
            }
            if value is IInterpolatedStringHandlerArgumentPlaceholderOperation placeholder {
                if placeholder.PlaceholderKind == InterpolatedStringArgumentPlaceholderKind.TrailingValidityArgument {
                    return UnaryExpression("&", IdentifierExpression(validName!!))
                }
                if placeholder.PlaceholderKind == InterpolatedStringArgumentPlaceholderKind.CallsiteReceiver {
                    let recvExpr = captures?.ReceiverExpr
                    if captures == nil || recvExpr == nil {
                        this.context.ReportUnsupported(
                            handlerOp.Syntax,
                            "interpolated-string-handler receiver placeholder could not be resolved at this call site (issue #5965)."
                        )
                        return LiteralExpression.Null()
                    }
                    return this.AdaptCapturedValueForConstructorParameter(
                        recvExpr,
                        captures.ReceiverType,
                        captures.ReceiverSyntax,
                        ctorArg.Parameter,
                        handlerOp.Syntax.GetLocation(),
                        isDeferredReceiver: true
                    )
                }
                if placeholder.PlaceholderKind == InterpolatedStringArgumentPlaceholderKind.CallsiteArgument {
                    if captures != nil &&
                        captures.Arguments.TryGetValue(placeholder.ArgumentIndex, out var capturedArg) {
                        return this.AdaptCapturedValueForConstructorParameter(
                            capturedArg.Expr,
                            capturedArg.SourceType,
                            capturedArg.SourceSyntax,
                            ctorArg.Parameter,
                            handlerOp.Syntax.GetLocation(),
                            isDeferredReceiver: false,
                            effectiveType: capturedArg.EffectiveType,
                            sourceOperation: capturedArg.SourceOperation,
                            initializer: capturedArg.Initializer
                        )
                    }
                    // Fallback: check enclosing call operation for omitted DefaultValue argument.
                    let callOp = this.FindEnclosingCallOperation(handlerOp)
                    let callArgs = switch callOp {
                        case inv is IInvocationOperation: inv.Arguments
                        case obj is IObjectCreationOperation: obj.Arguments
                        case prop is IPropertyReferenceOperation: prop.Arguments
                        default: default(ImmutableArray[IArgumentOperation])
                    }
                    if !callArgs.IsDefaultOrEmpty &&
                        placeholder.ArgumentIndex >= 0 &&
                        placeholder.ArgumentIndex < callArgs.Length {
                        let sourceArg = callArgs[placeholder.ArgumentIndex]
                        if sourceArg.ArgumentKind == ArgumentKind.DefaultValue {
                            let defaultExpr = this.TranslateOperationDefaultArgument(
                                handlerOp.Syntax,
                                sourceArg,
                                "forwarded parameter",
                                coerceToParameterType: true
                            )
                            return this.AdaptCapturedValueForConstructorParameter(
                                defaultExpr!!,
                                TranslationContext.GetRawCSharpSymbolType(
                                    sourceArg.Parameter,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                nil,
                                ctorArg.Parameter,
                                handlerOp.Syntax.GetLocation(),
                                isDeferredReceiver: false
                            )
                        }
                    }
                    this.context.ReportUnsupported(
                        handlerOp.Syntax,
                        "interpolated-string-handler argument placeholder could not be resolved at this call site (issue #5965)."
                    )
                    return LiteralExpression.Null()
                }
            }
            if ctorArg.ArgumentKind == ArgumentKind.DefaultValue {
                return this.TranslateOperationDefaultArgument(
                    handlerOp.Syntax,
                    ctorArg,
                    "handler constructor parameter",
                    coerceToParameterType: true
                )
            }
            if ctorArg.Value.ConstantValue.HasValue {
                return this.MapConstantValue(
                    ctorArg.Value.ConstantValue.Value,
                    TranslationContext.GetRawCSharpSymbolType(
                        ctorArg.Parameter,
                        RawRoslynTypeReason.OverloadResolution
                    ) ??
                        TranslationContext.GetRawCSharpOpType(ctorArg.Value, RawRoslynTypeReason.OverloadResolution),
                    handlerOp.Syntax,
                    "handler constructor argument"
                )
            }
            if ctorArg.Value.Syntax is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax exprSyntax {
                return this.TranslateExpression(exprSyntax)
            }
            return LiteralExpression.Null()
        }

        private func IsInsideInstanceMember(node Microsoft.CodeAnalysis.SyntaxNode) bool {
            let enclosing = this.context.SemanticModel.GetEnclosingSymbol(node.SpanStart)
            return enclosing != nil && !enclosing.IsStatic
        }

        private func FindEnclosingCallOperation(handlerOp IInterpolatedStringHandlerCreationOperation) IOperation? {
            var current = handlerOp.Parent
            while current != nil {
                if current is IInvocationOperation or IObjectCreationOperation or IPropertyReferenceOperation {
                    return current
                }
                current = current.Parent
            }
            return nil
        }

        private func AdaptCapturedValueForConstructorParameter(
            captured GExpression,
            sourceType ITypeSymbol?,
            sourceSyntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?,
            parameter IParameterSymbol?,
            location Location,
            isDeferredReceiver bool,
            effectiveType GTypeReference? = nil,
            sourceOperation IOperation? = nil,
            initializer GExpression? = nil
        ) GExpression {
            if parameter == nil {
                return captured
            }
            let refKind = parameter.RefKind
            if refKind == RefKind.Ref || refKind == RefKind.Out {
                if captured is ThisExpression {
                    return OutArgumentExpression(if refKind == RefKind.Out { "out" } else { "ref" }, "this")
                }
                return UnaryExpression("&", WithoutNonNullAssertion(captured))
            }
            if refKind is RefKind.In or RefKind.RefReadOnlyParameter {
                if !parameter.ContainingSymbol.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                    sourceType != nil &&
                    SymbolEqualityComparer.IncludeNullability.Equals(
                        sourceType,
                        TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                    ) {
                    if captured is IdentifierExpression idExpr {
                        return OutArgumentExpression("in", idExpr.Name)
                    }
                    if captured is ThisExpression {
                        return ReadOnlyAddressOf(ThisExpression())
                    }
                }
                // A captured readonly alias whose annotations differ from the constructor's
                // parameter keeps `in` through a constructor-specific view of the same storage.
                let parameterType = TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.OverloadResolution
                )
                if captured is IdentifierExpression aliasStorage &&
                    sourceType != nil &&
                    parameterType != nil &&
                    sourceType.IsValueType &&
                    SymbolEqualityComparer.Default.Equals(sourceType, parameterType) &&
                    !SymbolEqualityComparer.IncludeNullability.Equals(sourceType, parameterType) &&
                    this.context.Compilation.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe") != nil {
                    return UnaryExpression(
                        "in ",
                        this.NullabilityByRefView(aliasStorage, sourceType, parameterType, location)
                    )
                }
            }
            var result = captured
            if sourceType != nil &&
                TryGetNumericKind(sourceType, out var srcNum) &&
                TryGetNumericKind(
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    out var dstNum
                ) &&
                srcNum != dstNum {
                result = this.CoerceOperandTo(
                    result,
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    location
                )
            }
            let hasUserDefinedConversion = sourceOperation is IConversionOperation &&
                sourceSyntax != nil &&
                this.GetUserDefinedConversionInputOperator(sourceSyntax, sourceType, out _) != nil
            let nullableConvertedValue = hasUserDefinedConversion &&
                ObliviousNullabilityAnalyzer.IsDirectlyNullable(
                    sourceOperation,
                    this.context.SemanticModel,
                    respectNullGuards: true
                )
            let initializerValue = UnwrapTranslatedValue(initializer)
            let alreadyChecked = initializerValue is NonNullAssertionExpression &&
                (
                    !hasUserDefinedConversion ||
                        this.state.MaterializedConversionResults.ContainsKey(initializer!!) ||
                        this.state.MaterializedConversionResults.ContainsKey(initializerValue)
                )
            let sourceMayBeNull = if effectiveType != nil {
                effectiveType.IsNullable
            } else if alreadyChecked {
                false
            } else {
                NullabilityImportAdapter.IsDeclaredNullable(sourceType) ||
                    nullableConvertedValue ||
                    (
                        sourceSyntax != nil &&
                            (
                                this.YieldsValueNilableBeyondItsCSharpType(sourceSyntax) ||
                                    this.IsTranslatorWidenedDeclaration(
                                        this.context.GetSymbolInfo(sourceSyntax).Symbol
                                    ) ||
                                    (
                                        isDeferredReceiver &&
                                            (
                                                this.ReceiverNeedsNullForgiveness(
                                                    sourceSyntax,
                                                    isDereferenceReceiver: true
                                                ) ||
                                                    this.ReceiverIsNullableReferenceFieldOrProperty(sourceSyntax)
                                            )
                                    )
                            )
                    )
            }
            if TranslationContext
                .GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution)
                .IsReferenceType &&
                sourceMayBeNull &&
                !TranslatedExpressionIsStaticallyNonNull(result) &&
                this.TargetWillRemainNonNullableReference(
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    parameter,
                    sourceSyntax
                ) {
                if isDeferredReceiver {
                    let nonNullTarget = this.typeMapper.Map(
                        NullabilityImportAdapter.WithDeclaredNonNull(
                            TranslationContext.GetRawCSharpParameterType(
                                parameter,
                                RawRoslynTypeReason.OverloadResolution
                            )
                        ),
                        this.context,
                        location
                    )
                    result = ConversionExpression(nonNullTarget, result, isCheckedReferenceCast: true)
                } else {
                    result = this.ReportStoreBridge(
                        sourceSyntax,
                        result,
                        EnsureNonNullAssertion(result),
                        parameter,
                        targetIsForwardedParameter: true,
                        forwardedNullableConversionResult: nullableConvertedValue
                    )!!
                }
            }
            return result
        }

        private func BuildHandlerAppendCall(
            handlerName string,
            appendOp IInterpolatedStringAppendOperation
        ) GExpression {
            let handlerId = IdentifierExpression(handlerName)
            if appendOp.AppendCall is IDynamicInvocationOperation {
                this.context.ReportUnsupported(
                    appendOp.Syntax,
                    "dynamic interpolated-string-handler append calls have no G# runtime binder equivalent (issue #5965)."
                )
                return handlerId
            }
            if appendOp.AppendCall is not IInvocationOperation appendCall {
                this.context.ReportUnsupported(
                    appendOp.Syntax,
                    "interpolated-string-handler append call could not be lowered (issue #5965)."
                )
                return handlerId
            }
            let method = appendCall.TargetMethod
            let isExtension = method.IsExtensionMethod
            let args = List[GExpression]()
            var target GExpression
            if isExtension && this.TryGetStaticExtensionHelper(method, out _, out var helperName) {
                args.Add(PassStaticExtensionHelperReceiver(handlerId, method)!!)
                let ownerType = (method.ReducedFrom ?? method).ContainingType
                target = MemberAccessExpression(
                    this.StaticQualifierReceiver(ownerType, appendOp.Syntax.GetLocation()),
                    helperName
                )
            } else {
                target = MemberAccessExpression(handlerId, this.EmittedName(method, method.Name))
            }
            let startIndex = if isExtension { 1 } else { 0 }
            var lastExplicit = startIndex - 1
            for var idx = startIndex; idx < appendCall.Arguments.Length; idx++ {
                if appendCall.Arguments[idx].ArgumentKind != ArgumentKind.DefaultValue {
                    lastExplicit = idx
                }
            }
            let appendCaptures = CallSiteHandlerCaptureState(
                !method.DeclaringSyntaxReferences.IsDefaultOrEmpty,
                appendCall.Syntax
            )
            appendCaptures.ReceiverExpr = handlerId
            appendCaptures.ReceiverType = TranslationContext.GetRawCSharpOpType(
                appendCall.Instance,
                RawRoslynTypeReason.OverloadResolution
            )
            let nestedPrologue = List[GStatement]()
            let previousCaptures = this.state.ActiveCallSiteHandlerCaptures
            let outerSpillPrologue = this.state.PendingSpillPrologue
            this.state.ActiveCallSiteHandlerCaptures = appendCaptures
            this.state.PendingSpillPrologue = nestedPrologue
            try {
                for var i = startIndex; i <= lastExplicit; i++ {
                    let arg = appendCall.Arguments[i]
                    if arg.ArgumentKind != ArgumentKind.DefaultValue &&
                        this.TryGetDirectHandlerCreation(arg.Value, out var nestedHandlerOp) &&
                        arg.Parameter != nil &&
                        (
                            arg.Parameter!!.RefKind == RefKind.Ref ||
                                arg.Parameter!!.RefKind == RefKind.In ||
                                arg.Parameter!!.RefKind == RefKind.RefReadOnlyParameter ||
                                arg.Parameter!!.RefKind == RefKind.Out
                        ) {
                        let nestedExpr = this.EmitInterpolatedStringHandlerStatements(
                            nestedHandlerOp!!,
                            appendCaptures,
                            nestedPrologue
                        )
                        args.Add(this.AdaptHandlerValueForTargetParameter(nestedExpr, arg.Parameter))
                    } else if (
                        arg.ArgumentKind == ArgumentKind.ParamArray || arg.ArgumentKind == ArgumentKind.ParamCollection
                    ) &&
                        arg.Syntax is not ArgumentSyntax {
                        this.AppendPackedParamsHandlerArgument(arg, appendOp, method, nestedPrologue, args)
                    } else if appendOp.Kind != OperationKind.InterpolatedStringAppendLiteral &&
                        arg.ArgumentKind != ArgumentKind.DefaultValue &&
                        arg.Value.Syntax is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax holeSyntax {
                        let replacements = List[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
                        let embedded = this.HoistAssignmentsInOrder(
                            holeSyntax,
                            includeSelf: true,
                            nestedPrologue,
                            replacements
                        )
                        try {
                            args.Add(this.TranslateHandlerAppendArgument(arg, appendOp)!!)
                        } finally {
                            this.ReleaseHoistedAssignments(embedded, replacements)
                        }
                    } else {
                        args.Add(this.TranslateHandlerAppendArgument(arg, appendOp)!!)
                    }
                }
                for var i = lastExplicit + 1; i < appendCall.Arguments.Length; i++ {
                    let arg = appendCall.Arguments[i]
                    if arg.ArgumentKind == ArgumentKind.DefaultValue &&
                        arg.Parameter != nil &&
                        this.IsCallerInfoParameter(arg.Parameter!!) {
                        args.Add(
                            NamedArgumentExpression(
                                this.EmittedName(arg.Parameter, arg.Parameter!!.Name),
                                this.TranslateOperationDefaultArgument(
                                    appendOp.Syntax,
                                    arg,
                                    "caller information",
                                    coerceToParameterType: false
                                )
                            )
                        )
                    }
                }
            } finally {
                this.state.PendingSpillPrologue = outerSpillPrologue
                this.state.ActiveCallSiteHandlerCaptures = previousCaptures
            }
            var typeArguments IReadOnlyList[GTypeReference]? = nil
            if method.IsGenericMethod &&
                !method.TypeArguments.IsDefaultOrEmpty &&
                method.TypeArguments.All((t ITypeSymbol) -> t.TypeKind != TypeKind.Error) &&
                (
                    HasErasureCollidingNonGenericSibling(method) ||
                        this.AppendCallNeedsExplicitTypeArguments(method, appendCall, startIndex)
                ) {
                typeArguments = method
                    .TypeArguments
                    .Select((t ITypeSymbol) -> this.typeMapper.Map(t, this.context, appendOp.Syntax.GetLocation())!!)
                    .ToList()
            }
            let callExpr = InvocationExpression(target, args, typeArguments)
            return if nestedPrologue.Count == 0 {
                callExpr
            } else {
                cast[GExpression](BlockExpression(nestedPrologue, callExpr))
            }
        }

        private func AppendCallNeedsExplicitTypeArguments(
            method IMethodSymbol,
            appendCall IInvocationOperation,
            startIndex int32
        ) bool {
            for var i = startIndex; i < appendCall.Arguments.Length; i++ {
                let arg = appendCall.Arguments[i]
                if arg.ArgumentKind == ArgumentKind.DefaultValue {
                    continue
                }
                if arg.Value is IConversionOperation conv {
                    if conv.Operand.ConstantValue.HasValue && conv.Operand.ConstantValue.Value == nil {
                        return true
                    }
                    if TranslationContext.GetRawCSharpOpType(
                        conv.Operand,
                        RawRoslynTypeReason.OverloadResolution
                    ) != nil &&
                        TranslationContext.GetRawCSharpOpType(conv, RawRoslynTypeReason.OverloadResolution) != nil &&
                        !SymbolEqualityComparer.Default.Equals(
                            TranslationContext.GetRawCSharpOpType(conv.Operand, RawRoslynTypeReason.OverloadResolution),
                            TranslationContext.GetRawCSharpOpType(conv, RawRoslynTypeReason.OverloadResolution)
                        ) {
                        return true
                    }
                } else if arg.Value.ConstantValue.HasValue && arg.Value.ConstantValue.Value == nil {
                    return true
                }
            }
            return false
        }

        private func AppendPackedParamsHandlerArgument(
            arg IArgumentOperation,
            appendOp IInterpolatedStringAppendOperation,
            method IMethodSymbol,
            nestedPrologue List[GStatement],
            args List[GExpression]
        ) {
            if !this.TryUnwrapPackedParamsElements(arg.Value, out var packedElems) {
                this.context.ReportUnsupported(
                    appendOp.Syntax,
                    "interpolated-string-handler packed params append argument could not be lowered (issue #5965)."
                )
                return
            }
            let paramType = TranslationContext.GetRawCSharpSymbolType(
                arg.Parameter,
                RawRoslynTypeReason.OverloadResolution
            )
            let canExpandDirectly = paramType != nil &&
                (
                    paramType is IArrayTypeSymbol ||
                        (
                            !method.DeclaringSyntaxReferences.IsDefaultOrEmpty &&
                                IsSupportedParamsCollectionType(paramType)
                        )
                )
            if appendOp.Kind == OperationKind.InterpolatedStringAppendLiteral {
                if !canExpandDirectly && !(paramType != nil && IsSpanParamsCollectionType(paramType)) {
                    this.context.ReportUnsupported(
                        appendOp.Syntax,
                        "interpolated-string-handler packed params AppendLiteral collection has no canonical G# lowering (issue #5965)."
                    )
                    return
                }
                for elemOp in packedElems {
                    var literalValue = elemOp
                    while literalValue is IConversionOperation literalConv {
                        literalValue = literalConv.Operand
                    }
                    let text = literalValue.ConstantValue.Value as string ?? string.Empty
                    args.Add(LiteralExpression.String(text))
                }
                return
            }
            if !canExpandDirectly {
                this.context.ReportUnsupported(
                    appendOp.Syntax,
                    "interpolated-string-handler packed params AppendFormatted collection has no canonical G# lowering (issue #5965)."
                )
                return
            }
            let elemTargetType = switch paramType {
                case arr is IArrayTypeSymbol: arr.ElementType
                case INamedTypeSymbol{TypeArguments: {Length: 1}} coll: coll.TypeArguments[0]
                default: default(ITypeSymbol?)
            }
            for elemOp in packedElems {
                var unwrapped = elemOp
                while unwrapped is IConversionOperation conv {
                    unwrapped = conv.Operand
                }
                if unwrapped.Syntax is Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax elemSyntax {
                    let translatedElem = this.TranslateWithPrologueAssignments(
                        elemSyntax,
                        nestedPrologue,
                        () -> if arg.Parameter != nil && elemTargetType != nil {
                            this.TranslateExpressionForTargetType(elemSyntax, elemOp, arg.Parameter!!, elemTargetType)
                        } else {
                            this.TranslateExpression(elemSyntax)
                        }
                    )
                    args.Add(translatedElem!!)
                } else if elemOp.ConstantValue.HasValue {
                    args.Add(
                        this.MapConstantValue(
                            elemOp.ConstantValue.Value,
                            elemTargetType ??
                                TranslationContext.GetRawCSharpOpType(elemOp, RawRoslynTypeReason.OverloadResolution),
                            appendOp.Syntax,
                            "AppendFormatted params argument"
                        )!!
                    )
                } else {
                    this.context.ReportUnsupported(
                        appendOp.Syntax,
                        "interpolated-string-handler packed params element has no G# expression form (issue #5965)."
                    )
                }
            }
        }

        private func TranslateHandlerAppendArgument(
            arg IArgumentOperation,
            appendOp IInterpolatedStringAppendOperation
        ) GExpression? {
            if appendOp.Kind == OperationKind.InterpolatedStringAppendLiteral {
                if arg.ArgumentKind == ArgumentKind.DefaultValue {
                    return this.TranslateOperationDefaultArgument(
                        appendOp.Syntax,
                        arg,
                        "AppendLiteral parameter",
                        coerceToParameterType: true
                    )
                }
                var literalValue = arg.Value
                while literalValue is IConversionOperation literalConv {
                    literalValue = literalConv.Operand
                }
                let text = literalValue.ConstantValue.Value as string ?? string.Empty
                return LiteralExpression.String(text)
            }
            if arg.ArgumentKind == ArgumentKind.DefaultValue {
                return this.TranslateOperationDefaultArgument(
                    appendOp.Syntax,
                    arg,
                    "AppendFormatted parameter",
                    coerceToParameterType: true
                )
            }
            if arg.Value.Syntax is not Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax holeSyntax {
                if arg.Value.ConstantValue.HasValue {
                    return this.MapConstantValue(
                        arg.Value.ConstantValue.Value,
                        TranslationContext.GetRawCSharpSymbolType(
                            arg.Parameter,
                            RawRoslynTypeReason.OverloadResolution
                        ) ??
                            TranslationContext.GetRawCSharpOpType(arg.Value, RawRoslynTypeReason.OverloadResolution),
                        appendOp.Syntax,
                        "AppendFormatted argument"
                    )
                }
                this.context.ReportUnsupported(
                    appendOp.Syntax,
                    "interpolated-string-handler append argument could not be lowered (issue #5965)."
                )
                return LiteralExpression.Null()
            }
            return this.TranslateExpressionForTargetParameter(holeSyntax, arg.Value, arg.Parameter)
        }

        private func TranslateExpressionForTargetParameter(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            operationValue IOperation,
            targetParameter IParameterSymbol?
        ) GExpression? {
            if targetParameter == nil {
                return this.TranslateExpression(expression)
            }
            return this.TranslateExpressionForTargetType(
                expression,
                operationValue,
                targetParameter,
                TranslationContext.GetRawCSharpParameterType(targetParameter, RawRoslynTypeReason.OverloadResolution)
            )
        }

        private func TranslateExpressionForTargetType(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            operationValue IOperation,
            targetParameter IParameterSymbol,
            targetType ITypeSymbol
        ) GExpression? {
            if (targetParameter.RefKind == RefKind.In || targetParameter.RefKind == RefKind.RefReadOnlyParameter) &&
                !targetParameter.ContainingSymbol.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                let translatedIn GExpression? = WithoutNonNullAssertion(this.TranslateExpression(expression))
                if translatedIn is IdentifierExpression inId &&
                    this.IsReadOnlyAddressableStorageOperation(operationValue) &&
                    SymbolEqualityComparer.IncludeNullability.Equals(
                        TranslationContext.GetRawCSharpOpType(operationValue, RawRoslynTypeReason.OverloadResolution),
                        targetType
                    ) {
                    return OutArgumentExpression("in", inId.Name)
                }
            }
            let targetIsPromotedSibling = !SymbolEqualityComparer.Default.Equals(
                targetParameter.ContainingAssembly,
                this.context.Compilation.Assembly
            ) &&
                targetParameter.ContainingAssembly?.Name is {} targetAsm &&
                targetAsm != this.context.Compilation.AssemblyName &&
                (this.context.RepositoryCompilations ?? this.context.SiblingCompilations)?.Any(
                    (comp CSharpCompilation) -> comp.AssemblyName == targetAsm
                ) == true &&
                this.ShouldPromoteToNullableReference(targetParameter)
            let analyzerNullable = this.IsGSharpNullableAnalyzerExpression(expression)
            let targetRequiresNonNull = (
                this.TargetWillRemainNonNullableReference(targetType, targetParameter, expression) &&
                    !targetIsPromotedSibling &&
                    !this.IsObliviousImportedInferredTypeParameterTarget(targetParameter, expression)
            ) ||
                (
                    analyzerNullable &&
                        !targetIsPromotedSibling &&
                        this.AnalyzerBridgeTargetIsNonNull(targetType, targetParameter, expression)
                )
            let hasUserDefinedConversion = this.GetUserDefinedConversionInputOperator(
                expression,
                targetType,
                out _
            ) != nil
            var translated GExpression? = this.CoerceCovariantArrayConversion(
                expression,
                this.CoercePointerConversion(
                    expression,
                    this.CoerceExpressionToTargetNumeric(
                        expression,
                        operationValue,
                        targetParameter,
                        this.TranslateExpression(expression)
                    )
                )
            )
            if this.TryBridgeTupleValue(expression, translated, targetType, targetParameter, out var bridgedTuple) {
                return bridgedTuple
            }
            if this.TryBridgeImmutableArrayToNullableElement(
                expression,
                translated,
                targetType,
                targetParameter,
                out var bridgedImmutableArray
            ) {
                return bridgedImmutableArray
            }
            if targetRequiresNonNull || hasUserDefinedConversion {
                translated = if IsNullOrSuppressedNull(expression) &&
                    targetType.IsReferenceType &&
                    (
                        targetParameter.ContainingAssembly?.Name == "Gsharp.Runtime.Values" ||
                            ContainsTypeParameter(
                                TranslationContext.GetRawCSharpParameterType(
                                    targetParameter.OriginalDefinition,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                            )
                    ) {
                    cast[GExpression](
                        DefaultValueExpression(
                            this.typeMapper.Map(
                                NullabilityImportAdapter.WithDeclaredNonNull(targetType),
                                this.context,
                                expression.GetLocation()
                            )
                        )
                    )
                } else {
                    this.ForgiveNullableReferenceValue(
                        expression,
                        translated,
                        targetType,
                        targetParameter,
                        includePromotedValue: true
                    )
                }
            } else if this.TryGetEmittedNonNullGenericSlotType(
                targetParameter,
                expression.GetLocation(),
                out var nonNullSlotType,
                expression
            ) {
                if IsNullOrSuppressedNull(expression) {
                    if translated is not DefaultValueExpression {
                        translated = DefaultValueExpression(nonNullSlotType)
                    }
                } else if !this.SinkInfersTypeFromValue(targetParameter, expression) &&
                    !this.GSharpExpressionIsStaticallyNonNull(expression, translated) {
                    translated = ParenthesizedExpression(
                        BinaryExpression(translated, "??", DefaultValueExpression(nonNullSlotType))
                    )
                }
            }
            return this.BridgeWidenedImplicitArrayConsumer(expression, translated, targetType, targetParameter)
        }

        private func CoerceExpressionToTargetNumeric(
            expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            operationValue IOperation,
            targetParameter IParameterSymbol,
            translated GExpression?
        ) GExpression? {
            var sourceType = this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.OverloadResolution)
            var convertedType = TranslationContext.GetRawCSharpOpType(
                operationValue,
                RawRoslynTypeReason.OverloadResolution
            )
            if !TryGetNumericKind(sourceType, out var srcKind) ||
                !TryGetNumericKind(convertedType, out var dstKind) ||
                srcKind == dstKind {
                return translated
            }
            let targetsConcrete = TryGetNumericKind(
                TranslationContext.GetRawCSharpParameterType(
                    targetParameter.OriginalDefinition,
                    RawRoslynTypeReason.OverloadResolution
                ),
                out _
            )
            if targetsConcrete &&
                (IsGSharpImplicitNumericWidening(srcKind, dstKind) || IsFoldableIntegerLiteral(expression)) {
                return translated
            }
            if expression is Microsoft.CodeAnalysis.CSharp.Syntax.LiteralExpressionSyntax literal &&
                literal.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.NumericLiteralExpression) {
                if !targetsConcrete {
                    return this.CoerceOperandTo(translated, convertedType, expression.GetLocation())
                }
                return this.CoerceConstantToUnsigned(expression, translated)
            }
            return this.CoerceOperandTo(translated, convertedType, expression.GetLocation())
        }

        private func TranslateInterpolatedString(
            interpolated Microsoft.CodeAnalysis.CSharp.Syntax.InterpolatedStringExpressionSyntax
        ) GExpression {
            if this.TryGetInterpolatedStringHandlerCreation(interpolated, out var handlerOp) {
                return this.TranslateInterpolatedStringHandlerCreation(handlerOp!!)
            }
            return this.TranslateInterpolatedStringLiteralParts(interpolated)
        }

        private func TranslateInterpolatedStringLiteralParts(
            interpolated Microsoft.CodeAnalysis.CSharp.Syntax.InterpolatedStringExpressionSyntax
        ) GExpression {
            // Issue #2015: the number of leading `$` characters on the string-start
            // token (StringStartToken.Text, e.g. "$\"", "$$\"\"\"", "$$$\"\"\"")
            // determines the interpolation-hole delimiter width N for THIS string.
            // For classic/N==1 interpolated strings (including 1-dollar raw
            // strings), a brace run of exactly 2 in the text token is Roslyn's
            // "escaped single literal brace" (see #1882) and must collapse to 1.
            // For raw interpolated strings with N>=2 dollars, brace-doubling is
            // NOT an escape at all: per the C# spec, any brace run SHORTER than N
            // is embedded verbatim, and any run of length >= N is already split by
            // the parser into (literal remainder) + (an actual hole, handled by
            // the InterpolationSyntax case below) — so InterpolatedStringTextSyntax
            // content for N>=2 never needs unescaping and must be copied as-is.
            var dollarCount = 0
            while dollarCount < interpolated.StringStartToken.Text.Length &&
                interpolated.StringStartToken.Text[dollarCount] == '$' {
                dollarCount++
            }
            let isClassicSingleDollar = dollarCount <= 1
            let parts = List[InterpolationPart]()
            for content in interpolated.Contents {
                switch content {
                    case text is InterpolatedStringTextSyntax {
                        // Issue #1882: Roslyn's ValueText does NOT unescape `{{`/`}}`
                        // (those are interpolation-hole delimiters, not string escapes).
                        // G# has no bare `{expr}` hole syntax (only `${expr}`/`$ident`,
                        // see Lexer.cs), so `{`/`}` are always plain literal chars in G#
                        // and need no escaping at all. Unescape here or the doubled
                        // braces get copied verbatim into the G# output.
                        let literalText = if isClassicSingleDollar {
                            text.TextToken.ValueText.Replace("{{", "{").Replace("}}", "}")
                        } else {
                            text.TextToken.ValueText
                        }
                        parts.Add(InterpolationPart.Literal(literalText))
                    }
                    case hole is InterpolationSyntax {
                        let alignment string? = hole.AlignmentClause?.Value.ToString()
                        let format string? = hole.FormatClause?.FormatStringToken.ValueText
                        parts.Add(InterpolationPart.Hole(this.TranslateExpression(hole.Expression), alignment, format))
                    }
                }
            }
            return InterpolatedStringExpression(parts)
        }

        private func BridgeInExtensionReceiver(
            syntax Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax,
            receiver GExpression?,
            method IMethodSymbol,
            prologue List[GStatement],
            receiverType ITypeSymbol? = nil,
            forceTemporary bool = false
        ) GExpression? {
            let original = if method.MethodKind == MethodKind.ReducedExtension && method.ReducedFrom is {} reduced {
                if method.IsGenericMethod {
                    reduced.ConstructedFrom.Construct(method.TypeArguments.ToArray())
                } else {
                    reduced
                }
            } else {
                method
            }
            if receiver is UnaryExpression{Operator: "in "} ||
                original.Parameters.Length == 0 ||
                original.Parameters[0].RefKind != RefKind.In {
                return receiver
            }
            let source = receiverType ??
                this.context.GetRawCSharpExpressionType(syntax, RawRoslynTypeReason.SyntaxDispatch)
            let target = TranslationContext.GetRawCSharpParameterType(
                original.Parameters[0],
                RawRoslynTypeReason.SyntaxDispatch
            )
            if source == nil ||
                target == nil ||
                !SymbolEqualityComparer.Default.Equals(source, target) ||
                SymbolEqualityComparer.IncludeNullability.Equals(source, target) {
                return receiver
            }
            if this.context.Compilation.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe") == nil {
                this.context.ReportUnsupported(
                    syntax,
                    "an in-extension receiver with different nested nullability requires System.Runtime.CompilerServices.Unsafe."
                )
                return receiver
            }
            var storage = receiver
            if forceTemporary ||
                !this.IsReadOnlyAddressableStorageOperation(this.context.SemanticModel.GetOperation(syntax)) {
                let name = this.AllocateCapturedReceiverName(syntax)
                prologue.Add(LocalDeclarationStatement(BindingKind.Let, name, initializer: receiver))
                storage = IdentifierExpression(name)
            }
            return UnaryExpression("in ", this.NullabilityByRefView(storage!!, source, target, syntax.GetLocation()))
        }

        // A readonly by-reference view of `storage` typed `target`, which differs from `source` only in
        // nested nullability annotations; they do not change CLR types, so the managed reference is
        // preserved. Callers check that System.Runtime.CompilerServices.Unsafe resolves.
        private func NullabilityByRefView(
            storage GExpression,
            source ITypeSymbol,
            target ITypeSymbol,
            location Location
        ) GExpression {
            let unsafeReceiver = this.StaticQualifierReceiver(
                this.context.Compilation.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe")!!,
                location
            )
            let asRef = InvocationExpression(
                MemberAccessExpression(unsafeReceiver, "AsRef"),
                []GExpression{UnaryExpression("in ", storage)}
            )
            return InvocationExpression(
                MemberAccessExpression(unsafeReceiver, "As"),
                []GExpression{AddressOf(asRef)},
                []GTypeReference{
                    this.typeMapper.Map(source, this.context, location)!!,
                    this.typeMapper.Map(target, this.context, location)!!
                }
            )
        }

        shared {
            /// Compares by-reference storage with its parameter type as gsc does: tuple labels are
            /// ignored, a reference leaf of a value tuple records which side is nullable, and every
            /// other position must be identical.
            private func ClassifyByRefStorage(
                storage GTypeReference,
                target GTypeReference,
                rawTarget ITypeSymbol?,
                ref storageNullable bool,
                ref targetNullable bool
            ) bool {
                if storage is TupleTypeReference storageTuple && target is TupleTypeReference targetTuple {
                    // A `(T1, T2)?` maps to a nullable tuple reference; its elements are on `Nullable<T>`'s argument.
                    let rawTuple ITypeSymbol? = if rawTarget is INamedTypeSymbol nullableTarget &&
                        nullableTarget.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T {
                        nullableTarget.TypeArguments[0]
                    } else {
                        rawTarget
                    }
                    let rawElements = (rawTuple as INamedTypeSymbol)?.TupleElements ??
                        ImmutableArray[IFieldSymbol].Empty
                    if storageTuple.IsNullable != targetTuple.IsNullable ||
                        storageTuple.ElementTypes.Count != targetTuple.ElementTypes.Count ||
                        rawElements.Length != targetTuple.ElementTypes.Count {
                        return false
                    }
                    for var i = 0; i < targetTuple.ElementTypes.Count; i++ {
                        let storageElement = storageTuple.ElementTypes[i]
                        let targetElement = targetTuple.ElementTypes[i]
                        let rawElement = TranslationContext.GetRawCSharpFieldType(
                            rawElements[i],
                            RawRoslynTypeReason.OverloadResolution
                        )
                        if storageElement.IsNullable != targetElement.IsNullable {
                            if !rawElement.IsReferenceType {
                                return false
                            }
                            if storageElement.IsNullable {
                                storageNullable = true
                            } else {
                                targetNullable = true
                            }
                        }
                        if !ClassifyByRefStorage(
                            CSharpTypeMapper.WithNullable(storageElement, false)!!,
                            CSharpTypeMapper.WithNullable(targetElement, false)!!,
                            rawElement,
                            ref storageNullable,
                            ref targetNullable
                        ) {
                            return false
                        }
                    }
                    return true
                }
                return EffectiveType.GTypeReferenceEquals(storage, target, identityConvertible: true)
            }

            private func UnwrapNamedOrConstrainedClassType(
                type ITypeSymbol?,
                visited HashSet[ITypeSymbol]? = nil
            ) INamedTypeSymbol? {
                if type is INamedTypeSymbol named {
                    return named
                }
                if type is ITypeParameterSymbol typeParameter {
                    let seen = visited ?? HashSet[ITypeSymbol](SymbolEqualityComparer.Default)
                    if !seen.Add(typeParameter) {
                        return nil
                    }
                    for constraint in typeParameter.ConstraintTypes {
                        if UnwrapNamedOrConstrainedClassType(constraint, seen) is {} constrainedNamed &&
                            constrainedNamed.TypeKind == TypeKind.Class {
                            return constrainedNamed
                        }
                    }
                }
                return nil
            }

            private func SameTypeDefinition(left INamedTypeSymbol?, right INamedTypeSymbol?) bool {
                if left == nil || right == nil {
                    return false
                }
                let leftDef = left.OriginalDefinition
                let rightDef = right.OriginalDefinition
                if SymbolEqualityComparer.Default.Equals(leftDef, rightDef) {
                    return true
                }
                return leftDef.MetadataName == rightDef.MetadataName &&
                    leftDef.ContainingAssembly != nil &&
                    rightDef.ContainingAssembly != nil &&
                    leftDef.ContainingAssembly.Identity.Equals(rightDef.ContainingAssembly.Identity) &&
                    leftDef.ContainingNamespace?.ToDisplayString() == rightDef.ContainingNamespace?.ToDisplayString() &&
                    (
                        (leftDef.ContainingType == nil && rightDef.ContainingType == nil) ||
                            SameTypeDefinition(leftDef.ContainingType, rightDef.ContainingType)
                    )
            }

            // Issue #3501 (GS0155): true when the containing type declares a
            // NON-generic same-name sibling of equal arity whose corresponding
            // parameter shares a generic original definition with the chosen
            // method's — the exact shape where gsc's erased inference lets the
            // invariant sibling win (AddRange(ImmutableArray<T>) vs
            // AddRange<TDerived>(ImmutableArray<TDerived>)). Anything looser
            // sprays explicit type arguments over ordinary LINQ shapes.
            private func HasErasureCollidingNonGenericSibling(chosen IMethodSymbol) bool {
                let definition = chosen.OriginalDefinition
                for member in chosen.ContainingType?.GetMembers(chosen.Name) ?? ImmutableArray[ISymbol].Empty {
                    if member is not IMethodSymbol sibling ||
                        sibling.IsGenericMethod ||
                        SymbolEqualityComparer.Default.Equals(sibling, definition) ||
                        sibling.Parameters.Length != definition.Parameters.Length {
                        continue
                    }
                    for var i = 0; i < sibling.Parameters.Length; i++ {
                        if TranslationContext.GetRawCSharpParameterType(
                            sibling.Parameters[i],
                            RawRoslynTypeReason.OverloadResolution
                        ) is INamedTypeSymbol{IsGenericType: true} siblingParam &&
                            TranslationContext.GetRawCSharpParameterType(
                                definition.Parameters[i],
                                RawRoslynTypeReason.OverloadResolution
                            ) is INamedTypeSymbol{IsGenericType: true} chosenParam &&
                            SymbolEqualityComparer.Default.Equals(
                                siblingParam.OriginalDefinition,
                                chosenParam.OriginalDefinition
                            ) {
                            return true
                        }
                    }
                }
                return false
            }

            private func RequiresQualifiedImportedContextualCall(
                method IMethodSymbol,
                includeGenericPrefix bool = false
            ) bool {
                if !method.DeclaringSyntaxReferences.IsDefaultOrEmpty {
                    return false
                }
                var context = IdentifierNameContext.Invocation
                if includeGenericPrefix {
                    context |= IdentifierNameContext.Index
                }
                return GSharp.Core.CodeAnalysis.Syntax.SyntaxFacts.IsReservedIdentifier(method.Name, context)
            }

            private func TryGetExplicitExtensionReceiverArgument(
                invocation IInvocationOperation,
                method IMethodSymbol,
                out receiver IArgumentOperation?
            ) bool {
                let receiverParameter = (method.ReducedFrom ?? method).Parameters[0]
                receiver = invocation.Arguments.FirstOrDefault(
                    (argument IArgumentOperation) -> argument.ArgumentKind != ArgumentKind.DefaultValue &&
                        argument.Syntax is ArgumentSyntax &&
                        SymbolEqualityComparer.Default.Equals(
                            argument.Parameter?.OriginalDefinition,
                            receiverParameter.OriginalDefinition
                        )
                )
                return receiver != nil
            }

            private func IsSupportedConditionalStaticHelperReceiver(
                expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax?
            ) bool -> expression is MemberBindingExpressionSyntax ||
                (
                    expression is MemberAccessExpressionSyntax member &&
                        IsSupportedConditionalStaticHelperReceiver(member.Expression)
                )

            private func DependsOnEnclosingConditionalReceiver(
                expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
            ) bool -> expression
                .DescendantNodesAndSelf(
                    descendIntoChildren: (node Microsoft.CodeAnalysis.SyntaxNode) -> !(
                        node is ConditionalAccessExpressionSyntax
                    )
                )
                .Any(
                    (node Microsoft.CodeAnalysis.SyntaxNode) -> node is MemberBindingExpressionSyntax ||
                        node is ElementBindingExpressionSyntax
                )

            /// Issue #1879: resolves the real declaring static class for a C# 14
            /// extension-block member. Roslyn declares such a member on a synthetic
            /// marker type (`INamedTypeSymbol.IsExtension`, named
            /// `"extension(T)"`) nested inside the class that physically owns the
            /// emitted G# member; this returns that enclosing class.
            /// @param symbol The bound call-site symbol (method or property).
            /// @param owner The real declaring class when matched.
            /// @returns `true` when [`symbol`](paramref) is a C# 14 extension-block member.
            private func TryGetExtensionBlockOwner(symbol ISymbol?, out owner INamedTypeSymbol?) bool {
                owner = if symbol?.ContainingType is {IsExtension: true} marker {
                    marker.ContainingType
                } else {
                    default(INamedTypeSymbol?)
                }
                return owner != nil
            }

            private func PassStaticExtensionHelperReceiver(receiver GExpression?, method IMethodSymbol?) GExpression? {
                let original IMethodSymbol? = method!!.ReducedFrom ?? method
                let refKind = original!!.Parameters[0].RefKind
                if refKind == RefKind.Ref || refKind == RefKind.Out {
                    if WithoutNonNullAssertion(receiver) is ThisExpression {
                        return OutArgumentExpression(if refKind == RefKind.Out { "out" } else { "ref" }, "this")
                    }
                    return AddressOf(receiver)
                }
                return receiver
            }

            /// Translates an argument list at a call site that may need lowering
            /// gsc's structural call model cannot express on its own (issue #1901):
            /// - a C#13 "params collection" parameter (`params List<T>`, `params IEnumerable<T>`, …) — gsc's own
            /// variadic parameter is always an array/slice ((cref:MapParameter)), so such a C# parameter is
            /// declared in G# as an ordinary parameter of the full collection type. An EXPANDED call
            /// (`Total(1, 2, 3)`, including the zero-argument `Total()` form) has no matching G# argument shape, so
            /// it is lowered here into an explicit collection construction (`Total(List[int32]{1, 2, 3})`) that
            /// becomes that single ordinary argument; the non-expanded, direct-collection form (`Total(someList)`)
            /// already binds a single ordinary argument as-is and needs no lowering.
            /// - a C#12 lambda default parameter value omitted at an INDIRECT call (`f()` where `f` is a
            /// local/field holding a lambda declared `(int x = 10) => …`). gsc's lambda parameters DO carry a
            /// default (`LambdaBinder.BindAndAttachParameterDefaultValue`), but it lives only on the lambda's own
            /// `ParameterSymbol` — the structural `FunctionTypeSymbol` that types the variable holding it (and that
            /// every indirect call through that variable binds against,
            /// `OverloadResolver.TryBindFunctionTypeArguments`) carries only parameter TYPES, never defaults, so
            /// gsc always requires the full arity at an indirect call. Roslyn already resolves the omitted argument
            /// to its constant default (`ArgumentKind.DefaultValue`) regardless of how the callee is invoked, so
            /// the missing argument is materialized explicitly here instead of being dropped.
            /// The params-collection shapes gsc can build FROM a call-site
            /// `List[T]{...}` literal (BuildConstruction has no other collection
            /// constructor to reach for): the concrete `List<T>` class itself,
            /// plus the interfaces it already implements. Matched structurally (single
            /// type argument) rather than by shape, per issue #1901 follow-up — a
            /// `HashSet<T>` or any user `[CollectionBuilder]` type has no
            /// gsc construction form and must gap instead of silently mismatching the
            /// declared parameter type. Object creation additionally lowers
            /// `Span<T>`/`ReadOnlySpan<T>` through an array argument,
            /// reusing gsc's existing array-to-span implicit conversion.
            private func IsSupportedParamsCollectionType(type ITypeSymbol) bool {
                if type is not INamedTypeSymbol{TypeArguments: [ITypeSymbol]} named {
                    return false
                }
                if named.Name == "List" &&
                    named.ContainingNamespace?.ToDisplayString() == "System.Collections.Generic" {
                    return true
                }
                // ADR-0173 / issue #3627: gsc's generalized variadic carriers
                // cover the span types too (`...ReadOnlySpan[T]` ≡ C#13's
                // preferred `params ReadOnlySpan<T>` form).
                if IsSpanParamsCollectionType(named) {
                    return true
                }
                let specialType = named.OriginalDefinition.SpecialType
                return specialType == SpecialType.System_Collections_Generic_IEnumerable_T ||
                    specialType == SpecialType.System_Collections_Generic_ICollection_T ||
                    specialType == SpecialType.System_Collections_Generic_IList_T ||
                    specialType == SpecialType.System_Collections_Generic_IReadOnlyList_T ||
                    specialType == SpecialType.System_Collections_Generic_IReadOnlyCollection_T
            }

            private func IsSpanParamsCollectionType(type ITypeSymbol?) bool -> type is INamedTypeSymbol{
                TypeArguments: [ITypeSymbol]
            } named &&
                named.ContainingNamespace?.ToDisplayString() == "System" &&
                (named.Name is "Span" or "ReadOnlySpan")

            private func IsEmptyParamsArgument(
                argument IArgumentOperation
            ) bool -> argument.ArgumentKind == ArgumentKind.ParamArray &&
                (argument.Value is IArrayCreationOperation and {Initializer: {ElementValues: {IsEmpty: true}}})

            // True when reassembling `operationArguments` by parameter ordinal
            // would emit two EXPLICIT operands in an order other than the one they
            // were written in — i.e. the explicit arguments'
            // ordinals are not ascending along the (evaluation-ordered) array.
            // Omitted `DefaultValue` slots never count: Roslyn resolves them to a
            // constant, which has no side effect to reorder.
            private func PermutesExplicitArguments(operationArguments ImmutableArray[IArgumentOperation]) bool {
                var previousOrdinal = -1
                for argumentOperation in operationArguments {
                    if argumentOperation.ArgumentKind == ArgumentKind.DefaultValue ||
                        IsEmptyParamsArgument(argumentOperation) {
                        continue
                    }
                    if argumentOperation.Parameter!!.Ordinal < previousOrdinal {
                        return true
                    }
                    previousOrdinal = argumentOperation.Parameter!!.Ordinal
                }
                return false
            }

            /// The G# address of [`operand`](paramref) (`&x`), the form
            /// every writable by-reference position takes.
            /// @param operand The translated variable.
            /// @returns The address-of expression.
            private func AddressOf(operand GExpression?) GExpression -> UnaryExpression(
                "&",
                WithoutNonNullAssertion(operand)
            )

            /// The G# `in` operand expression for an explicit readonly by-reference
            /// argument (`in this`, `in x.Value`, `in (*p)`).
            /// @param operand The translated storage operand.
            /// @returns The `in` expression.
            private func ReadOnlyAddressOf(operand GExpression?) GExpression {
                let unwrapped = WithoutNonNullAssertion(operand)
                let safeOperand = if CanStartRefArgumentOperand(unwrapped) {
                    unwrapped
                } else {
                    cast[GExpression](ParenthesizedExpression(unwrapped))
                }
                return UnaryExpression("in ", safeOperand)
            }

            private func CanStartRefArgumentOperand(operand GExpression?) bool -> switch operand {
                case _ is IdentifierExpression or _ is ThisExpression or _ is ParenthesizedExpression: true
                case member is MemberAccessExpression: CanStartRefArgumentOperand(member.Target)
                case index is IndexExpression: CanStartRefArgumentOperand(index.Target)
                case invocation is InvocationExpression: CanStartRefArgumentOperand(invocation.Target)
                case conversion is ConversionExpression: conversion.IsCheckedReferenceCast ||
                    conversion.TargetType is NamedTypeReference
                default: false
            }

            /// Drops a non-null assertion from a by-reference operand. `x!!` is
            /// a value, not a variable, so `&x!!` is rejected (GS9001);
            /// and the C# `!` it usually comes from (`ref x!`) only
            /// silences a warning, never changing the variable referenced.
            /// @param operand The translated by-reference operand.
            /// @returns The operand without an outermost `!!`.
            private func WithoutNonNullAssertion(operand GExpression?) GExpression? {
                if operand is NonNullAssertionExpression assertion {
                    return WithoutNonNullAssertion(assertion.Operand)
                }
                if operand is ParenthesizedExpression parenthesized {
                    let inner GExpression? = WithoutNonNullAssertion(parenthesized.Inner)
                    return if object.ReferenceEquals(inner, parenthesized.Inner) {
                        operand
                    } else {
                        cast[GExpression](ParenthesizedExpression(inner))
                    }
                }
                return operand
            }

            private func ContainsTypeParameter(type ITypeSymbol?) bool -> switch type {
                case _ is ITypeParameterSymbol: true
                case array is IArrayTypeSymbol: ContainsTypeParameter(array.ElementType)
                case named is INamedTypeSymbol: named.TypeArguments.Any(ContainsTypeParameter) ||
                    (named.ContainingType != nil && ContainsTypeParameter(named.ContainingType))
                case pointer is IPointerTypeSymbol: ContainsTypeParameter(pointer.PointedAtType)
                default: false
            }

            private func GetParamsElementType(
                parameter IParameterSymbol?
            ) ITypeSymbol? -> if parameter?.IsParams == true &&
                (
                    TranslationContext.GetRawCSharpParameterType(
                        parameter,
                        RawRoslynTypeReason.OverloadResolution
                    ) is IArrayTypeSymbol ||
                        IsSupportedParamsCollectionType(
                            TranslationContext.GetRawCSharpParameterType(
                                parameter,
                                RawRoslynTypeReason.OverloadResolution
                            )
                        )
                ) {
                ObliviousNullabilityAnalyzer.ParamsElementType(parameter)
            } else {
                default(ITypeSymbol?)
            }

            private func GetLambdaResultTargetType(
                lambda AnonymousFunctionExpressionSyntax,
                invoke IMethodSymbol?
            ) ITypeSymbol? {
                var targetResult = TranslationContext.GetRawCSharpReturnType(
                    invoke!!,
                    RawRoslynTypeReason.OverloadResolution
                )
                if lambda.AsyncKeyword.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.AsyncKeyword) &&
                    targetResult is INamedTypeSymbol task &&
                    task.Name == "Task" &&
                    task.ContainingNamespace?.ToDisplayString() == "System.Threading.Tasks" {
                    if !task.IsGenericType {
                        return nil
                    }
                    targetResult = task.TypeArguments[0]
                }
                return targetResult
            }

            private func GetLambdaResultExpressions(lambda AnonymousFunctionExpressionSyntax) IEnumerable[
                Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
            ] -> switch lambda
                .Body {
                case expression is Microsoft
                    .CodeAnalysis
                    .CSharp
                    .Syntax
                    .ExpressionSyntax: cast[IEnumerable[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]](
                        []Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax{expression}
                    )
                case block is BlockSyntax: block
                    .DescendantNodes(
                        (node Microsoft.CodeAnalysis.SyntaxNode) -> !(node is AnonymousFunctionExpressionSyntax) &&
                            !(node is LocalFunctionStatementSyntax)
                    )
                    .OfType[Microsoft.CodeAnalysis.CSharp.Syntax.ReturnStatementSyntax]()
                    .Where(
                        (
                            statement Microsoft.CodeAnalysis.CSharp.Syntax.ReturnStatementSyntax
                        ) -> statement.Expression != nil
                    )
                    .Select(
                        (statement Microsoft.CodeAnalysis.CSharp.Syntax.ReturnStatementSyntax) -> statement.Expression!!
                    )
                default: Enumerable.Empty[Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax]()
            }

            private func MethodGroupNeedsExactTarget(
                method IMethodSymbol?,
                invoke IMethodSymbol?,
                isImplicitConversion bool = true
            ) bool {
                if method!!.Parameters.Length != invoke!!.Parameters.Length ||
                    method!!.ReturnsVoid != invoke!!.ReturnsVoid {
                    return true
                }
                // Issue #3501 A5: gsc now accepts VARIANT method groups at
                // IMPLICIT conversion sites — a contravariant reference
                // parameter or covariant reference return converts directly,
                // under inference and against fixed delegate slots alike — so a
                // pure reference-variance mismatch no longer forces a wrapper
                // lambda there. An EXPLICIT C# delegate creation
                // (`(Func<...>)Group`, `new Func<...>(Group)`) still renders as
                // a G# construction, whose operand cannot be a variant group,
                // so those keep the wrapper. Ref-kind differences and
                // non-reference (identity-only) type changes always do.
                if !isImplicitConversion {
                    for var index = 0; index < method!!.Parameters.Length; index++ {
                        let methodParameter = method!!.Parameters[index]
                        let invokeParameter = invoke!!.Parameters[index]
                        if methodParameter.RefKind != invokeParameter.RefKind ||
                            !SymbolEqualityComparer.Default.Equals(
                                TranslationContext.GetRawCSharpParameterType(
                                    methodParameter,
                                    RawRoslynTypeReason.OverloadResolution
                                ),
                                TranslationContext.GetRawCSharpParameterType(
                                    invokeParameter,
                                    RawRoslynTypeReason.OverloadResolution
                                )
                            ) {
                            return true
                        }
                    }
                    return !method!!.ReturnsVoid &&
                        !SymbolEqualityComparer.Default.Equals(
                            TranslationContext.GetRawCSharpReturnType(method!!, RawRoslynTypeReason.OverloadResolution),
                            TranslationContext.GetRawCSharpReturnType(invoke!!, RawRoslynTypeReason.OverloadResolution)
                        )
                }
                for var index = 0; index < method!!.Parameters.Length; index++ {
                    let methodParameter = method!!.Parameters[index]
                    let invokeParameter = invoke!!.Parameters[index]
                    if methodParameter.RefKind != invokeParameter.RefKind {
                        return true
                    }
                    if !SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpParameterType(
                            methodParameter,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        TranslationContext.GetRawCSharpParameterType(
                            invokeParameter,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    ) &&
                        !IsReferenceVariantCompatible(
                            target: TranslationContext.GetRawCSharpParameterType(
                                methodParameter,
                                RawRoslynTypeReason.OverloadResolution
                            ),
                            source: TranslationContext.GetRawCSharpParameterType(
                                invokeParameter,
                                RawRoslynTypeReason.OverloadResolution
                            )
                        ) {
                        return true
                    }
                }
                return !method!!.ReturnsVoid &&
                    !SymbolEqualityComparer.Default.Equals(
                        TranslationContext.GetRawCSharpReturnType(method!!, RawRoslynTypeReason.OverloadResolution),
                        TranslationContext.GetRawCSharpReturnType(invoke!!, RawRoslynTypeReason.OverloadResolution)
                    ) &&
                    !IsReferenceVariantCompatible(
                        target: TranslationContext.GetRawCSharpReturnType(
                            invoke!!,
                            RawRoslynTypeReason.OverloadResolution
                        ),
                        source: TranslationContext.GetRawCSharpReturnType(
                            method!!,
                            RawRoslynTypeReason.OverloadResolution
                        )
                    )
            }

            // Issue #3501 A5: whether `source` converts to `target` by implicit
            // reference conversion — the variance C# permits between a method
            // group's signature and the target delegate's, mirrored by gsc since
            // its variant method-group support landed.
            private func IsReferenceVariantCompatible(target ITypeSymbol?, source ITypeSymbol?) bool {
                if target == nil || source == nil || target.IsValueType || source.IsValueType {
                    return false
                }
                for var current ITypeSymbol? = source;
                    current != nil;
                    current = (current as INamedTypeSymbol)?.BaseType {
                    if SymbolEqualityComparer.Default.Equals(current, target) {
                        return true
                    }
                }
                return source.AllInterfaces.Any(
                    (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(candidate, target)
                )
            }

            // Issue #3468: a synthesized method-group wrapper parameter takes its
            // name from the TARGET method's corresponding parameter (`path`,
            // `value`) so the wrapper reads like the surrounding arrow lambdas;
            // the established underscore suffix resolves reserved spellings and
            // collisions; `__arg{i}` remains only the fallback when no usable
            // source name exists. For extension-method groups the delegate's
            // parameters align to the ORIGINAL method's parameters AFTER the
            // receiver, so callers pass the receiver-stripped list, and the
            // captured receiver identifier is pre-seeded into
            // <paramref name="usedNames"/> so a derived name can never shadow it.
            private func MethodGroupWrapperNameParameters(method IMethodSymbol?, invoke IMethodSymbol?) ImmutableArray[
                IParameterSymbol
            ] {
                let original IMethodSymbol? = method!!.ReducedFrom ?? method
                if method!!.MethodKind == MethodKind.ReducedExtension {
                    return method!!.Parameters
                }
                return if original!!.IsExtensionMethod &&
                    original!!.Parameters.Length == invoke!!.Parameters.Length +
                    1 {
                    original!!.Parameters.RemoveAt(0)
                } else {
                    method!!.Parameters
                }
            }

            private func ReserveMethodGroupReceiverName(receiver GExpression?, usedNames HashSet[string]) {
                var current GExpression? = receiver
                while true {
                    switch current {
                        case conversion is ConversionExpression {
                            current = conversion.Operand
                        }
                        case assertion is NonNullAssertionExpression {
                            current = assertion.Operand
                        }
                        case parenthesized is ParenthesizedExpression {
                            current = parenthesized.Inner
                        }
                        case memberAccess is MemberAccessExpression {
                            current = memberAccess.Target
                        }
                        case conditionalAccess is ConditionalAccessExpression {
                            current = conditionalAccess.Target
                        }
                        case identifier is IdentifierExpression {
                            usedNames.Add(identifier.Name)
                            return
                        }
                        default {
                            return
                        }
                    }
                }
            }

            private func MethodGroupWrapperParameterName(
                nameAllocator EmittedNameAllocator,
                targetParameters ImmutableArray[IParameterSymbol],
                index int32,
                usedNames HashSet[string]
            ) string? {
                var candidate string? = if index < targetParameters.Length {
                    targetParameters[index].Name
                } else {
                    default(string?)
                }
                let occupied = HashSet[string](usedNames, StringComparer.Ordinal)
                for var parameterIndex = 0; parameterIndex < targetParameters.Length; parameterIndex++ {
                    if parameterIndex != index {
                        occupied.Add(targetParameters[parameterIndex].Name)
                    }
                }
                if string.IsNullOrEmpty(candidate) || candidate == "_" {
                    // Missing metadata has no source spelling to suffix, and `_`
                    // is a discard that cannot name the forwarded argument.
                    candidate = "__arg$index"
                } else {
                    candidate = nameAllocator.GetName(candidate, IdentifierNameContext.Parameter, occupied)
                }
                while occupied.Contains(candidate!!) || !usedNames.Add(candidate!!) {
                    candidate += "_"
                }
                return candidate
            }

            // Mirrors gsc's TryGetConstantIntegerValue (ExpressionBinder.Operators.cs):
            // a foldable constant integer expression is an integer numeric literal, or a
            // unary +/- applied (recursively) to one. Floating/decimal literals and any
            // other constant form (e.g. a `const` field or `ushort.MaxValue`) are NOT
            // folded by gsc and therefore keep their explicit call-site conversion.
            private func IsFoldableIntegerLiteral(
                expression Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax
            ) bool {
                switch expression {
                    case literal is Microsoft.CodeAnalysis.CSharp.Syntax.LiteralExpressionSyntax when literal.IsKind(
                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.NumericLiteralExpression
                    ) {
                        return (
                            literal.Token.Value is int8 or
                                uint8 or
                                int16 or
                                uint16 or
                                int32 or
                                uint32 or
                                int64 or
                                uint64
                        )
                    }
                    case unary is PrefixUnaryExpressionSyntax when unary.IsKind(
                        Microsoft.CodeAnalysis.CSharp.SyntaxKind.UnaryMinusExpression
                    ) ||
                        unary.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.UnaryPlusExpression) {
                        return IsFoldableIntegerLiteral(unary.Operand)
                    }
                    default {
                        return false
                    }
                }
            }

            // gsc's ADR-0044 implicit numeric widening lattice (mirrors
            // Conversion.NumericWideningTargets), keyed on the C# SpecialType of the
            // source → set of widening targets. `char` widens like an unsigned 16-bit
            // integer; `decimal` is a widening target of every integral source.
            private func IsGSharpImplicitNumericWidening(source SpecialType, target SpecialType) bool {
                return NumericWideningTargets.TryGetValue(source, out var targets) && targets.Contains(target)
            }

            // `nameof(x)` takes a name reference, not a value, so its argument must
            // never be wrapped in a `!!` non-null assertion (GS0190).
            private func IsNameOfArgument(argument ArgumentSyntax) bool {
                return (
                    argument.Parent?.Parent is InvocationExpressionSyntax and
                        {Expression: IdentifierNameSyntax and {Identifier: {ValueText: "nameof"}}}
                )
            }

            private func GetReferencedLocal(operation IOperation?) ILocalSymbol? {
                var operation = operation
                while operation is IConversionOperation conversion {
                    operation = conversion.Operand
                }
                return (operation as ILocalReferenceOperation)?.Local
            }

            private func BuildPositionalLoweredArguments(arguments IReadOnlyList[GExpression]) IReadOnlyList[
                (ParameterOrdinal int32, Value GExpression)
            ] {
                let lowered = List[(ParameterOrdinal int32, Value GExpression)](arguments.Count)
                for var index = 0; index < arguments.Count; index++ {
                    lowered.Add((index, UnwrapNamedArgument(arguments[index])))
                }
                return lowered
            }

            private func UnwrapNamedArgument(argument GExpression) GExpression -> (
                if argument is NamedArgumentExpression named { named.Value } else { argument }
            )

            /// Builds the canonical G# construction expression for a C# `new`:
            /// a call on the type name carrying any bracket type arguments
            /// (`List[int32](...)`, ADR-0115 §B.7).
            private func BuildConstruction(type GTypeReference?, arguments IReadOnlyList[GExpression]) GExpression {
                if type is NamedTypeReference named {
                    let typeArguments IReadOnlyList[GTypeReference]? = if named.TypeArguments.Count > 0 {
                        named.TypeArguments
                    } else {
                        default(IReadOnlyList[GTypeReference]?)
                    }
                    return InvocationExpression(
                        BuildNamedTypeCalleeExpression(named, ConstructionCalleeName(named.Name)),
                        arguments,
                        typeArguments
                    )
                }
                return InvocationExpression(IdentifierExpression(type!!.ToString()), arguments)
            }

            private func BuildNamedTypeCalleeExpression(
                named NamedTypeReference,
                calleeName string
            ) GExpression -> if named.ContainingType != nil {
                cast[GExpression](
                    MemberAccessExpression(TypeExpression(named.ContainingType), calleeName, isArrow: false)
                )
            } else {
                cast[GExpression](IdentifierExpression(calleeName))
            }

            /// Maps a constructed type's G# name to a callable construction callee.
            /// A G# primitive type keyword (`object`, `string`, `decimal`,
            /// …) is a language keyword, not a function, so constructing one
            /// (`new object()`, `new string(' ', n)`, target-typed `new()`)
            /// must spell a callable CLR type name instead — otherwise gsc reports
            /// GS0130 ("Function 'string' doesn't exist"). Most aliases use a
            /// qualified name. Object creation maps `object` and `string` through
            /// collision-safe import aliases before reaching this fallback.
            /// Non-keyword type names are returned unchanged.
            private func ConstructionCalleeName(typeName string) string -> switch typeName {
                case "object": "Object"
                case "string": "String"
                case "bool": "System.Boolean"
                case "char": "System.Char"
                case "decimal": "System.Decimal"
                case "int8": "System.SByte"
                case "uint8": "System.Byte"
                case "int16": "System.Int16"
                case "uint16": "System.UInt16"
                case "int32": "System.Int32"
                case "uint32": "System.UInt32"
                case "int64": "System.Int64"
                case "uint64": "System.UInt64"
                case "float32": "System.Single"
                case "float64": "System.Double"
                default: typeName
            }

            private func IsConditionalOrSwitchArm(value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) bool {
                var node Microsoft.CodeAnalysis.SyntaxNode? = value
                while (
                    node!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax or
                        CastExpressionSyntax
                ) {
                    node = node!!.Parent
                }
                return (
                    node!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.ConditionalExpressionSyntax conditional &&
                        (conditional.WhenTrue == node || conditional.WhenFalse == node)
                ) ||
                    (
                        node!!.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.SwitchExpressionArmSyntax arm &&
                            arm.Expression == node
                    )
            }

            private func ProjectionTypeFitsDestination(
                projectedType ITypeSymbol?,
                destinationType ITypeSymbol?
            ) bool -> destinationType == nil ||
                SymbolEqualityComparer.IncludeNullability.Equals(
                    NullabilityImportAdapter.WithAnnotationFrom(destinationType, projectedType!!),
                    projectedType
                )

            private func HasFixedElementContext(value Microsoft.CodeAnalysis.CSharp.Syntax.ExpressionSyntax) bool {
                var node Microsoft.CodeAnalysis.SyntaxNode? = value
                while node!!.Parent != nil {
                    switch node!!.Parent {
                        case Microsoft.CodeAnalysis.CSharp.Syntax.ParenthesizedExpressionSyntax {
                            node = node!!.Parent
                            continue
                        }
                        case CastExpressionSyntax {
                            node = node!!.Parent
                            continue
                        }
                        case argumentSyntax is ArgumentSyntax when argumentSyntax.Parent is TupleExpressionSyntax {
                            node = node!!.Parent
                            continue
                        }
                        case TupleExpressionSyntax {
                            node = node!!.Parent
                            continue
                        }
                        case initializer is InitializerExpressionSyntax {
                            if (
                                initializer.Parent is Microsoft
                                    .CodeAnalysis
                                    .CSharp
                                    .Syntax
                                    .ArrayCreationExpressionSyntax or
                                    Microsoft.CodeAnalysis.CSharp.Syntax.ObjectCreationExpressionSyntax or
                                    ImplicitObjectCreationExpressionSyntax
                            ) {
                                return true
                            }
                            node = initializer
                            continue
                        }
                        case ExpressionElementSyntax {
                            return true
                        }
                        default {
                            return false
                        }
                    }
                }
                return false
            }

            private func NullableTypeArgumentViolatesTranslatedConstraints(
                parameter ITypeParameterSymbol,
                owner INamedTypeSymbol? = nil,
                flow ObliviousContainerFlow? = nil
            ) bool -> !(flow?.IsRelaxedClassConstraint(parameter) == true) &&
                (
                    (parameter.HasNotNullConstraint && !IsDictionaryKeyTypeParameter(parameter)) ||
                        parameter.HasValueTypeConstraint ||
                        parameter.HasUnmanagedTypeConstraint ||
                        parameter.HasConstructorConstraint ||
                        (
                            !IsDictionaryKeyTypeParameter(parameter) &&
                                CSharpTypeMapper.TypeParameterForbidsNullableReferenceArgument(parameter, owner)
                        )
                )

            private func IsDictionaryKeyTypeParameter(
                parameter ITypeParameterSymbol
            ) bool -> parameter.TypeParameterKind == TypeParameterKind.Type &&
                parameter.Ordinal == 0 &&
                parameter.ContainingType?.OriginalDefinition.ToDisplayString() ==
            "System.Collections.Generic.Dictionary<TKey, TValue>"

            private func DerivesFromOrEquals(candidate INamedTypeSymbol?, target INamedTypeSymbol) bool {
                for var current INamedTypeSymbol? = candidate; current != nil; current = current!!.BaseType {
                    if SameTypeDefinition(current, target) {
                        return true
                    }
                }
                return false
            }

            private func GetEnclosingProjectionBodyScope(node Microsoft.CodeAnalysis.SyntaxNode) Microsoft
                .CodeAnalysis
                .SyntaxNode? {
                for ancestor in node.AncestorsAndSelf() {
                    if ancestor is BaseMethodDeclarationSyntax ||
                        ancestor is AccessorDeclarationSyntax ||
                        ancestor is LocalFunctionStatementSyntax ||
                        ancestor is AnonymousFunctionExpressionSyntax ||
                        ancestor is MemberDeclarationSyntax ||
                        ancestor is Microsoft.CodeAnalysis.CSharp.Syntax.CompilationUnitSyntax {
                        return ancestor
                    }
                }
                return nil
            }

            private func TypeContainsTypeParameter(type ITypeSymbol?, target ITypeParameterSymbol) bool {
                return (
                    type is ITypeParameterSymbol parameter &&
                        SymbolEqualityComparer.Default.Equals(parameter.OriginalDefinition, target.OriginalDefinition)
                ) ||
                    (type is IArrayTypeSymbol array && TypeContainsTypeParameter(array.ElementType, target)) ||
                    (type is IPointerTypeSymbol pointer && TypeContainsTypeParameter(pointer.PointedAtType, target)) ||
                    (
                        type is INamedTypeSymbol named &&
                            (
                                named.TypeArguments.Any(
                                    (argument ITypeSymbol) -> TypeContainsTypeParameter(argument, target)
                                ) ||
                                    (
                                        named.ContainingType is {} containing &&
                                            TypeContainsTypeParameter(containing, target)
                                    )
                            )
                    )
            }

            private func NamedTypeAndContainingTypes(type INamedTypeSymbol?) sequence[INamedTypeSymbol] {
                for var current INamedTypeSymbol? = type; current != nil; current = current!!.ContainingType {
                    yield current
                }
            }

            private func ProjectNamedType(
                type INamedTypeSymbol?,
                replacements IReadOnlyDictionary[ITypeParameterSymbol, ITypeSymbol]
            ) INamedTypeSymbol {
                var definition INamedTypeSymbol
                if type!!.ContainingType is {} containingType {
                    let projectedContainingType = ProjectNamedType(containingType, replacements)
                    definition = projectedContainingType
                        .GetTypeMembers(type!!.Name, type!!.Arity)
                        .First(
                            (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                candidate.OriginalDefinition,
                                type!!.OriginalDefinition
                            )
                        )
                } else {
                    definition = type!!.ConstructedFrom
                }
                if type!!.TypeArguments.IsEmpty {
                    return definition
                }
                let arguments = type!!.TypeArguments.ToArray()
                for var i = 0; i < arguments.Length; i++ {
                    if replacements.TryGetValue(type!!.OriginalDefinition.TypeParameters[i], out var replacement) {
                        arguments[i] = replacement
                    }
                }
                let immutableArguments = arguments.ToImmutableArray()
                return NullabilityImportAdapter.ConstructWithArgumentNullability(definition, immutableArguments)
            }

            private func GetContainingInvocation(generic GenericNameSyntax) InvocationExpressionSyntax? {
                var expression Microsoft.CodeAnalysis.SyntaxNode? = generic
                while (expression!!.Parent is MemberAccessExpressionSyntax member && member.Name == expression) ||
                    (expression!!.Parent is MemberBindingExpressionSyntax binding && binding.Name == expression) {
                    expression = expression!!.Parent
                }
                return if expression!!.Parent is InvocationExpressionSyntax invocation &&
                    invocation.Expression == expression {
                    invocation
                } else {
                    default(InvocationExpressionSyntax?)
                }
            }
        }

        private func MethodMayRequireManagedReferenceArrayProjection(method IMethodSymbol?) bool {
            if method == nil {
                return false
            }
            if this.effectiveTypes.TryGetMethodProjectionEligibility(method, out var eligible) {
                return eligible
            }
            let computed = CSharpToGSharpTranslator.MethodMayRequireManagedReferenceArrayProjection(
                method,
                this.context.Compilation
            )
            this.effectiveTypes.SetMethodProjectionEligibility(method, computed)
            return computed
        }
    }

    shared {
        internal func MethodMayRequireManagedReferenceArrayProjection(
            method IMethodSymbol?,
            compilation Compilation
        ) bool {
            if method == nil {
                return false
            }
            if TypeContainsRecognizedManagedReferenceConsumer(method.ContainingType, compilation) ||
                TypeContainsRecognizedManagedReferenceConsumer(method.ReceiverType, compilation) ||
                TypeContainsRecognizedManagedReferenceConsumer(
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.OverloadResolution),
                    compilation
                ) {
                return true
            }
            for parameter in method.Parameters {
                if TypeContainsRecognizedManagedReferenceConsumer(
                    TranslationContext.GetRawCSharpParameterType(parameter, RawRoslynTypeReason.OverloadResolution),
                    compilation
                ) {
                    return true
                }
            }
            return false
        }

        private func TypeContainsRecognizedManagedReferenceConsumer(type ITypeSymbol?, compilation Compilation) bool {
            return type != nil &&
                (
                    CSharpTypeMapper.IsRecognizedManagedReferenceConsumerType(type, compilation) ||
                        (
                            type is IArrayTypeSymbol array &&
                                TypeContainsRecognizedManagedReferenceConsumer(array.ElementType, compilation)
                        ) ||
                        (
                            type is IPointerTypeSymbol pointer &&
                                TypeContainsRecognizedManagedReferenceConsumer(pointer.PointedAtType, compilation)
                        ) ||
                        (
                            type is INamedTypeSymbol named &&
                                (
                                    named.TypeArguments.Any(
                                        (argument ITypeSymbol) -> TypeContainsRecognizedManagedReferenceConsumer(
                                            argument,
                                            compilation
                                        )
                                    ) ||
                                        (
                                            named.ContainingType is {} containing &&
                                                TypeContainsRecognizedManagedReferenceConsumer(containing, compilation)
                                        )
                                )
                        )
                )
        }

        private func TypeContainsRecognizedManagedReferenceArray(type ITypeSymbol, compilation Compilation) bool {
            return if type is IArrayTypeSymbol array {
                TypeContainsRecognizedManagedReferenceConsumer(array.ElementType, compilation)
            } else {
                (
                    if type is IPointerTypeSymbol pointer {
                        TypeContainsRecognizedManagedReferenceArray(pointer.PointedAtType, compilation)
                    } else {
                        type is INamedTypeSymbol named &&
                            (
                                named.TypeArguments.Any(
                                    (argument ITypeSymbol) -> TypeContainsRecognizedManagedReferenceArray(
                                        argument,
                                        compilation
                                    )
                                ) ||
                                    (
                                        named.ContainingType is {} containing &&
                                            TypeContainsRecognizedManagedReferenceArray(containing, compilation)
                                    )
                            )
                    }
                )
            }
        }
    }
}
