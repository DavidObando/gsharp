// <copyright file="ExpressionBinder.UserIndexers.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Lowering.Async
import System.Reflection

/// ADR-0187 / issue #4350: overload resolution for user-declared indexers.
/// A G# struct, class, or interface may declare several `prop this[...]`
/// indexers that differ by index-parameter signature, exactly like C#.
internal partial class ExpressionBinder {
    /// Returns every indexer visible on [`receiverType`](paramref):
    /// the indexers of the receiver's own definition and of its bases, with a
    /// base indexer hidden by a more-derived indexer of the same (substituted)
    /// signature (C# hide-by-signature). The returned properties are the OPEN
    /// definition members so their accessors resolve to emitted MethodDefs;
    /// each carries the substitution from its declaring level's type
    /// parameters to the receiver's type arguments (review finding: a
    /// constructed base such as `IBase[int32]` must keep its arguments).
    /// @param receiverType The indexed receiver's static type.
    /// @returns The visible indexers, most-derived first.
    private func GetVisibleUserIndexers(receiverType TypeSymbol) ImmutableArray[VisibleUserIndexer] {
        let builder = ImmutableArray.CreateBuilder[VisibleUserIndexer]()
        let owners = List[TypeSymbol]()
        let receiverSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]? = LevelSubstitution(
            receiverType,
            outer: nil
        )
        let AddLevel = func (
            level TypeSymbol,
            properties ImmutableArray[PropertySymbol],
            isReceiverLevel bool,
            isInterfaceHierarchy bool
        ) {
            let substitution = if isReceiverLevel {
                receiverSubstitution
            } else {
                MergeSubstitutions(receiverSubstitution, LevelSubstitution(level, receiverSubstitution))
            }
            // A constructed BASE level is reached through a receiver upcast to
            // that level (`IBase[int32]` under `IDerived`), so the accessor is
            // parented at the base's own constructed TypeSpec.
            var view TypeSymbol? = nil
            if !isReceiverLevel && LevelSubstitution(level, outer: nil) != nil {
                view = if receiverSubstitution != nil {
                    SubstituteIndexerType(level, receiverSubstitution)
                } else {
                    level
                }
            }
            let effectiveOwner TypeSymbol = view ?? level
            for property in properties {
                // Review finding (#4350): an explicit-interface indexer
                // (`prop (IRepo) this[...]`) is reachable only through its
                // interface, never by indexing the implementing type.
                if !property.IsIndexer || property.HasExplicitInterfaceClause {
                    continue
                }
                var hidden = false
                for var i = 0; i < builder.Count; i++ {
                    let existing = builder[i]
                    if object.ReferenceEquals(existing.Indexer, property) && Binder.SameConstraintType(
                        owners[i],
                        effectiveOwner
                    ) {
                        hidden = true
                        break
                    }
                    // For interfaces (`IC : IA, IB`), hide ONLY when `existing` comes from a strictly
                    // more-derived interface; unrelated interface siblings stay visible so callers report GS0266 (#6388).
                    if (!isInterfaceHierarchy || UserTypeIsMoreDerived(owners[i], effectiveOwner)) &&
                        SameSubstitutedIndexerSignature(existing, property, substitution) {
                        hidden = true
                        break
                    }
                }
                if !hidden {
                    if isInterfaceHierarchy {
                        for var i = builder.Count - 1; i >= 0; i-- {
                            if UserTypeIsMoreDerived(effectiveOwner, owners[i]) &&
                                SameSubstitutedIndexerSignature(builder[i], property, substitution) {
                                builder.RemoveAt(i)
                                owners.RemoveAt(i)
                            }
                        }
                    }
                    builder.Add(VisibleUserIndexer(property, substitution, view))
                    owners.Add(effectiveOwner)
                }
            }
        }
        switch receiverType {
            case structType is StructSymbol {
                let structDefinition = structType.Definition ?? structType
                for level in structDefinition.GetHierarchy() {
                    AddLevel(
                        level,
                        (level.Definition ?? level).Properties,
                        object.ReferenceEquals(level, structDefinition),
                        isInterfaceHierarchy: false
                    )
                }
            }
            case interfaceType is InterfaceSymbol {
                for level in interfaceType.SelfAndAllBaseInterfaces() {
                    AddLevel(
                        level,
                        (level.Definition ?? level).Properties,
                        object.ReferenceEquals(level, interfaceType),
                        isInterfaceHierarchy: true
                    )
                }
            }
        }
        return builder.ToImmutable()
    }

    // The substitution from a constructed level's definition type parameters to
    // its type arguments, each argument re-substituted through the receiver's
    // own map (`IDerived[U] : IBase[U]` indexed as `IDerived[int32]`).
    private func LevelSubstitution(level TypeSymbol, outer Dictionary[TypeParameterSymbol, TypeSymbol]?) Dictionary[
        TypeParameterSymbol,
        TypeSymbol
    ]? {
        let (definitionParameters, typeArguments) = switch level {
            case StructSymbol{Definition: {} definition} constructed when !object.ReferenceEquals(
                definition,
                constructed
            ): (definition.TypeParameters, constructed.TypeArguments)
            case InterfaceSymbol{Definition: {} definition} constructed when !object.ReferenceEquals(
                definition,
                constructed
            ): (definition.TypeParameters, constructed.TypeArguments)
            default: (ImmutableArray[TypeParameterSymbol].Empty, ImmutableArray[TypeSymbol].Empty)
        }
        if definitionParameters.IsDefaultOrEmpty ||
            typeArguments.IsDefaultOrEmpty ||
            definitionParameters.Length != typeArguments.Length {
            return nil
        }
        let map_ = Dictionary[TypeParameterSymbol, TypeSymbol](definitionParameters.Length)
        for var i = 0; i < definitionParameters.Length; i++ {
            map_[definitionParameters[i]] = if outer != nil {
                SubstituteIndexerType(typeArguments[i], outer)
            } else {
                typeArguments[i]
            }
        }
        return map_
    }

    private func SameSubstitutedIndexerSignature(
        existing VisibleUserIndexer,
        candidate PropertySymbol,
        candidateSubstitution Dictionary[TypeParameterSymbol, TypeSymbol]?
    ) bool {
        if existing.Indexer.Parameters.Length != candidate.Parameters.Length {
            return false
        }
        for var i = 0; i < candidate.Parameters.Length; i++ {
            if existing.Indexer.Parameters[i].RefKind != candidate.Parameters[i].RefKind ||
                !DeclarationBinder.TypeSignaturesEquivalent(
                    SubstituteIndexerType(existing.Indexer.Parameters[i].Type, existing.Substitution),
                    SubstituteIndexerType(candidate.Parameters[i].Type, candidateSubstitution)
                ) {
                return false
            }
        }
        return true
    }

    /// Selects the user indexer an index access with
    /// [`argumentCount`](paramref) arguments binds to.
    /// @param receiverType The indexed receiver's static type.
    /// @param argumentCount The number of index arguments written.
    /// @param bindArguments Binds the index arguments; called only when
    /// more than one indexer of the right arity remains, so a single-candidate
    /// access keeps target-typed argument binding.
    /// @param location The location used for resolution diagnostics.
    /// @param indexer The selected OPEN indexer.
    /// @param substitution The receiver's type-parameter substitution, if any.
    /// @param boundArguments The pre-bound arguments, or default when not bound.
    /// @param reported Whether a resolution diagnostic was reported.
    /// @param view The constructed base type to view the receiver as, when the indexer is inherited from
    /// one.
    /// @returns `true` when an indexer was selected.
    private func TryResolveUserIndexer(
        receiverType TypeSymbol,
        argumentCount int32,
        bindArguments() -> ImmutableArray[BoundExpression],
        location TextLocation,
        @NotNullWhen(true) out indexer PropertySymbol?,
        out substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
        out boundArguments ImmutableArray[BoundExpression],
        out reported bool,
        out view TypeSymbol?
    ) bool -> TryResolveUserIndexer(
        receiverType,
        argumentCount,
        bindArguments,
        location,
        out indexer,
        out substitution,
        out boundArguments,
        out reported,
        out view,
        deferNoApplicableDiagnostic: false,
        out _
    )

    private func TryResolveUserIndexer(
        receiverType TypeSymbol,
        argumentCount int32,
        bindArguments() -> ImmutableArray[BoundExpression],
        location TextLocation,
        @NotNullWhen(true) out indexer PropertySymbol?,
        out substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
        out boundArguments ImmutableArray[BoundExpression],
        out reported bool,
        out view TypeSymbol?,
        deferNoApplicableDiagnostic bool,
        out noApplicable bool
    ) bool {
        indexer = nil
        substitution = nil
        view = nil
        boundArguments = default(ImmutableArray[BoundExpression])
        reported = false
        noApplicable = false
        let visible = GetVisibleUserIndexers(receiverType)
        if visible.IsEmpty {
            return false
        }
        let hasInheritedClrIndexer = receiverType is StructSymbol structReceiver &&
            GetInheritedClrBaseType(structReceiver, $scope.References) is {} inheritedClrTarget &&
            memberLookup.HasVisibleClrIndexer(receiverType, inheritedClrTarget)
        let arityMatches = ImmutableArray.CreateBuilder[VisibleUserIndexer]()
        for candidate in visible {
            if AcceptsIndexArgumentCount(candidate.Indexer, argumentCount) {
                arityMatches.Add(candidate)
            }
        }
        if arityMatches.Count == 0 {
            if visible.Length > 1 && !hasInheritedClrIndexer {
                if deferNoApplicableDiagnostic {
                    noApplicable = true
                    return false
                }
                let _ = bindArguments()
                Diagnostics.ReportNoApplicableOverload(location, "this[]")
                reported = true
            }
            return false
        }
        if arityMatches.Count == 1 && !hasInheritedClrIndexer {
            indexer = arityMatches[0].Indexer
            substitution = arityMatches[0].Substitution
            view = arityMatches[0].View
            return true
        }
        boundArguments = bindArguments()
        for argument in boundArguments {
            if !IsDeferredBranchyArgumentPlaceholder(argument, out _) &&
                (
                    argument is BoundErrorExpression ||
                        (
                            argument.Type == TypeSymbol.Error &&
                                !(
                                    argument is BoundDefaultExpression &&
                                        argument.Syntax is DefaultExpressionSyntax{TypeClause: nil}
                                )
                        )
                ) {
                reported = true
                return false
            }
        }
        // Rank the candidates through the ordinary user-overload resolver by
        // presenting each indexer as a synthetic function over its (receiver-
        // substituted) index parameters.
        let synthetic = ImmutableArray.CreateBuilder[FunctionSymbol](arityMatches.Count)
        let byFunction = Dictionary[FunctionSymbol, VisibleUserIndexer](arityMatches.Count)
        for visibleCandidate in arityMatches {
            let candidate = visibleCandidate.Indexer
            let candidateSubstitution = visibleCandidate.Substitution
            let parameters = ImmutableArray.CreateBuilder[ParameterSymbol](candidate.Parameters.Length)
            for parameter in candidate.Parameters {
                let syntheticParameter = ParameterSymbol(
                    parameter,
                    SubstituteIndexerType(parameter.Type, candidateSubstitution)
                )
                if parameter.HasExplicitDefaultValue {
                    syntheticParameter.SetExplicitDefaultValue(parameter.ExplicitDefaultValue)
                }
                parameters.Add(syntheticParameter)
            }
            let function = FunctionSymbol(
                "this[]",
                parameters.MoveToImmutable(),
                SubstituteIndexerType(candidate.Type, candidateSubstitution)
            )
            if (hasInheritedClrIndexer || deferNoApplicableDiagnostic) && !overloads.IsUserCallableApplicable(
                function,
                argumentCount,
                boundArguments
            ) {
                continue
            }
            synthetic.Add(function)
            byFunction[function] = visibleCandidate
        }
        if synthetic.Count == 0 {
            if hasInheritedClrIndexer {
                return false
            }
            if deferNoApplicableDiagnostic {
                noApplicable = true
                return false
            }
        }
        let selected FunctionSymbol? = overloads.SelectBestInstanceOverload(
            synthetic.ToImmutable(),
            argumentCount,
            argumentNames: default(ImmutableArray[string]),
            boundArguments,
            out var ambiguous,
            out _
        )
        if selected == nil {
            if !ambiguous && hasInheritedClrIndexer {
                return false
            }
            if !ambiguous && deferNoApplicableDiagnostic {
                noApplicable = true
                return false
            }
            if ambiguous {
                Diagnostics.ReportAmbiguousOverloadResolution(location, "this[]")
            } else {
                Diagnostics.ReportNoApplicableOverload(location, "this[]")
            }
            reported = true
            return false
        }
        let resolvedIndexer = byFunction[selected].Indexer
        indexer = resolvedIndexer
        substitution = byFunction[selected].Substitution
        view = byFunction[selected].View
        for var i = 0; i < boundArguments.Length && i < resolvedIndexer.Parameters.Length; i++ {
            let parameterType = SubstituteIndexerType(resolvedIndexer.Parameters[i].Type, substitution)
            if boundArguments[i] is BoundDefaultExpression &&
                boundArguments[i].Type == TypeSymbol.Error &&
                boundArguments[i].Syntax is DefaultExpressionSyntax{TypeClause: nil} bareDefaultSyntax {
                boundArguments = boundArguments.SetItem(i, BoundDefaultExpression(bareDefaultSyntax, parameterType))
            } else if boundArguments[i].Syntax is InterpolatedStringExpressionSyntax interpolatedSyntax &&
                IsFormattableStringTargetType(parameterType) {
                boundArguments = boundArguments.SetItem(
                    i,
                    BindInterpolatedStringAsFormattable(interpolatedSyntax, parameterType)
                )
            }
        }
        return true
    }

    /// Jointly selects an exact `System.Index` / `System.Range` indexer across a concrete source type
    /// and its inherited CLR base/interfaces (#6388).
    private func TryResolveConcreteExactIndexer(
        receiverType TypeSymbol,
        clrType Type?,
        target BoundExpression,
        parameterClrType Type,
        out userWinner(
            Constraint TypeSymbol,
            Owner TypeSymbol,
            Indexer PropertySymbol,
            Sub Dictionary[TypeParameterSymbol, TypeSymbol]?,
            View TypeSymbol?
        )?,
        out clrWinner(Symbol TypeSymbol, Property PropertyInfo)?,
        out ambiguous bool
    ) bool -> TryResolveConstrainedIndexerByParamType(
        List[TypeSymbol]{receiverType},
        CollectConcreteSourceClrAncestors(receiverType, clrType),
        target,
        parameterClrType,
        out userWinner,
        out clrWinner,
        out ambiguous
    )

    /// Binds a read of a selected user indexer: converts each index argument
    /// to its (substituted) parameter type and calls the getter.
    /// @param target The indexed receiver.
    /// @param indexer The selected OPEN indexer.
    /// @param substitution The receiver's type-parameter substitution.
    /// @param convert Converts argument `i` to the given parameter and type.
    /// @param targetLocation The receiver location for diagnostics.
    /// @param writtenArgumentCount How many index arguments were written;
    /// trailing optional parameters beyond them take their declared defaults.
    /// @returns The bound getter call, or an error when the indexer has no getter.
    private func BindUserIndexerRead(
        target BoundExpression,
        indexer PropertySymbol,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
        convert(int32, TypeSymbol) -> BoundExpression,
        targetLocation TextLocation,
        writtenArgumentCount int32? = nil,
        receiverTypeOverride TypeSymbol? = nil,
        constrainedReceiverTypeParameter TypeParameterSymbol? = nil,
        constrainedInterfaceType TypeSymbol? = nil,
        indexSyntaxAt((int32) -> ExpressionSyntax?)? = nil
    ) BoundExpression {
        let argumentCount = writtenArgumentCount ?? indexer.Parameters.Length
        if indexer.GetterSymbol == nil {
            Diagnostics.ReportTypeNotIndexable(targetLocation, target.Type)
            return BoundErrorExpression(nil)
        }
        let arguments = ImmutableArray.CreateBuilder[BoundExpression](indexer.Parameters.Length)
        {
            let receiverSpan = DiagnosticPayloads.ResolveReceiverSpan(nil, target.Syntax, nil, targetLocation.Text) ??
                (
                    if targetLocation.Span.Length > 0 {
                        targetLocation.Span
                    } else {
                        default(TextSpan?)
                    }
                )
            using let _ = Diagnostics.PushCallDiagnosticContext(
                DiagnosticBag.CallDiagnosticContext(
                    callText: targetLocation.Text,
                    callSpan: TextSpan(0, targetLocation.Text?.Length ?? 0),
                    calleeName: "this[]",
                    calleeProperty: indexer,
                    calleePropertyOwner: target.Type,
                    receiverSpan: receiverSpan,
                    receiverType: receiverTypeOverride ?? target.Type
                )
            )
            let readCallerInfo = CallerInfo.ForPositionalUserCall(
                targetLocation,
                getCurrentFunction(),
                indexer.Parameters,
                (k int32) -> indexSyntaxAt?(k) ??
                    (
                        if k < arguments.Count {
                            arguments[k].Syntax as ExpressionSyntax
                        } else {
                            default(ExpressionSyntax?)
                        }
                    ),
                argumentCount
            )
            for var i = 0; i < indexer.Parameters.Length; i++ {
                let parameter = indexer.Parameters[i]
                let parameterType = SubstituteIndexerType(parameter.Type, substitution)
                arguments.Add(
                    if i < argumentCount {
                        convert(i, parameterType)
                    } else {
                        BindUserIndexerDefaultArgument(parameter, parameterType, readCallerInfo)
                    }
                )
            }
        }
        if !CheckUserIndexerAccessibility(indexer, requireGetter: true, requireSetter: false, targetLocation) {
            return BoundErrorExpression(nil)
        }
        return BoundUserInstanceCallExpression(
            nil,
            target,
            indexer.GetterSymbol!!,
            arguments.MoveToImmutable(),
            SubstituteIndexerType(indexer.Type, substitution),
            constrainedReceiverTypeParameter,
            constrainedInterfaceType
        )
    }

    private func BindIndexArgumentExpression(syntax ExpressionSyntax) BoundExpression {
        recordDeferredArgumentSnapshot?(syntax)
        var bound BoundExpression
        if syntax is RefArgumentExpressionSyntax refArgument {
            let placeholder ParameterSymbol? = if refArgument.IsInlineDeclaration {
                ParameterSymbol("index", TypeSymbol.Error, refKind: RefKind.None)
            } else {
                default(ParameterSymbol?)
            }
            bound = BindRefArgumentExpression(refArgument, placeholder)
        } else if IsTargetDependentBlockArgumentSyntax(syntax) {
            return BoundErrorExpression(syntax)
        } else if IsTargetTypedBranchyArgumentSyntax(syntax) {
            let previous = binderCtx.DeferTargetlessConditional
            this.binderCtx.DeferTargetlessConditional = true
            try {
                bound = BindExpression(syntax)
            } finally {
                this.binderCtx.DeferTargetlessConditional = previous
            }
            if IsDeferredBranchyArgumentPlaceholder(bound, out _) {
                return bound
            }
        } else {
            bound = BindExpression(syntax)
        }
        ApplySubExpressionNarrowingEffects(syntax, bound)
        return bound
    }

    private func BindUserIndexerArgument(
        syntax ExpressionSyntax,
        preBoundArguments ImmutableArray[BoundExpression],
        fallbackPreBound BoundExpression?,
        parameter ParameterSymbol,
        parameterType TypeSymbol,
        argumentIndex int32
    ) BoundExpression {
        var preBound BoundExpression? = fallbackPreBound
        if !preBoundArguments.IsDefault && argumentIndex < preBoundArguments.Length {
            preBound = preBoundArguments[argumentIndex]
        }
        if preBound == nil {
            recordDeferredArgumentSnapshot?(syntax)
        }
        let location = syntax.Location
        let converted BoundExpression = if syntax is RefArgumentExpressionSyntax refArgument {
            let argumentRefKind = Binder.GetRefKindFromModifier(refArgument.RefKindModifier)
            let bound BoundExpression = preBound ?? BindRefArgumentExpression(refArgument, parameter)
            if refArgument.IsInlineDeclaration {
                if preBound is BoundAddressOfExpression preBoundAddr && preBoundAddr.Operand is BoundErrorExpression {
                    let _ = BindRefArgumentExpression(refArgument, parameter)
                }
                BoundErrorExpression(syntax)
            } else if argumentRefKind != parameter.RefKind {
                Diagnostics.ReportRefKindMismatch(
                    location,
                    argumentIndex + 1,
                    parameter.Name,
                    Binder.RefKindToString(parameter.RefKind),
                    Binder.RefKindToString(argumentRefKind)
                )
                BoundErrorExpression(syntax)
            } else {
                conversions.BindCallArgumentWithRefKind(location, bound, parameterType, parameter, argumentIndex + 1)
            }
        } else if parameter.RefKind == RefKind.In {
            var bound BoundExpression
            if preBound != nil &&
                !IsDeferredBranchyArgumentPlaceholder(preBound, out _) &&
                !(
                    !conversions.ClassifyArgumentConversion(preBound, parameterType).IsImplicit &&
                        !conversions.CanApplyUserDefinedImplicitArgumentConversion(preBound, parameterType) &&
                        TryGetUnifiedBranchySyntax(preBound, out _) &&
                        CanRebindUnifiedBranchyArgumentTo(preBound, parameterType, conversions)
                ) {
                bound = preBound
            } else if preBound != nil {
                bound = if TryGetUnifiedBranchySyntax(preBound, out var unifiedIndexerSyntax) {
                    let syntaxToRebind = unifiedIndexerSyntax
                    let rebind() -> BoundExpression = () -> BindExpression(syntaxToRebind, parameterType)
                    if rebindDeferredArgumentWithSnapshot != nil {
                        rebindDeferredArgumentWithSnapshot(syntaxToRebind, rebind)
                    } else {
                        rebind()
                    }
                } else {
                    conversions.BindConversion(location, preBound, parameterType, callParameter: parameter)
                }
            } else if syntax is BlockExpressionSyntax ||
                syntax is DefaultExpressionSyntax ||
                syntax is InterpolatedStringExpressionSyntax {
                bound = conversions.BindConversion(syntax, parameterType)
            } else {
                bound = BindExpression(syntax)
            }
            conversions.BindCallArgumentWithRefKind(location, bound, parameterType, parameter, argumentIndex + 1)
        } else if preBound != nil {
            if !conversions.ClassifyArgumentConversion(preBound, parameterType).IsImplicit &&
                !conversions.CanApplyUserDefinedImplicitArgumentConversion(preBound, parameterType) &&
                TryGetUnifiedBranchySyntax(preBound, out var unifiedIndexerSyntax) &&
                CanRebindUnifiedBranchyArgumentTo(preBound, parameterType, conversions) {
                let syntaxToRebind = unifiedIndexerSyntax
                let rebind() -> BoundExpression = () -> BindExpression(syntaxToRebind, parameterType)
                if rebindDeferredArgumentWithSnapshot != nil {
                    rebindDeferredArgumentWithSnapshot(syntaxToRebind, rebind)
                } else {
                    rebind()
                }
            } else {
                conversions.BindConversion(location, preBound, parameterType, callParameter: parameter)
            }
        } else {
            conversions.BindConversion(syntax, parameterType)
        }
        if preBound == nil {
            ApplySubExpressionNarrowingEffects(syntax, converted)
        }
        return converted
    }

    private func CaptureUserIndexerArgument(
        argument BoundExpression,
        statements ImmutableArray[BoundStatement].Builder
    ) BoundExpression {
        if !(argument is BoundAddressOfExpression address) {
            if argument is BoundVariableExpression && argument.Type is ByRefTypeSymbol {
                return argument
            }
            if argument is BoundConditionalAddressExpression condAddress {
                let condReference = BoundAddressOfExpression(
                    condAddress.Syntax,
                    BoundDereferenceExpression(condAddress.Syntax, condAddress),
                    unmanaged: false,
                    isReadOnly: true
                )
                let condLocal = DeclareRangeTemp("index", condReference.Type, condReference, statements)
                condLocal.ManagedReferenceOrigin = condAddress
                return BoundVariableExpression(condAddress.Syntax, condLocal)
            }
            let argumentLocal = DeclareRangeTemp("index", argument.Type, argument, statements)
            return BoundVariableExpression(nil, argumentLocal)
        }
        var spilledValue BoundExpression? = nil
        if OverloadResolver.TryGetImplicitInSpilledValue(address, out spilledValue) && spilledValue != nil {
            let tempType TypeSymbol = if address.Type is ByRefTypeSymbol addressByRef {
                addressByRef.PointeeType
            } else {
                spilledValue.Type
            }
            let spilledLocal = DeclareRangeTemp("index", tempType, spilledValue, statements)
            return address.Update(BoundVariableExpression(address.Syntax, spilledLocal))
        }
        let referenceLocal = DeclareRangeTemp("index", address.Type, address, statements)
        referenceLocal.ManagedReferenceOrigin = address
        return BoundVariableExpression(address.Syntax, referenceLocal)
    }

    private func RequiresSuspensionFreeAddressCapture(argument BoundExpression) bool {
        if argument is BoundVariableExpression{Variable: LocalVariableSymbol{ManagedReferenceOrigin: {} origin}} {
            return RequiresSuspensionFreeAddressCapture(origin)
        }
        if argument is BoundConditionalAddressExpression condAddress {
            return RefCapabilities.IsBorrowedLocation(condAddress) ||
                !CanReconstructAddressAcrossSuspension(condAddress.WhenTrueOperand) ||
                !CanReconstructAddressAcrossSuspension(condAddress.WhenFalseOperand)
        }
        if !(argument is BoundAddressOfExpression address) {
            return argument.Type is ByRefTypeSymbol
        }
        if address.IsUnmanaged {
            return false
        }
        var spilledValue BoundExpression? = nil
        if OverloadResolver.TryGetImplicitInSpilledValue(address, out spilledValue) && spilledValue != nil {
            return false
        }
        return RefCapabilities.IsBorrowedLocation(address) || !CanReconstructAddressAcrossSuspension(address.Operand)
    }

    private func CanReconstructAddressAcrossSuspension(operand BoundExpression) bool -> switch operand {
        case BoundVariableExpression{Variable: var variable} when operand.Type is not ByRefTypeSymbol: variable is not(
            LocalVariableSymbol and {RefKind: not RefKind.None}
        ) &&
            variable is not(ParameterSymbol and {RefKind: not RefKind.None})
        case BoundFieldAccessExpression{Receiver: nil}: true
        case BoundFieldAccessExpression{Receiver: {} receiver}: Binder.IsReferenceTypeForConstraint(receiver.Type) ||
            CanReconstructAddressAcrossSuspension(receiver)
        case BoundClrPropertyAccessExpression{Member: FieldInfo, Receiver: nil}: true
        case BoundClrPropertyAccessExpression{
            Member: FieldInfo,
            Receiver: {} receiver
        }: Binder.IsReferenceTypeForConstraint(receiver.Type) || CanReconstructAddressAcrossSuspension(receiver)
        case BoundIndexExpression{IsArrayBackedElementAccess: true}: true
        case BoundTupleElementAccessExpression{Receiver: var receiver}: CanReconstructAddressAcrossSuspension(receiver)
        case BoundBlockExpression{Expression: var inner}: CanReconstructAddressAcrossSuspension(inner)
        case BoundConditionalExpression cond: CanReconstructAddressAcrossSuspension(cond.WhenTrue) &&
            CanReconstructAddressAcrossSuspension(cond.WhenFalse)
        case BoundDereferenceExpression{Operand: BoundAddressOfExpression inner}: CanReconstructAddressAcrossSuspension(
            inner.Operand
        )
        case BoundDereferenceExpression{Operand: BoundBlockExpression block}: CanReconstructAddressAcrossSuspension(
            BoundDereferenceExpression(block.Syntax, block.Expression)
        )
        case BoundDereferenceExpression{
            Operand: BoundConditionalExpression cond
        }: CanReconstructAddressAcrossSuspension(BoundDereferenceExpression(cond.WhenTrue.Syntax, cond.WhenTrue)) &&
            CanReconstructAddressAcrossSuspension(BoundDereferenceExpression(cond.WhenFalse.Syntax, cond.WhenFalse))
        case BoundDereferenceExpression{
            Operand: BoundConditionalAddressExpression cond
        }: CanReconstructAddressAcrossSuspension(cond.WhenTrueOperand) &&
            CanReconstructAddressAcrossSuspension(cond.WhenFalseOperand)
        default: false
    }

    private func BindUserIndexerDefaultArgument(
        parameter ParameterSymbol,
        parameterType TypeSymbol,
        callerInfo CallerInfoContext = default(CallerInfoContext)
    ) BoundExpression {
        if parameter.IsVariadic {
            let elem = VariadicCarriers.GetElementType(parameterType)
            if elem != TypeSymbol.Error {
                return BoundArrayCreationExpression(
                    nil,
                    parameterType as SliceTypeSymbol ?? SliceTypeSymbol.Get(elem),
                    ImmutableArray[BoundExpression].Empty
                )
            }
        }
        let defaultArgument = OverloadResolver.CreateOptionalUserDefaultArgument(parameter, parameterType, callerInfo)
        if parameter.RefKind == RefKind.In {
            return conversions.CreateImplicitInReference(defaultArgument, parameterType)
        }
        return defaultArgument
    }

    /// Binds `target[a, b, …] = value` (or a compound form) against a
    /// multi-parameter user indexer: the arguments are evaluated once, left to
    /// right, and the value is stored through the selected setter, or through
    /// a writable ref-returning getter when the indexer has no setter.
    /// @param target The indexed receiver.
    /// @param indexSyntaxes The written index arguments.
    /// @param bindValue Binds the stored value given the element type
    /// and a read of the current element (for compound assignment).
    /// @param bindValueForRecovery Binds the stored-value syntax without
    /// requiring an indexer read when accessibility recovery stops the write.
    /// @param location The location for diagnostics.
    /// @param requiresRead Whether the assignment also invokes the getter.
    /// @param returnsPreviousValue Whether the result is the element's previous value (postfix
    /// increment/decrement).
    /// @returns The bound assignment, or `null` when the target
    /// declares no user indexer (the caller keeps its rectangular-array path).
    private func TryBindMultiIndexUserAssignment(
        target BoundExpression,
        indexSyntaxes GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
        bindValue(TypeSymbol, () -> BoundExpression) -> BoundExpression,
        bindValueForRecovery(TypeSymbol) -> void,
        location TextLocation,
        requiresRead bool,
        ref deferredClrOutcome ClrIndexerResolutionOutcome,
        ref deferredBoundArguments ImmutableArray[BoundExpression],
        returnsPreviousValue bool = false,
        deferNoneApplicable bool = false
    ) BoundExpression? {
        deferredClrOutcome = ClrIndexerResolutionOutcome.NoneFound
        deferredBoundArguments = default(ImmutableArray[BoundExpression])
        // ADR-0186 §4/§5: unwrap oblivious platform receiver (`Box!`) before instance-indexer dispatch
        // so instance indexers keep precedence over imported extension indexers (#6335).
        var target = PlatformCoercion.InsertCheck(target, location, "an indexer receiver")
        // #6229: a later indexer of an incomplete type in the target's hierarchy can be better.
        if PrefixBindingContext.Current != nil && indexSyntaxes.Count > 0 && indexSyntaxes[0].Parent is {} indexNode {
            PrefixRetarget.NoteIndexTarget(indexNode, target.Type)
        }
        if (
            target.Type is ImportedTypeSymbol ||
                target.Type.HasNullabilityAnnotation ||
                ConversionMetadataHelpers.IsHandleBackedType(target.Type)
        ) &&
            MemberLookupHandleQueries.TryGetReflectionType(
                target.Type,
                $scope.References,
                out var clrTarget,
                allowSymbolicErasure: true
            ) {
            return TryBindMultiIndexClrAssignment(
                target,
                clrTarget,
                indexSyntaxes,
                bindValue,
                bindValueForRecovery,
                location,
                requiresRead,
                returnsPreviousValue,
                default(ImmutableArray[BoundExpression]),
                &deferredClrOutcome,
                &deferredBoundArguments,
                deferNoneApplicable
            )
        }
        if target.Type is not(StructSymbol or InterfaceSymbol) {
            return nil
        }
        let BindAll = func () ImmutableArray[BoundExpression] {
            let bound = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
            for indexSyntax in indexSyntaxes {
                bound.Add(BindIndexArgumentExpression(indexSyntax))
            }
            return bound.MoveToImmutable()
        }
        if !TryResolveUserIndexer(
            target.Type,
            indexSyntaxes.Count,
            BindAll,
            location,
            out var selected,
            out var substitution,
            out var preBound,
            out var reported,
            out var view
        ) {
            if reported {
                return BoundErrorExpression(nil)
            }
            if target.Type is StructSymbol structTarget &&
                GetInheritedClrBaseType(structTarget, $scope.References) is {} inheritedClrTarget {
                return TryBindMultiIndexClrAssignment(
                    target,
                    inheritedClrTarget,
                    indexSyntaxes,
                    bindValue,
                    bindValueForRecovery,
                    location,
                    requiresRead,
                    returnsPreviousValue,
                    preBound,
                    &deferredClrOutcome,
                    &deferredBoundArguments,
                    deferNoneApplicable
                )
            }
            if !preBound.IsDefault {
                deferredBoundArguments = preBound
            }
            return default(BoundErrorExpression?)
        }
        let originalTarget = target
        var finalView = view
        target = ViewIndexerReceiver(originalTarget, finalView, location)
        var indexer = selected
        if RefCapabilities.IsReadOnlyValueReference(target) {
            Diagnostics.ReportCannotAssign(location, "this[]")
            return BoundErrorExpression(nil)
        }
        var setter FunctionSymbol? = indexer.SetterSymbol
        var refGetter = if setter == nil &&
            target.Type is StructSymbol &&
            indexer.GetterSymbol is {ReturnRefKind: RefKind.Ref} getter {
            getter
        } else {
            default(FunctionSymbol?)
        }
        let storedType TypeSymbol? = refGetter?.Type ?? setter?.Parameters[^1].Type
        if storedType == nil {
            Diagnostics.ReportTypeNotIndexable(location, target.Type)
            return BoundErrorExpression(nil)
        }
        let rawConvertedArguments = ImmutableArray.CreateBuilder[BoundExpression](indexer.Parameters.Length)
        {
            let writeReceiverSpan = DiagnosticPayloads.ResolveReceiverSpan(nil, target.Syntax, nil, location.Text) ??
                (
                    if location.Span.Length > 0 {
                        location.Span
                    } else {
                        default(TextSpan?)
                    }
                )
            using let _ = Diagnostics.PushCallDiagnosticContext(
                DiagnosticBag.CallDiagnosticContext(
                    callText: location.Text,
                    callSpan: TextSpan(0, location.Text?.Length ?? 0),
                    calleeName: "this[]",
                    calleeProperty: indexer,
                    calleePropertyOwner: target.Type,
                    receiverSpan: writeReceiverSpan,
                    receiverType: originalTarget.Type
                )
            )
            let writeCallerInfo = CallerInfo.ForPositionalUserCall(
                location,
                getCurrentFunction(),
                indexer.Parameters,
                (k int32) -> if k < indexSyntaxes.Count {
                    indexSyntaxes[k]
                } else {
                    default(ExpressionSyntax?)
                },
                indexSyntaxes.Count
            )
            for var i = 0; i < indexer.Parameters.Length; i++ {
                let parameter = indexer.Parameters[i]
                let parameterType = SubstituteIndexerType(parameter.Type, substitution)
                let converted = if i >= indexSyntaxes.Count {
                    BindUserIndexerDefaultArgument(parameter, parameterType, writeCallerInfo)
                } else {
                    BindUserIndexerArgument(indexSyntaxes[i], preBound, nil, parameter, parameterType, i)
                }
                rawConvertedArguments.Add(converted)
            }
        }
        var elementType = SubstituteIndexerType(storedType, substitution)
        var verifiedConvertedArguments = rawConvertedArguments.MoveToImmutable()
        if !preBound.IsDefault && verifyCallArgumentsAfterConversions != nil {
            let probeAccessor = setter ?? refGetter!!
            let probeCall = BoundUserInstanceCallExpression(
                nil,
                target,
                probeAccessor,
                verifiedConvertedArguments,
                elementType
            )
            var reselectedIndexer PropertySymbol? = nil
            var reselectedSub Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
            var reselectedPreBound = default(ImmutableArray[BoundExpression])
            var reselectedView TypeSymbol? = nil
            let verifiedProbe = verifyCallArgumentsAfterConversions!!(
                indexSyntaxes,
                probeCall,
                () -> {
                    if TryResolveUserIndexer(
                        originalTarget.Type,
                        indexSyntaxes.Count,
                        BindAll,
                        location,
                        out var reselected,
                        out var resubstitution,
                        out var repreBound,
                        out _,
                        out var review
                    ) &&
                        reselected != nil {
                        let reSetter = reselected.SetterSymbol
                        let reRefGetter = if reSetter == nil &&
                            originalTarget.Type is StructSymbol &&
                            reselected.GetterSymbol is {ReturnRefKind: RefKind.Ref} regetter {
                            regetter
                        } else {
                            default(FunctionSymbol?)
                        }
                        let reStoredType = reRefGetter?.Type ?? reSetter?.Parameters[^1].Type
                        if reStoredType == nil {
                            Diagnostics.ReportTypeNotIndexable(location, originalTarget.Type)
                            return cast[BoundExpression](BoundErrorExpression(nil))
                        }
                        reselectedIndexer = reselected
                        reselectedSub = resubstitution
                        reselectedPreBound = repreBound
                        reselectedView = review
                        let reElementType = SubstituteIndexerType(reStoredType, resubstitution)
                        let rebuiltArgs = ImmutableArray.CreateBuilder[BoundExpression](reselected.Parameters.Length)
                        {
                            let reselectedReceiverSpan = DiagnosticPayloads.ResolveReceiverSpan(
                                nil,
                                originalTarget.Syntax,
                                nil,
                                location.Text
                            ) ??
                                (
                                    if location.Span.Length > 0 {
                                        location.Span
                                    } else {
                                        default(TextSpan?)
                                    }
                                )
                            using let _ = Diagnostics.PushCallDiagnosticContext(
                                DiagnosticBag.CallDiagnosticContext(
                                    callText: location.Text,
                                    callSpan: TextSpan(0, location.Text?.Length ?? 0),
                                    calleeName: "this[]",
                                    calleeProperty: reselected,
                                    calleePropertyOwner: review ?? originalTarget.Type,
                                    receiverSpan: reselectedReceiverSpan,
                                    receiverType: originalTarget.Type
                                )
                            )
                            let reselectedCallerInfo = CallerInfo.ForPositionalUserCall(
                                location,
                                getCurrentFunction(),
                                reselected.Parameters,
                                (k int32) -> if k < indexSyntaxes.Count {
                                    indexSyntaxes[k]
                                } else {
                                    default(ExpressionSyntax?)
                                },
                                indexSyntaxes.Count
                            )
                            for var k = 0; k < reselected.Parameters.Length; k++ {
                                let param = reselected.Parameters[k]
                                let paramType = SubstituteIndexerType(param.Type, resubstitution)
                                rebuiltArgs.Add(
                                    if k >= indexSyntaxes.Count {
                                        BindUserIndexerDefaultArgument(param, paramType, reselectedCallerInfo)
                                    } else {
                                        BindUserIndexerArgument(indexSyntaxes[k], repreBound, nil, param, paramType, k)
                                    }
                                )
                            }
                        }
                        return cast[BoundExpression](
                            BoundUserInstanceCallExpression(
                                nil,
                                ViewIndexerReceiver(originalTarget, review, location),
                                reSetter ?? reRefGetter!!,
                                rebuiltArgs.MoveToImmutable(),
                                reElementType
                            )
                        )
                    }
                    return cast[BoundExpression](BoundErrorExpression(nil))
                }
            )
            if verifiedProbe is BoundErrorExpression {
                return verifiedProbe
            }
            if verifiedProbe is BoundUserInstanceCallExpression verifiedCall {
                verifiedConvertedArguments = verifiedCall.Arguments
                if reselectedIndexer is {} updatedIndexer {
                    indexer = updatedIndexer
                    substitution = reselectedSub
                    preBound = reselectedPreBound
                    finalView = reselectedView
                    setter = updatedIndexer.SetterSymbol
                    refGetter = if setter == nil &&
                        originalTarget.Type is StructSymbol &&
                        updatedIndexer.GetterSymbol is {ReturnRefKind: RefKind.Ref} updatedGetter {
                        updatedGetter
                    } else {
                        default(FunctionSymbol?)
                    }
                    elementType = verifiedCall.Type
                }
            }
            for var i = 0; i < verifiedConvertedArguments.Length &&
                i < indexSyntaxes.Count &&
                i < preBound.Length; i++ {
                if !object.ReferenceEquals(verifiedConvertedArguments[i], preBound[i]) {
                    ApplySubExpressionNarrowingEffects(indexSyntaxes[i], verifiedConvertedArguments[i])
                }
            }
        }
        target = ViewIndexerReceiver(originalTarget, finalView, location)
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        var receiver = target
        if !(target is BoundVariableExpression) {
            let receiverLocal = DeclareRangeTemp("receiver", target.Type, target, statements)
            receiver = BoundVariableExpression(nil, receiverLocal)
        }
        let arguments = ImmutableArray.CreateBuilder[BoundExpression](verifiedConvertedArguments.Length)
        var hasNonReconstructableAddress = false
        for converted in verifiedConvertedArguments {
            if hasNonReconstructableAddress && AsyncBoundTreeQueries.HasAwait(converted) {
                Diagnostics.ReportManagedReference(
                    location,
                    "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
                )
                return BoundErrorExpression(nil)
            }
            hasNonReconstructableAddress |= RequiresSuspensionFreeAddressCapture(converted)
            arguments.Add(CaptureUserIndexerArgument(converted, statements))
        }
        let capturedArguments = arguments.MoveToImmutable()
        if requiresRead && indexer.GetterSymbol == nil {
            bindValueForRecovery(elementType)
            Diagnostics.ReportTypeNotIndexable(location, target.Type)
            return BoundErrorExpression(nil)
        }
        if !CheckUserIndexerAccessibility(
            indexer,
            requireGetter: setter == nil || requiresRead,
            requireSetter: setter != nil,
            location
        ) {
            bindValueForRecovery(elementType)
            return BoundErrorExpression(nil)
        }
        // No setter: storedType came from the writable ref getter. Review
        // finding (#4350): call that getter exactly ONCE and hoist the
        // reference it returns, so a compound assignment reads and writes the
        // same location even when the getter has side effects.
        var referenceTemp LocalVariableSymbol? = nil
        if setter == nil {
            let refGetterCall = Invariant.Required(
                refGetter,
                "a stored type without a setter comes from a ref getter",
                expression: "refGetter"
            )
            let refCall = BoundUserInstanceCallExpression(nil, receiver, refGetterCall, capturedArguments, elementType)
            if indexSyntaxes.Count > 0 {
                ApplySubExpressionNarrowingEffects(indexSyntaxes[0], refCall)
            }
            let reference = BoundAddressOfExpression(nil, refCall, unmanaged: false)
            referenceTemp = DeclareRangeTemp("ref", reference.Type, reference, statements)
        }
        let ReadElement = func () BoundExpression {
            if referenceTemp != nil {
                return BoundDereferenceExpression(nil, BoundVariableExpression(nil, referenceTemp))
            }
            let read = BindUserIndexerRead(
                receiver,
                indexer,
                substitution,
                (i int32, _ TypeSymbol) -> capturedArguments[i],
                location,
                indexSyntaxAt: (k int32) -> if k < indexSyntaxes.Count {
                    indexSyntaxes[k]
                } else {
                    default(ExpressionSyntax?)
                }
            )
            if indexSyntaxes.Count > 0 {
                ApplySubExpressionNarrowingEffects(indexSyntaxes[0], read)
            }
            return read
        }
        let previous BoundVariableExpression? = CaptureMultiIndexPreviousValue(
            returnsPreviousValue,
            elementType,
            ReadElement,
            statements
        )
        let ReadCurrent = func () BoundExpression {
            return previous ?? ReadElement()
        }
        let value = conversions.BindConversion(location, bindValue(elementType, ReadCurrent), elementType)
        if value is BoundErrorExpression {
            // The receiver and the indices keep their answers in the semantic model (#6187).
            KeepCapturedOperands(value, statements)
            return value
        }
        if hasNonReconstructableAddress && AsyncBoundTreeQueries.HasAwait(value) {
            Diagnostics.ReportManagedReference(
                location,
                "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
            )
            return BoundErrorExpression(nil)
        }
        if referenceTemp != nil {
            // The hoisted managed pointer cannot survive a suspension of the
            // enclosing async method, exactly as for a ref-returning call target.
            if AsyncBoundTreeQueries.HasAwait(value) {
                Diagnostics.ReportManagedReference(
                    location,
                    "a ref-returning assignment target cannot survive suspension; evaluate the value before selecting the target"
                )
                return BoundErrorExpression(nil)
            }
            return FinishMultiIndexWrite(
                statements,
                BoundIndirectAssignmentExpression(nil, BoundVariableExpression(nil, referenceTemp), value),
                previous
            )
        }
        let valueLocal = DeclareRangeTemp("value", elementType, value, statements)
        let valueRead = BoundVariableExpression(nil, valueLocal)
        statements.Add(
            BoundExpressionStatement(
                nil,
                BoundUserInstanceCallExpression(
                    nil,
                    receiver,
                    Invariant.Required(
                        setter,
                        "without a hoisted reference the indexer has a setter",
                        expression: "setter"
                    ),
                    capturedArguments.Add(valueRead)
                )
            )
        )
        return BoundBlockExpression(nil, statements.ToImmutable(), previous ?? valueRead)
    }

    private func CheckUserIndexerAccessibility(
        indexer PropertySymbol,
        requireGetter bool,
        requireSetter bool,
        location TextLocation
    ) bool {
        let Check = func (accessor FunctionSymbol, accessibility Accessibility) bool {
            if AccessibilityChecker.IsAccessible(accessibility, accessor.ReceiverType, function) {
                return true
            }
            Diagnostics.ReportMemberInaccessible(
                location,
                indexer.Name,
                Invariant
                    .Required(
                        accessor.ReceiverType,
                        "a source indexer accessor has a receiver type",
                        expression: "accessor.ReceiverType"
                    )
                    .Name,
                accessibility
            )
            return false
        }
        if requireSetter &&
            !Check(
                Invariant.Required(
                    indexer.SetterSymbol,
                    "a required source indexer setter exists",
                    expression: "indexer.SetterSymbol"
                ),
                indexer.SetterAccessibility
            ) {
            return false
        }
        return !requireGetter ||
            Check(
                Invariant.Required(
                    indexer.GetterSymbol,
                    "a required source indexer getter exists",
                    expression: "indexer.GetterSymbol"
                ),
                indexer.GetterAccessibility
            )
    }

    // Issue #4350 (review): a postfix `t[a, b]++` reads the element once into
    // a temporary that both feeds the incremented value and is the result.
    private func CaptureMultiIndexPreviousValue(
        returnsPreviousValue bool,
        elementType TypeSymbol,
        readElement() -> BoundExpression,
        statements ImmutableArray[BoundStatement].Builder
    ) BoundVariableExpression? -> if returnsPreviousValue {
        BoundVariableExpression(nil, DeclareRangeTemp("previous", elementType, readElement(), statements))
    } else {
        default(BoundVariableExpression?)
    }

    /// Issue #4350: a write through a multi-parameter IMPORTED indexer
    /// (`slice[i, fromEnd] = v` over the runtime's
    /// `Slice<T>.this[int, bool]`). The receiver and every argument
    /// are evaluated once; a setter-less `ref`-returning indexer is written
    /// through the reference its getter returns, which a compound assignment
    /// also reads, so the getter runs exactly once.
    /// @param target The indexed receiver.
    /// @param clrTarget The receiver's CLR type.
    /// @param indexSyntaxes The written index arguments.
    /// @param bindValue Binds the stored value given the element type and a read of the current element.
    /// @param location The location for diagnostics.
    /// @param returnsPreviousValue Whether the result is the element's previous value (postfix
    /// increment/decrement).
    /// @returns The bound assignment, or `null` when no imported indexer applies.
    private func TryBindMultiIndexClrAssignment(
        target BoundExpression,
        clrTarget Type,
        indexSyntaxes GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
        bindValue(TypeSymbol, () -> BoundExpression) -> BoundExpression,
        bindValueForRecovery(TypeSymbol) -> void,
        location TextLocation,
        requiresRead bool,
        returnsPreviousValue bool,
        preBoundArguments ImmutableArray[BoundExpression],
        ref deferredOutcome ClrIndexerResolutionOutcome,
        ref deferredBoundArguments ImmutableArray[BoundExpression],
        deferNoneApplicable bool = false
    ) BoundExpression? {
        deferredOutcome = ClrIndexerResolutionOutcome.NoneFound
        let boundArgs = if !preBoundArguments.IsDefault {
            preBoundArguments
        } else {
            let bound = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
            for indexSyntax in indexSyntaxes {
                bound.Add(BindIndexArgumentExpression(indexSyntax))
            }
            bound.MoveToImmutable()
        }
        let allowProtectedIndexer = IsFamilyAccessibleClrMember(clrTarget, target)
        let outcome = memberLookup.TryResolveClrIndexer(
            target.Type,
            clrTarget,
            boundArgs,
            out var indexer,
            out var resolvedArguments,
            fromDerivedType: allowProtectedIndexer
        )
        if outcome != ClrIndexerResolutionOutcome.Resolved || indexer == nil {
            if !allowProtectedIndexer &&
                outcome != ClrIndexerResolutionOutcome.MissingAssemblyReference &&
                memberLookup.TryResolveClrIndexer(
                    target.Type,
                    clrTarget,
                    boundArgs,
                    out var protWriteIndexer,
                    out _,
                    fromDerivedType: true
                ) == ClrIndexerResolutionOutcome.Resolved &&
                protWriteIndexer != nil &&
                CanReportProtectedClrInstanceAccess(protWriteIndexer.DeclaringType, target) &&
                (
                    (
                        GetVisibleSetter(protWriteIndexer, fromDerivedType: true) != nil &&
                            GetVisibleSetter(protWriteIndexer) == nil
                    ) ||
                        (
                            GetVisibleGetter(protWriteIndexer, fromDerivedType: true) is {
                                ReturnType: {IsByRef: true}
                            } &&
                                GetVisibleGetter(protWriteIndexer) == nil &&
                                RefCapabilities.GetReturnRefKind(protWriteIndexer) == RefKind.Ref
                        )
                ) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    location,
                    protWriteIndexer.Name,
                    ClrTypeDisplayName(protWriteIndexer.DeclaringType ?? clrTarget)
                )
                let protElementType = if target.Type is ImportedTypeSymbol protImportedTarget {
                    MapErasedIndexerElementType(protImportedTarget, protWriteIndexer)
                } else {
                    MemberLookup.GetClrPropertyTypeSymbol(target.Type, protWriteIndexer)
                }
                bindValueForRecovery(protElementType)
                return BoundErrorExpression(nil)
            }
            if outcome != ClrIndexerResolutionOutcome.Ambiguous &&
                outcome != ClrIndexerResolutionOutcome.MissingAssemblyReference &&
                TryReportMissingApplicableInstanceIndexer(location, target, clrTarget, boundArgs.Length) {
                bindValueForRecovery(TypeSymbol.Error)
                return BoundErrorExpression(nil)
            }
            if deferNoneApplicable && outcome == ClrIndexerResolutionOutcome.NoneApplicable {
                deferredOutcome = outcome
                deferredBoundArguments = boundArgs
                return default(BoundErrorExpression?)
            }
            if !ReportClrIndexerResolutionFailure(outcome, location) {
                deferredBoundArguments = boundArgs
                return default(BoundErrorExpression?)
            }
            return BoundErrorExpression(nil)
        }
        if TryReportMissingApplicableInstanceIndexer(
            location,
            target,
            clrTarget,
            boundArgs.Length,
            maxLevel: indexer.DeclaringType
        ) {
            bindValueForRecovery(TypeSymbol.Error)
            return BoundErrorExpression(nil)
        }
        var elementType = if target.Type is ImportedTypeSymbol importedTarget {
            MapErasedIndexerElementType(importedTarget, indexer)
        } else {
            MemberLookup.GetClrPropertyTypeSymbol(target.Type, indexer)
        }
        // Review finding (#4350): only a writable `ref` return is written
        // through; a `ref readonly` indexer (`ReadOnlySlice<T>.this[int, bool]`)
        // is read-only exactly as on the single-index path.
        var visibleGetter MethodInfo? = GetVisibleGetter(indexer, fromDerivedType: allowProtectedIndexer)
        var isRefIndexer = visibleGetter != nil && elementType is ByRefTypeSymbol && RefCapabilities.GetReturnRefKind(
            indexer
        ) == RefKind.Ref
        var visibleSetter MethodInfo? = GetVisibleSetter(indexer, fromDerivedType: allowProtectedIndexer)
        if (!isRefIndexer && visibleSetter == nil) || (requiresRead && visibleGetter == nil) {
            if !allowProtectedIndexer &&
                CanReportProtectedClrInstanceAccess(indexer.DeclaringType, target) &&
                (
                    (
                        !isRefIndexer &&
                            visibleSetter == nil &&
                            (
                                GetVisibleSetter(indexer, fromDerivedType: true) != nil ||
                                    (
                                        GetVisibleGetter(indexer, fromDerivedType: true) != nil &&
                                            elementType is ByRefTypeSymbol &&
                                            RefCapabilities.GetReturnRefKind(indexer) == RefKind.Ref
                                    )
                            )
                    ) ||
                        (
                            requiresRead &&
                                visibleGetter == nil &&
                                GetVisibleGetter(indexer, fromDerivedType: true) != nil
                        )
                ) {
                Diagnostics.ReportProtectedMemberInaccessible(
                    location,
                    indexer.Name,
                    ClrTypeDisplayName(indexer.DeclaringType ?? clrTarget)
                )
                bindValueForRecovery(elementType)
                return BoundErrorExpression(nil)
            }
            Diagnostics.ReportCannotAssign(location, "this[]")
            bindValueForRecovery(elementType)
            return BoundErrorExpression(nil)
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        var receiver = target
        if !(target is BoundVariableExpression) {
            let receiverLocal = DeclareRangeTemp("receiver", target.Type, target, statements)
            receiver = BoundVariableExpression(nil, receiverLocal)
        }
        var finalClrIndexer PropertyInfo = indexer
        var converted = BindClrIndexerArguments(
            target.Type,
            finalClrIndexer,
            resolvedArguments,
            location,
            indexSyntaxes
        )
        if verifyCallArgumentsAfterConversions != nil {
            var reselectedClrIndexer PropertyInfo? = nil
            var reselectedClrArgs = default(ImmutableArray[BoundExpression])
            let verifiedClrProbe = verifyCallArgumentsAfterConversions(
                indexSyntaxes,
                BoundClrIndexExpression(nil, receiver, finalClrIndexer, converted, elementType),
                () -> {
                    let reboundArgs = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
                    for indexSyntax in indexSyntaxes {
                        reboundArgs.Add(BindIndexArgumentExpression(indexSyntax))
                    }
                    if memberLookup.TryResolveClrIndexer(
                        target.Type,
                        clrTarget,
                        reboundArgs.MoveToImmutable(),
                        out var reindexer,
                        out var reresolvedArguments,
                        fromDerivedType: allowProtectedIndexer
                    ) == ClrIndexerResolutionOutcome.Resolved &&
                        reindexer != nil {
                        reselectedClrIndexer = reindexer
                        reselectedClrArgs = reresolvedArguments
                        let reElementType = if target.Type is ImportedTypeSymbol reImportedTarget {
                            MapErasedIndexerElementType(reImportedTarget, reindexer)
                        } else {
                            MemberLookup.GetClrPropertyTypeSymbol(target.Type, reindexer)
                        }
                        return cast[BoundExpression](
                            BoundClrIndexExpression(
                                nil,
                                receiver,
                                reindexer,
                                BindClrIndexerArguments(
                                    target.Type,
                                    reindexer,
                                    reresolvedArguments,
                                    location,
                                    indexSyntaxes
                                ),
                                reElementType
                            )
                        )
                    }
                    return cast[BoundExpression](BoundErrorExpression(nil))
                }
            )
            if verifiedClrProbe is BoundErrorExpression {
                return verifiedClrProbe
            }
            if verifiedClrProbe is BoundClrIndexExpression verifiedClrIndex {
                converted = verifiedClrIndex.Arguments
                if reselectedClrIndexer is {} updatedClrIndexer {
                    finalClrIndexer = updatedClrIndexer
                    resolvedArguments = reselectedClrArgs
                    elementType = verifiedClrIndex.Type
                    visibleGetter = GetVisibleGetter(updatedClrIndexer, fromDerivedType: allowProtectedIndexer)
                    isRefIndexer = visibleGetter != nil &&
                        elementType is ByRefTypeSymbol &&
                        RefCapabilities.GetReturnRefKind(updatedClrIndexer) == RefKind.Ref
                    visibleSetter = GetVisibleSetter(updatedClrIndexer, fromDerivedType: allowProtectedIndexer)
                    if (!isRefIndexer && visibleSetter == nil) || (requiresRead && visibleGetter == nil) {
                        Diagnostics.ReportCannotAssign(location, "this[]")
                        return BoundErrorExpression(nil)
                    }
                }
            }
        }
        for var i = 0; i < converted.Length && i < indexSyntaxes.Count && i < resolvedArguments.Length; i++ {
            if !object.ReferenceEquals(converted[i], resolvedArguments[i]) {
                ApplySubExpressionNarrowingEffects(indexSyntaxes[i], converted[i])
            }
        }
        let arguments = ImmutableArray.CreateBuilder[BoundExpression](converted.Length)
        var hasNonReconstructableAddress = false
        for argument in converted {
            if hasNonReconstructableAddress && AsyncBoundTreeQueries.HasAwait(argument) {
                Diagnostics.ReportManagedReference(
                    location,
                    "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
                )
                return BoundErrorExpression(nil)
            }
            hasNonReconstructableAddress |= RequiresSuspensionFreeAddressCapture(argument)
            arguments.Add(CaptureUserIndexerArgument(argument, statements))
        }
        let capturedArguments = arguments.MoveToImmutable()
        if isRefIndexer && elementType is ByRefTypeSymbol byRef {
            let reference = BoundClrIndexExpression(nil, receiver, finalClrIndexer, capturedArguments, elementType)
            if indexSyntaxes.Count > 0 {
                ApplySubExpressionNarrowingEffects(indexSyntaxes[0], reference)
            }
            let referenceTemp = DeclareRangeTemp("ref", reference.Type, reference, statements)
            let ReadThroughReference = func () BoundExpression {
                return BoundDereferenceExpression(nil, BoundVariableExpression(nil, referenceTemp))
            }
            let previousThroughReference BoundVariableExpression? = CaptureMultiIndexPreviousValue(
                returnsPreviousValue,
                byRef.PointeeType,
                ReadThroughReference,
                statements
            )
            let ReadCurrentThroughReference = func () BoundExpression {
                return previousThroughReference ?? ReadThroughReference()
            }
            let refValue = conversions.BindConversion(
                location,
                bindValue(byRef.PointeeType, ReadCurrentThroughReference),
                byRef.PointeeType
            )
            if refValue is BoundErrorExpression {
                // The receiver and the indices keep their answers in the semantic model (#6187).
                KeepCapturedOperands(refValue, statements)
                return refValue
            }
            if AsyncBoundTreeQueries.HasAwait(refValue) {
                Diagnostics.ReportManagedReference(
                    location,
                    "a ref-returning assignment target cannot survive suspension; evaluate the value before selecting the target"
                )
                return BoundErrorExpression(nil)
            }
            return FinishMultiIndexWrite(
                statements,
                BoundIndirectAssignmentExpression(nil, BoundVariableExpression(nil, referenceTemp), refValue),
                previousThroughReference
            )
        }
        let ReadElement = func () BoundExpression {
            let read = BoundClrIndexExpression(nil, receiver, finalClrIndexer, capturedArguments, elementType)
            if indexSyntaxes.Count > 0 {
                ApplySubExpressionNarrowingEffects(indexSyntaxes[0], read)
            }
            return read
        }
        let previous BoundVariableExpression? = CaptureMultiIndexPreviousValue(
            returnsPreviousValue,
            elementType,
            ReadElement,
            statements
        )
        let ReadCurrent = func () BoundExpression {
            return previous ?? ReadElement()
        }
        let value = conversions.BindConversion(location, bindValue(elementType, ReadCurrent), elementType)
        if value is BoundErrorExpression {
            // The receiver and the indices keep their answers in the semantic model (#6187).
            KeepCapturedOperands(value, statements)
            return value
        }
        if hasNonReconstructableAddress && AsyncBoundTreeQueries.HasAwait(value) {
            Diagnostics.ReportManagedReference(
                location,
                "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
            )
            return BoundErrorExpression(nil)
        }
        let valueLocal = DeclareRangeTemp("value", elementType, value, statements)
        let valueRead = BoundVariableExpression(nil, valueLocal)
        statements.Add(
            BoundExpressionStatement(
                nil,
                BoundClrIndexAssignmentExpression.WithExpressionTarget(
                    nil,
                    receiver,
                    finalClrIndexer,
                    capturedArguments,
                    valueRead,
                    elementType
                )
            )
        )
        return BoundBlockExpression(nil, statements.ToImmutable(), previous ?? valueRead)
    }

    // Issue #4350 (review): an indexer inherited from a constructed base is
    // called on the receiver viewed as that base (an implicit reference
    // upcast), so its accessor is emitted against the base's TypeSpec.
    private func ViewIndexerReceiver(
        target BoundExpression,
        view TypeSymbol?,
        location TextLocation
    ) BoundExpression -> if view == nil ||
        object.ReferenceEquals(view, target.Type) {
        target
    } else {
        conversions.BindConversion(location, target, view)
    }

    // Issue #4350 (review): the declared defaults of an indexer's trailing
    // optional parameters beyond the `writtenCount` written arguments.
    private func TrailingIndexerDefaults(
        indexer PropertySymbol,
        writtenCount int32,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
        location TextLocation = default(TextLocation),
        indexSyntaxAt((int32) -> ExpressionSyntax?)? = nil
    ) ImmutableArray[BoundExpression] {
        let callerInfo = CallerInfo.ForPositionalUserCall(
            location,
            getCurrentFunction(),
            indexer.Parameters,
            indexSyntaxAt,
            writtenCount
        )
        let defaults = ImmutableArray.CreateBuilder[BoundExpression]()
        for var i = writtenCount; i < indexer.Parameters.Length; i++ {
            defaults.Add(
                BindUserIndexerDefaultArgument(
                    indexer.Parameters[i],
                    SubstituteIndexerType(indexer.Parameters[i].Type, substitution),
                    callerInfo
                )
            )
        }
        return defaults.ToImmutable()
    }

    private func SubstituteIndexerType(
        type TypeSymbol,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]?
    ) TypeSymbol -> if substitution != nil {
        Binder.SubstituteType(type, substitution, $scope.References!!.MapClrTypeToReferences)
    } else {
        type
    }

    /// A visible user indexer and the substitution from its declaring level's
    /// type parameters to the receiver's type arguments.
    /// @param Indexer The OPEN indexer definition.
    /// @param Substitution The declaring level's substitution, if any.
    /// @param View The constructed base type the receiver is viewed as, when the indexer is inherited from
    /// one.
    private data struct VisibleUserIndexer(
        Indexer PropertySymbol,
        Substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
        View TypeSymbol?
    ) : IEquatable[VisibleUserIndexer] { }

    shared {
        private func MergeSubstitutions(
            first Dictionary[TypeParameterSymbol, TypeSymbol]?,
            second Dictionary[TypeParameterSymbol, TypeSymbol]?
        ) Dictionary[TypeParameterSymbol, TypeSymbol]? {
            if first == nil {
                return second
            }
            if second == nil {
                return first
            }
            let merged = Dictionary[TypeParameterSymbol, TypeSymbol](first)
            for entry in second {
                merged[entry.Key] = entry.Value
            }
            return merged
        }

        // A write through a hoisted reference yields the stored value, or the
        // captured previous value for a postfix increment/decrement.
        private func FinishMultiIndexWrite(
            statements ImmutableArray[BoundStatement].Builder,
            write BoundExpression,
            previous BoundVariableExpression?
        ) BoundExpression {
            if previous == nil {
                return BoundBlockExpression(nil, statements.ToImmutable(), write)
            }
            statements.Add(BoundExpressionStatement(nil, write))
            return BoundBlockExpression(nil, statements.ToImmutable(), previous)
        }

        // Issue #4350 (review): an indexer accepts `argumentCount` written
        // arguments when its extra trailing parameters all declare defaults,
        // exactly as a C# optional indexer parameter does.
        private func AcceptsIndexArgumentCount(candidate PropertySymbol, argumentCount int32) bool {
            if candidate.Parameters.Length < argumentCount {
                return false
            }
            for var i = argumentCount; i < candidate.Parameters.Length; i++ {
                if !candidate.Parameters[i].HasExplicitDefaultValue &&
                    !(i == candidate.Parameters.Length - 1 && candidate.Parameters[i].IsVariadic) {
                    return false
                }
            }
            return true
        }
    }
}
