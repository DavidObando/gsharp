// <copyright file="CSharpToGSharpTranslator.PatternVariables.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System
import System.Collections.Generic
import System.Linq

partial class CSharpToGSharpTranslator {
    /// ADR-0166 / issue #3409: native G# pattern variables. When every
    /// designation in a C# `is` pattern is expressible as a G# designation
    /// (`x is T t`, `x is { P: T t } u`, `x is [.. rest]`) and G#
    /// scopes each pattern variable to every region C# reads it in, the
    /// translator emits the pattern verbatim — no `if let`, no negated-guard
    /// hoist, no `__spillN` temporary, no `(x as T)!!` substitution.
    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        /// The ADR-0166 native path for a binding or `var` `is` pattern. Returns
        /// `null` when the enclosing condition does not qualify,
        /// in which case the caller continues with the legacy lowering.
        private func TryTranslateNativePatternVariables(isPattern IsPatternExpressionSyntax) GExpression? {
            if !PatternUsesNativeVariableSyntax(isPattern.Pattern) ||
                !this.ConditionUsesNativePatternVariables(GetConditionRoot(isPattern)) {
                return nil
            }
            let receiver GExpression? = this.TranslateExpression(isPattern.Expression)
            let binders = List[ILocalSymbol]()
            var pattern = isPattern.Pattern
            let lowerNegation = HasUnsupportedBindingUnderTopLevelNot(pattern)
            if lowerNegation {
                pattern = StripTopLevelNegation(pattern, out _)
            }
            let native = this.BuildNativePattern(pattern, binders)
            let effectiveReceiverType ITypeSymbol? = this
                .effectiveTypes
                .GetExpressionType(isPattern.Expression)
                .StructuralProjectedRoslynType ??
                this.GetProjectedReceiverType(isPattern.Expression) ??
                this.context.GetRawCSharpExpressionType(isPattern.Expression, RawRoslynTypeReason.SyntaxDispatch)
            this.RegisterProjectedNativePatternBindings(
                pattern,
                effectiveReceiverType,
                this.GetMappedArrayElementType(isPattern.Expression)
            )
            for binder in binders {
                this.state.PatternBindings[binder] = IdentifierExpression(this.EmittedName(binder, binder.Name))
                this.state.NativePatternVariables.Add(binder)
            }
            let test GExpression = PatternTestExpression(receiver, native)
            return if lowerNegation {
                cast[GExpression](UnaryExpression("!", ParenthesizedExpression(test)))
            } else {
                test
            }
        }

        private func RegisterProjectedNativePatternBindings(
            pattern PatternSyntax?,
            receiverType ITypeSymbol?,
            mappedListElementType ITypeSymbol? = nil
        ) {
            switch pattern {
                case VarPatternSyntax{Designation: SingleVariableDesignationSyntax variable} {
                    this.RegisterProjectedPatternBinding(this.context.GetDeclaredSymbol(variable), receiverType)
                }
                case list is ListPatternSyntax {
                    let elementType ITypeSymbol? = mappedListElementType ??
                        (
                            if receiverType is IArrayTypeSymbol array {
                                array.ElementType
                            } else {
                                this.GetListPatternElementType(list, receiverType)
                            }
                        )
                    for element in list.Patterns {
                        if element is SlicePatternSyntax slice {
                            if slice.Pattern != nil && PatternIntroducesBinding(slice.Pattern) {
                                this.RegisterProjectedNativePatternBindings(
                                    slice.Pattern,
                                    this.GetProjectedSlicePatternType(slice, receiverType, mappedListElementType)
                                )
                            }
                        } else {
                            this.RegisterProjectedNativePatternBindings(element, elementType)
                        }
                    }
                }
                case recursive is RecursivePatternSyntax {
                    var effectiveReceiverType ITypeSymbol? = receiverType
                    if recursive.Type != nil &&
                        receiverType is INamedTypeSymbol projectedReceiver &&
                        this.context.GetRawCSharpExpressionType(
                            recursive.Type,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is INamedTypeSymbol narrowedType {
                        effectiveReceiverType = this
                            .GetReceiverTypeHierarchy(projectedReceiver)
                            .FirstOrDefault(
                                (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                    candidate,
                                    narrowedType
                                )
                            ) ??
                            narrowedType
                    }
                    if recursive.Designation is SingleVariableDesignationSyntax designation {
                        this.RegisterProjectedPatternBinding(
                            this.context.GetDeclaredSymbol(designation),
                            effectiveReceiverType
                        )
                    }
                    if recursive.PropertyPatternClause != nil {
                        for subpattern in recursive.PropertyPatternClause!!.Subpatterns {
                            let memberType ITypeSymbol? = if subpattern.NameColon != nil {
                                this.GetProjectedPatternMemberType(effectiveReceiverType, subpattern.NameColon!!.Name)
                            } else {
                                this.GetProjectedPatternMemberPathType(
                                    effectiveReceiverType,
                                    subpattern.ExpressionColon?.Expression
                                )
                            }
                            this.RegisterProjectedNativePatternBindings(subpattern.Pattern, memberType)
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
                            this.RegisterProjectedNativePatternBindings(
                                subs[i].Pattern,
                                this.GetProjectedPositionalSubpatternType(
                                    recursive,
                                    i,
                                    positional,
                                    positionalFailure,
                                    effectiveReceiverType
                                )
                            )
                        }
                    }
                }
                case parenthesized is ParenthesizedPatternSyntax {
                    this.RegisterProjectedNativePatternBindings(parenthesized.Pattern, receiverType)
                }
                case unary is UnaryPatternSyntax {
                    this.RegisterProjectedNativePatternBindings(unary.Pattern, receiverType, mappedListElementType)
                }
                case binary is BinaryPatternSyntax {
                    this.RegisterProjectedNativePatternBindings(binary.Left, receiverType)
                    this.RegisterProjectedNativePatternBindings(binary.Right, receiverType)
                }
            }
        }

        private func FindProjectedPatternBindingType(
            pattern PatternSyntax?,
            targetDesignation SingleVariableDesignationSyntax,
            receiverType ITypeSymbol?,
            mappedListElementType ITypeSymbol? = nil
        ) ITypeSymbol? {
            if pattern == nil || !pattern.Span.Contains(targetDesignation.Span) {
                return nil
            }
            switch pattern {
                case VarPatternSyntax{Designation: SingleVariableDesignationSyntax variable} {
                    return if variable == targetDesignation {
                        receiverType
                    } else {
                        default(ITypeSymbol?)
                    }
                }
                case declaration is DeclarationPatternSyntax {
                    return if declaration.Designation == targetDesignation {
                        if this.context.GetRawCSharpExpressionType(
                            declaration.Type,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is {} __nonNullType {
                            NullabilityImportAdapter.WithDeclaredNonNull(__nonNullType)
                        } else {
                            default(ITypeSymbol?)
                        }
                    } else {
                        default(ITypeSymbol?)
                    }
                }
                case list is ListPatternSyntax {
                    let elementType ITypeSymbol? = mappedListElementType ??
                        (
                            if receiverType is IArrayTypeSymbol array {
                                array.ElementType
                            } else {
                                this.GetListPatternElementType(list, receiverType)
                            }
                        )
                    for element in list.Patterns {
                        if !element.Span.Contains(targetDesignation.Span) {
                            continue
                        }
                        if element is SlicePatternSyntax slice {
                            return if slice.Pattern == nil {
                                default(ITypeSymbol?)
                            } else {
                                this.FindProjectedPatternBindingType(
                                    slice.Pattern,
                                    targetDesignation,
                                    this.GetProjectedSlicePatternType(slice, receiverType, mappedListElementType)
                                )
                            }
                        }
                        return this.FindProjectedPatternBindingType(element, targetDesignation, elementType)
                    }
                }
                case recursive is RecursivePatternSyntax {
                    var effectiveReceiverType ITypeSymbol? = receiverType
                    if recursive.Type != nil &&
                        receiverType is INamedTypeSymbol projectedReceiver &&
                        this.context.GetRawCSharpExpressionType(
                            recursive.Type,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is INamedTypeSymbol narrowedType {
                        effectiveReceiverType = this
                            .GetReceiverTypeHierarchy(projectedReceiver)
                            .FirstOrDefault(
                                (candidate INamedTypeSymbol) -> SymbolEqualityComparer.Default.Equals(
                                    candidate,
                                    narrowedType
                                )
                            ) ??
                            narrowedType
                    }
                    if recursive.Designation == targetDesignation {
                        return effectiveReceiverType
                    }
                    if recursive.PropertyPatternClause != nil {
                        for subpattern in recursive.PropertyPatternClause!!.Subpatterns {
                            if !subpattern.Span.Contains(targetDesignation.Span) {
                                continue
                            }
                            let memberType ITypeSymbol? = if subpattern.NameColon != nil {
                                this.GetProjectedPatternMemberType(effectiveReceiverType, subpattern.NameColon!!.Name)
                            } else {
                                this.GetProjectedPatternMemberPathType(
                                    effectiveReceiverType,
                                    subpattern.ExpressionColon?.Expression
                                )
                            }
                            return this.FindProjectedPatternBindingType(
                                subpattern.Pattern,
                                targetDesignation,
                                memberType
                            )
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
                            if !subs[i].Span.Contains(targetDesignation.Span) {
                                continue
                            }
                            return this.FindProjectedPatternBindingType(
                                subs[i].Pattern,
                                targetDesignation,
                                this.GetProjectedPositionalSubpatternType(
                                    recursive,
                                    i,
                                    positional,
                                    positionalFailure,
                                    effectiveReceiverType
                                )
                            )
                        }
                    }
                }
                case parenthesized is ParenthesizedPatternSyntax {
                    return this.FindProjectedPatternBindingType(
                        parenthesized.Pattern,
                        targetDesignation,
                        receiverType,
                        mappedListElementType
                    )
                }
                case unary is UnaryPatternSyntax {
                    return this.FindProjectedPatternBindingType(
                        unary.Pattern,
                        targetDesignation,
                        receiverType,
                        mappedListElementType
                    )
                }
                case binary is BinaryPatternSyntax {
                    return this.FindProjectedPatternBindingType(
                        binary.Left,
                        targetDesignation,
                        receiverType,
                        mappedListElementType
                    ) ??
                        this.FindProjectedPatternBindingType(
                            binary.Right,
                            targetDesignation,
                            receiverType,
                            mappedListElementType
                        )
                }
            }
            return nil
        }

        private func FindProjectedDeconstructionBindingType(
            target SyntaxNode?,
            targetDesignation SingleVariableDesignationSyntax,
            rightExpression ExpressionSyntax?,
            projectedRightType ITypeSymbol?
        ) ITypeSymbol? {
            if target == nil || !target.Span.Contains(targetDesignation.Span) {
                return nil
            }
            let unwrappedRight = if rightExpression == nil {
                default(ExpressionSyntax?)
            } else {
                Unparenthesize(rightExpression)
            }
            switch target {
                case single is SingleVariableDesignationSyntax {
                    if single != targetDesignation {
                        return nil
                    }
                    return projectedRightType ??
                        (
                            if unwrappedRight == nil {
                                default(ITypeSymbol?)
                            } else {
                                this.effectiveTypes.GetExpressionType(unwrappedRight).StructuralProjectedRoslynType
                            }
                        )
                }
                case declaration is DeclarationExpressionSyntax {
                    return this.FindProjectedDeconstructionBindingType(
                        declaration.Designation,
                        targetDesignation,
                        unwrappedRight,
                        projectedRightType
                    )
                }
                case parenthesized is ParenthesizedVariableDesignationSyntax {
                    let projectedTuple = projectedRightType as INamedTypeSymbol
                    let rightTuple = unwrappedRight as TupleExpressionSyntax
                    for var i = 0; i < parenthesized.Variables.Count; i++ {
                        if !parenthesized.Variables[i].Span.Contains(targetDesignation.Span) {
                            continue
                        }
                        let elementType ITypeSymbol? = if projectedTuple != nil &&
                            projectedTuple.IsTupleType &&
                            i < projectedTuple.TupleElements.Length {
                            GetEffectiveTupleElementType(projectedTuple, i)
                        } else {
                            default(ITypeSymbol?)
                        }
                        let elementExpr ExpressionSyntax? = if rightTuple != nil && i < rightTuple.Arguments.Count {
                            rightTuple.Arguments[i].Expression
                        } else {
                            default(ExpressionSyntax?)
                        }
                        return this.FindProjectedDeconstructionBindingType(
                            parenthesized.Variables[i],
                            targetDesignation,
                            elementExpr,
                            elementType
                        )
                    }
                }
                case tuple is TupleExpressionSyntax {
                    let projectedTuple = projectedRightType as INamedTypeSymbol
                    let rightTuple = unwrappedRight as TupleExpressionSyntax
                    for var i = 0; i < tuple.Arguments.Count; i++ {
                        if !tuple.Arguments[i].Span.Contains(targetDesignation.Span) {
                            continue
                        }
                        let elementType ITypeSymbol? = if projectedTuple != nil &&
                            projectedTuple.IsTupleType &&
                            i < projectedTuple.TupleElements.Length {
                            GetEffectiveTupleElementType(projectedTuple, i)
                        } else {
                            default(ITypeSymbol?)
                        }
                        let elementExpr ExpressionSyntax? = if rightTuple != nil && i < rightTuple.Arguments.Count {
                            rightTuple.Arguments[i].Expression
                        } else {
                            default(ExpressionSyntax?)
                        }
                        return this.FindProjectedDeconstructionBindingType(
                            tuple.Arguments[i].Expression,
                            targetDesignation,
                            elementExpr,
                            elementType
                        )
                    }
                }
            }
            return nil
        }

        private func RegisterProjectedDeconstructionBindings(left ExpressionSyntax?, right ExpressionSyntax?) {
            if left == nil || right == nil {
                return
            }
            let projectedRightType ITypeSymbol? = this
                .effectiveTypes
                .GetExpressionType(right)
                .StructuralProjectedRoslynType
            for single in left.DescendantNodesAndSelf().OfType[SingleVariableDesignationSyntax]() {
                if this.context.GetDeclaredSymbol(single) is not ILocalSymbol local || !IsImplicitlyTypedLocal(local) {
                    continue
                }
                if this.FindProjectedDeconstructionBindingType(
                    left,
                    single,
                    right,
                    projectedRightType
                ) is {} projectedElementType &&
                    CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                        projectedElementType,
                        this.context.Compilation
                    ) {
                    this.effectiveTypes.SetProjectedLocalType(local, projectedElementType)
                }
            }
        }

        private func TryGetProjectedSingleDesignationType(
            local ILocalSymbol,
            designation SingleVariableDesignationSyntax
        ) ITypeSymbol? {
            if designation.Ancestors().OfType[PatternSyntax]().LastOrDefault() is {} rootPattern {
                let patternInput ExpressionSyntax? = switch rootPattern.Parent {
                    case isPattern is IsPatternExpressionSyntax: isPattern.Expression
                    case CasePatternSwitchLabelSyntax{
                        Parent: SwitchSectionSyntax{Parent: SwitchStatementSyntax switchStatement}
                    }: switchStatement.Expression
                    case SwitchExpressionArmSyntax{
                        Parent: SwitchExpressionSyntax switchExpression
                    }: switchExpression.GoverningExpression
                    default: default(ExpressionSyntax?)
                }
                if patternInput != nil {
                    let receiverType ITypeSymbol? = this
                        .effectiveTypes
                        .GetExpressionType(patternInput)
                        .StructuralProjectedRoslynType ??
                        this.GetProjectedReceiverType(patternInput) ??
                        this.context.GetRawCSharpExpressionType(patternInput, RawRoslynTypeReason.SyntaxDispatch)
                    return this.FindProjectedPatternBindingType(
                        rootPattern,
                        designation,
                        receiverType,
                        this.GetMappedArrayElementType(patternInput)
                    )
                }
            }
            if designation.Parent is DeclarationExpressionSyntax{
                Type: {IsVar: true},
                Parent: ArgumentSyntax outArgument
            } &&
                this.GetArgumentParameter(outArgument) is {} projectedOutParameter {
                return TranslationContext.GetRawCSharpParameterType(
                    projectedOutParameter,
                    RawRoslynTypeReason.SyntaxDispatch
                )
            }
            if !IsImplicitlyTypedLocal(local) {
                return nil
            }
            if designation
                .Ancestors()
                .OfType[AssignmentExpressionSyntax]()
                .FirstOrDefault() is {Left: {} left, Right: {} right} &&
                left.Span.Contains(designation.Span) {
                return this.FindProjectedDeconstructionBindingType(
                    left,
                    designation,
                    right,
                    this.effectiveTypes.GetExpressionType(right).StructuralProjectedRoslynType
                )
            }
            if designation
                .Ancestors()
                .OfType[ForEachVariableStatementSyntax]()
                .FirstOrDefault() is {} variableForEach &&
                variableForEach.Variable.Span.Contains(designation.Span) {
                let forEachInfo = this.context.SemanticModel.GetForEachStatementInfo(variableForEach)
                return this.FindProjectedDeconstructionBindingType(
                    variableForEach.Variable,
                    designation,
                    nil,
                    this.GetProjectedForEachElementType(variableForEach, forEachInfo)
                )
            }
            return nil
        }

        private func RegisterProjectedSwitchPatternBindings(pattern PatternSyntax, receiver ExpressionSyntax) {
            let receiverType ITypeSymbol? = this
                .effectiveTypes
                .GetExpressionType(receiver)
                .StructuralProjectedRoslynType ??
                this.GetProjectedReceiverType(receiver) ??
                this.context.GetRawCSharpExpressionType(receiver, RawRoslynTypeReason.SyntaxDispatch)
            this.RegisterProjectedNativePatternBindings(pattern, receiverType, this.GetMappedArrayElementType(receiver))
        }

        private func RegisterProjectedPatternBinding(symbol ISymbol?, effectiveType ITypeSymbol?) {
            if symbol is ILocalSymbol local &&
                effectiveType != nil &&
                CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                    effectiveType,
                    this.context.Compilation
                ) {
                this.effectiveTypes.SetProjectedLocalType(local, effectiveType)
            }
        }

        private func GetProjectedSlicePatternType(
            slice SlicePatternSyntax,
            receiverType ITypeSymbol?,
            mappedArrayElementType ITypeSymbol?
        ) ITypeSymbol? {
            if receiverType is IArrayTypeSymbol array {
                return if mappedArrayElementType == nil {
                    NullabilityImportAdapter.WithDeclaredNonNull(array)
                } else {
                    cast[ITypeSymbol](
                        NullabilityImportAdapter.WithDeclaredNonNull(
                            NullabilityImportAdapter.CreateArrayTypeSymbol(
                                this.context.Compilation,
                                mappedArrayElementType,
                                array.Rank
                            )
                        )
                    )
                }
            }
            var sliceSymbol ISymbol? = (
                this.context.SemanticModel.GetOperation(slice) as ISlicePatternOperation
            )?.SliceSymbol
            if receiverType is INamedTypeSymbol projectedReceiver && sliceSymbol != nil {
                sliceSymbol = this.GetProjectedMember(projectedReceiver, sliceSymbol) ?? sliceSymbol
            }
            return switch sliceSymbol {
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                    method,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                default: default(ITypeSymbol?)
            }
        }

        private func GetProjectedPositionalSubpatternType(
            recursive RecursivePatternSyntax,
            index int32,
            positional PositionalSlots?,
            positionalFailure string?,
            receiverType ITypeSymbol?
        ) ITypeSymbol? {
            if receiverType is INamedTypeSymbol{IsTupleType: true} tuple && index < tuple.TupleElements.Length {
                return GetEffectiveTupleElementType(tuple, index)
            }
            let subs = recursive.PositionalPatternClause!!.Subpatterns
            if index < subs.Count &&
                this.TryResolvePositionalSlot(
                    subs[index],
                    index,
                    positional,
                    positionalFailure,
                    receiverType,
                    out _,
                    out var memberSymbol,
                    out _
                ) &&
                memberSymbol != nil {
                return this.GetProjectedPatternMemberType(receiverType, memberSymbol)
            }
            if receiverType is INamedTypeSymbol projectedReceiver &&
                (
                    this.context.SemanticModel.GetOperation(recursive) as IRecursivePatternOperation
                )?.DeconstructSymbol is IMethodSymbol deconstruct &&
                this.GetProjectedMember(projectedReceiver, deconstruct) is IMethodSymbol projectedDeconstruct &&
                index < projectedDeconstruct.Parameters.Length {
                return this.SubstituteProjectedContainingTypeParameter(
                    projectedReceiver,
                    TranslationContext.GetRawCSharpParameterType(
                        projectedDeconstruct.Parameters[index],
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                )
            }
            return nil
        }

        private func GetProjectedPatternMemberPathType(receiverType ITypeSymbol?, path ExpressionSyntax?) ITypeSymbol? {
            return switch path {
                case name is SimpleNameSyntax: this.GetProjectedPatternMemberType(receiverType, name)
                case access is MemberAccessExpressionSyntax: this.GetProjectedPatternMemberType(
                    this.GetProjectedPatternMemberPathType(receiverType, access.Expression),
                    access
                )
                default: default(ITypeSymbol?)
            }
        }

        private func GetProjectedPatternMemberType(receiverType ITypeSymbol?, memberSyntax SyntaxNode?) ITypeSymbol? {
            let member ISymbol? = if memberSyntax == nil {
                default(ISymbol?)
            } else {
                this.GetPatternMemberSymbol(memberSyntax)
            }
            return this.GetProjectedPatternMemberType(receiverType, member)
        }

        private func GetProjectedPatternMemberType(receiverType ITypeSymbol?, member ISymbol?) ITypeSymbol? {
            var member = member
            if receiverType is INamedTypeSymbol projectedReceiver && member != nil {
                member = this.GetProjectedMember(projectedReceiver, member) ?? member
            }
            let rawType ITypeSymbol? = switch member {
                case field is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                    field,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case property is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    property,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                case method is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                    method,
                    RawRoslynTypeReason.SyntaxDispatch
                )
                default: default(ITypeSymbol?)
            }
            if receiverType is INamedTypeSymbol ownerNamed {
                let openRawType ITypeSymbol? = switch member?.OriginalDefinition {
                    case openField is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(
                        openField,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    case openProperty is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                        openProperty,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    case openMethod is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                        openMethod,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    default: rawType
                }
                return this.SubstituteProjectedContainingTypeParameter(ownerNamed, openRawType ?? rawType)
            }
            return rawType
        }

        /// True when [`condition`](paramref) contains at least one binding
        /// `is` pattern and every binding `is` pattern in it qualifies
        /// for the ADR-0166 native path. Conditions are all-or-nothing: the
        /// legacy `if let` / guard-hoist lowerings rewrite the whole
        /// condition and would not scope a native pattern variable into the
        /// bodies they synthesize.
        private func ConditionUsesNativePatternVariables(condition ExpressionSyntax?) bool {
            if condition == nil {
                return false
            }
            if this.state.NativePatternConditionCache.TryGetValue(condition, out var cached) {
                return cached
            }
            if (
                condition.Parent is WhileStatementSyntax ||
                    condition.Parent is DoStatementSyntax ||
                    (
                        condition.Parent is ForStatementSyntax forStmt &&
                            object.ReferenceEquals(forStmt.Condition, condition)
                    )
            ) &&
                this.ClauseRequiresOutPredeclaration(condition) {
                this.state.NativePatternConditionCache[condition] = false
                return false
            }
            var any = false
            var all = true
            for isPattern in condition
                .DescendantNodesAndSelf(
                    (node SyntaxNode) -> !(
                        (node is AnonymousFunctionExpressionSyntax || node is LocalFunctionStatementSyntax)
                    )
                )
                .OfType[IsPatternExpressionSyntax]() {
                if !PatternUsesNativeVariableSyntax(isPattern.Pattern) {
                    continue
                }
                any = true
                if !this.IsPatternQualifiesForNativeVariables(isPattern) {
                    all = false
                    break
                }
            }
            let result = any && all
            this.state.NativePatternConditionCache[condition] = result
            return result
        }

        private func IsPatternQualifiesForNativeVariables(isPattern IsPatternExpressionSyntax) bool {
            if !IsNativelyExpressiblePattern(isPattern.Pattern, topLevel: true) ||
                this.PatternScrutineeMayChangeDuringMatch(isPattern) ||
                this.PatternRequiresLoweredListTest(
                    isPattern.Pattern,
                    this.ResolveDeclaredReceiverType(
                        this.context.GetRawCSharpExpressionType(
                            isPattern.Expression,
                            RawRoslynTypeReason.SyntaxDispatch
                        ),
                        isPattern.Expression
                    )
                ) {
                return false
            }
            let regions = this.ComputeNativePatternVariableRegions(isPattern)
            let scope_ = this.state.CurrentBodyScope ??
                isPattern.Ancestors().OfType[MemberDeclarationSyntax]().FirstOrDefault() ??
                isPattern.SyntaxTree.GetRoot()
            for designation in isPattern.Pattern.DescendantNodesAndSelf().OfType[SingleVariableDesignationSyntax]() {
                if this.context.GetDeclaredSymbol(designation) is not ILocalSymbol local ||
                    TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch) == nil ||
                    TranslationContext
                        .GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
                        .TypeKind == TypeKind.Error ||
                    TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch).IsRefLikeType {
                    return false
                }
                // G# pattern variables are `let`-immutable.
                if this.IsSymbolReassigned(local, scope_) {
                    return false
                }
                for identifier in scope_.DescendantNodes().OfType[IdentifierNameSyntax]() {
                    if identifier.Identifier.ValueText != local.Name ||
                        !SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(identifier).Symbol, local) {
                        continue
                    }
                    if !regions.Any((region SyntaxNode) -> region.Span.Contains(identifier.Span)) {
                        return false
                    }
                }
            }
            return true
        }

        /// Issue #5626: whether a boolean `is` test must keep its native G# form, so that gsc narrows its
        /// nullable reference scrutinee as C# does. gsc narrows a native constant pattern (`x is "a"`), not the
        /// equality (`x == "a"`) that (cref:TranslatePatternTest) lowers it to. A disjunction that proves non-null
        /// when it matches keeps the native form too (issues #3347/#3424).
        private func RequiresNativePatternNarrowing(isPattern IsPatternExpressionSyntax) bool {
            var pattern = isPattern.Pattern
            while pattern is ParenthesizedPatternSyntax parenthesized {
                pattern = parenthesized.Pattern
            }
            let declaredType ITypeSymbol? = this.ResolveDeclaredReceiverType(
                this.context.GetRawCSharpExpressionType(isPattern.Expression, RawRoslynTypeReason.SyntaxDispatch),
                isPattern.Expression
            )
            let nullableScrutinee = NullabilityImportAdapter.IsDeclaredNullable(declaredType) ||
                (
                    declaredType is INamedTypeSymbol nullableValue &&
                        nullableValue.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T
                )
            if !nullableScrutinee ||
                !this.IsSmartCastableScrutinee(isPattern.Expression) ||
                PatternIntroducesBinding(isPattern.Pattern) ||
                this.PatternMentionsConditionalAccessType(isPattern.Pattern, out _) ||
                !this.IsNativelyExpressiblePattern(isPattern.Pattern, topLevel: true) ||
                !TryGetPatternNonNullPolarity(pattern, out var whenTrue) {
                return false
            }
            if whenTrue && pattern is BinaryPatternSyntax binary && binary.IsKind(SyntaxKind.OrPattern) {
                return true
            }
            // Only a `string?` input takes the native form here. A nullable value stays lowered: its native
            // narrowing changes the G# type of later reads to the underlying type, which changes overload
            // resolution and rejects `HasValue` (`!= nil`). gsc binds no string constant on an interface input.
            let underlyingType = this.GetPatternScrutineeUnderlyingType(isPattern.Expression)
            return underlyingType?.SpecialType == SpecialType.System_String &&
                this.IsTestOnlyPattern(isPattern.Pattern) &&
                this.HasOnlyUnambiguousNativeConstants(isPattern.Pattern) &&
                this.GetNativePatternNarrowedType(isPattern.Pattern, underlyingType, whenTrue) != nil &&
                this.GetGSharpPatternNarrowedType(isPattern.Pattern, underlyingType, whenTrue) == nil
        }

        // gsc reads a name in a boolean `is` pattern as a type first (ADR-0162): a simple or qualified name can
        // resolve to a type (an inherited nested type), and the emitted name can differ from the C# name or be a
        // pattern keyword (`@not`). Only a literal keeps its meaning in the native form; a named constant keeps the
        // lowered equality.
        private func HasOnlyUnambiguousNativeConstants(pattern PatternSyntax) bool -> pattern
            .DescendantNodesAndSelf()
            .OfType[ConstantPatternSyntax]()
            .All((constant ConstantPatternSyntax) -> constant.Expression is LiteralExpressionSyntax)

        /// Whether gsc narrows the scrutinee of [`isPattern`](paramref) to non-null where the test is
        /// [`whenTrue`](paramref). The answer is for the form that (cref:TranslateIsPattern) emits.
        private func GSharpPatternPreservesNonNullNarrowing(isPattern IsPatternExpressionSyntax, whenTrue bool) bool {
            let underlyingType = this.GetPatternScrutineeUnderlyingType(isPattern.Expression)
            let native = (
                PatternUsesNativeVariableSyntax(isPattern.Pattern) &&
                    this.ConditionUsesNativePatternVariables(GetConditionRoot(isPattern))
            ) ||
                this.UsesNativeBooleanPatternTest(isPattern)
            if !native &&
                !PatternReadsScrutineeAtMostOnce(isPattern.Pattern) &&
                !this.PatternReceiverCanBeDuplicated(isPattern.Expression) {
                return false
            }
            if !native &&
                this.NeedsNullableValueListSnapshot(
                    isPattern.Pattern,
                    this.ResolveDeclaredReceiverType(
                        this.context.GetRawCSharpExpressionType(
                            isPattern.Expression,
                            RawRoslynTypeReason.SyntaxDispatch
                        ),
                        isPattern.Expression
                    )
                ) {
                return false
            }
            return if native {
                this.GetNativePatternNarrowedType(isPattern.Pattern, underlyingType, whenTrue) != nil
            } else {
                this.GetGSharpPatternNarrowedType(isPattern.Pattern, underlyingType, whenTrue) != nil
            }
        }

        // A pattern that the switch translation emits as one native G# pattern: constants, relational and type
        // tests, `not`, `and` and `or`, with no designation, property or list subpattern.
        private func IsTestOnlyPattern(pattern PatternSyntax) bool -> switch pattern {
            case parenthesized is ParenthesizedPatternSyntax: this.IsTestOnlyPattern(parenthesized.Pattern)
            case unary is UnaryPatternSyntax: this.IsTestOnlyPattern(unary.Pattern)
            case binary is BinaryPatternSyntax: this.IsTestOnlyPattern(binary.Left) &&
                this.IsTestOnlyPattern(binary.Right)
            case constant is ConstantPatternSyntax: !this.PatternMentionsConditionalAccessType(constant, out _)
            case typePattern is TypePatternSyntax: !this.PatternMentionsConditionalAccessType(typePattern, out _)
            case RelationalPatternSyntax: true
            default: false
        }

        // A constant pattern value that is null: the `null` literal, or a constant or `default` whose value is null.
        private func IsNullPatternValue(value ExpressionSyntax) bool {
            if IsNullLiteral(value) {
                return true
            }
            let constant = this.context.SemanticModel.GetConstantValue(value)
            return constant.HasValue && constant.Value == nil
        }

        // The declared type of a pattern input, without its nullable annotation or `Nullable<T>` wrapper.
        private func GetPatternScrutineeUnderlyingType(scrutinee ExpressionSyntax) ITypeSymbol? {
            let declaredType ITypeSymbol? = this.ResolveDeclaredReceiverType(
                this.context.GetRawCSharpExpressionType(scrutinee, RawRoslynTypeReason.SyntaxDispatch),
                scrutinee
            )
            return if declaredType is INamedTypeSymbol nullableValue &&
                nullableValue.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T {
                nullableValue.TypeArguments[0]
            } else {
                if declaredType is {} __nonNullType {
                    NullabilityImportAdapter.WithDeclaredNonNull(__nonNullType)
                } else {
                    default(ITypeSymbol?)
                }
            }
        }

        /// The narrowed type of the lowered test of [`pattern`](paramref) (cref:TranslatePatternTest) where it is
        /// [`whenTrue`](paramref), or `nil`. The lowering emits `== nil` for `null`, an `is` type test for a type,
        /// and `&&`, `||` and `!` for `and`, `or` and `not`. Other constants use equality or `object.Equals`,
        /// neither of which narrows the input. gsc classifies the nil guards
        /// and the type tests of the condition separately and merges them with the type test winning
        /// (ClassifyIfConditionNarrowing).
        private func GetGSharpPatternNarrowedType(
            pattern PatternSyntax,
            underlyingType ITypeSymbol?,
            whenTrue bool
        ) ITypeSymbol? {
            let frames = this.ClassifyLoweredPatternNarrowing(pattern, underlyingType, underlyingType)
            return if whenTrue {
                frames.TypeThen ?? frames.NilThen
            } else {
                frames.TypeElse ?? frames.NilElse
            }
        }

        // The mirror of gsc's TryClassifyTypeTestNarrowing and TryClassifyNilGuard for the lowered test, with the
        // narrowing of each branch. `&&` narrows only where it holds, and gsc binds its right operand under the left
        // operand's narrowing; `||` binds its right operand where the left operand fails, keeps a narrowing that
        // both operands prove where it holds, and both narrowings where it fails. [`inputType`](paramref) is the type
        // that the operand is bound at.
        private func ClassifyLoweredPatternNarrowing(
            pattern PatternSyntax,
            inputType ITypeSymbol?,
            underlyingType ITypeSymbol?
        )(TypeThen ITypeSymbol?, TypeElse ITypeSymbol?, NilThen ITypeSymbol?, NilElse ITypeSymbol?) {
            var pattern = pattern
            while pattern is ParenthesizedPatternSyntax parenthesized {
                pattern = parenthesized.Pattern
            }
            if pattern is UnaryPatternSyntax unary && unary.IsKind(SyntaxKind.NotPattern) {
                let inner = this.ClassifyLoweredPatternNarrowing(unary.Pattern, inputType, underlyingType)
                return (inner.TypeElse, inner.TypeThen, inner.NilElse, inner.NilThen)
            }
            if pattern is BinaryPatternSyntax binary {
                let left = this.ClassifyLoweredPatternNarrowing(binary.Left, inputType, underlyingType)
                if binary.IsKind(SyntaxKind.AndPattern) {
                    let right = this.ClassifyLoweredPatternNarrowing(
                        binary.Right,
                        left.TypeThen ?? left.NilThen ?? inputType,
                        underlyingType
                    )
                    return (right.TypeThen ?? left.TypeThen, nil, right.NilThen ?? left.NilThen, nil)
                }
                let right = this.ClassifyLoweredPatternNarrowing(
                    binary.Right,
                    left.TypeElse ?? left.NilElse ?? inputType,
                    underlyingType
                )
                return (
                    this.IntersectNarrowedTypes(left.TypeThen, right.TypeThen),
                    right.TypeElse ?? left.TypeElse,
                    this.IntersectNarrowedTypes(left.NilThen, right.NilThen),
                    right.NilElse ?? left.NilElse
                )
            }
            if pattern is ConstantPatternSyntax constant {
                if this.context.GetSymbolInfo(constant.Expression).Symbol is ITypeSymbol constantType {
                    return (this.TypeTestNarrowing(constantType, inputType), nil, nil, nil)
                }
                if IsNullLiteral(constant.Expression) {
                    return (nil, nil, nil, underlyingType)
                }
                return (nil, nil, nil, nil)
            }
            if pattern is ListPatternSyntax || pattern is RecursivePatternSyntax{Type: nil} {
                return (nil, nil, underlyingType, nil)
            }
            return (this.GetTypeTestNarrowedType(pattern, inputType), nil, nil, nil)
        }

        // gsc's IntersectNarrowingFrames: a narrowing that both sides prove to the same type, nested nullable
        // annotations included.
        private func IntersectNarrowedTypes(left ITypeSymbol?, right ITypeSymbol?) ITypeSymbol? -> if left != nil &&
            right != nil &&
            SymbolEqualityComparer.IncludeNullability.Equals(left, right) {
            left
        } else {
            default(ITypeSymbol?)
        }

        /// The narrowed type of the native G# test of [`pattern`](paramref) where it is [`whenTrue`](paramref),
        /// or `nil`: the mirror of gsc's `TryClassifyPatternNarrowing` and its `is` and `is not` callers. A
        /// pattern narrows only where it matches, and a top-level `not` only where it fails. A non-nil constant
        /// narrows a nullable input to its underlying type, `and` keeps either narrowing, and `or` keeps one
        /// that both sides prove. A nested `not`, `nil`, a relational and a property pattern do not narrow.
        private func GetNativePatternNarrowedType(
            pattern PatternSyntax,
            underlyingType ITypeSymbol?,
            whenTrue bool
        ) ITypeSymbol? {
            var pattern = pattern
            while pattern is ParenthesizedPatternSyntax parenthesized {
                pattern = parenthesized.Pattern
            }
            if pattern is UnaryPatternSyntax unary && unary.IsKind(SyntaxKind.NotPattern) {
                return if whenTrue {
                    default(ITypeSymbol?)
                } else {
                    this.ClassifyNativePatternNarrowing(unary.Pattern, underlyingType)
                }
            }
            return if whenTrue {
                this.ClassifyNativePatternNarrowing(pattern, underlyingType)
            } else {
                default(ITypeSymbol?)
            }
        }

        private func ClassifyNativePatternNarrowing(pattern PatternSyntax, underlyingType ITypeSymbol?) ITypeSymbol? {
            var pattern = pattern
            while pattern is ParenthesizedPatternSyntax parenthesized {
                pattern = parenthesized.Pattern
            }
            if pattern is BinaryPatternSyntax binary {
                let left ITypeSymbol? = this.ClassifyNativePatternNarrowing(binary.Left, underlyingType)
                let right ITypeSymbol? = this.ClassifyNativePatternNarrowing(binary.Right, underlyingType)
                // gsc merges `and` frames with the right side winning (MergeNarrowingFrames).
                if binary.IsKind(SyntaxKind.AndPattern) {
                    return right ?? left
                }
                return this.IntersectNarrowedTypes(left, right)
            }
            if pattern is ConstantPatternSyntax constant {
                if this.context.GetSymbolInfo(constant.Expression).Symbol is ITypeSymbol constantType {
                    return this.TypeTestNarrowing(constantType, underlyingType)
                }
                return if this.IsNullPatternValue(constant.Expression) {
                    default(ITypeSymbol?)
                } else {
                    underlyingType
                }
            }
            return this.GetTypeTestNarrowedType(pattern, underlyingType)
        }

        private func GetTypeTestNarrowedType(pattern PatternSyntax, underlyingType ITypeSymbol?) ITypeSymbol? -> this
            .TypeTestNarrowing(
                switch pattern {
                    case typePattern is TypePatternSyntax: this.context.GetRawCSharpExpressionType(
                        typePattern.Type,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    case declaration is DeclarationPatternSyntax: this.context.GetRawCSharpExpressionType(
                        declaration.Type,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    case RecursivePatternSyntax{Type: not nil} recursive: this.context.GetRawCSharpExpressionType(
                        recursive.Type,
                        RawRoslynTypeReason.SyntaxDispatch
                    )
                    default: default(ITypeSymbol?)
                },
                underlyingType
            )

        // Whether gsc can see a subclass of a class input: an imported class that is not sealed, or a translated class
        // that cs2gs prints `open` (IsPrintedTypeOpen). A translated class is sealed when its openness is unknown.
        private func IsEmittedOpenClass(type ITypeSymbol) bool {
            if type is not INamedTypeSymbol named {
                return false
            }
            if named.DeclaringSyntaxReferences.Length == 0 {
                return !named.IsSealed
            }
            return this.subclassedBases != nil && this.IsPrintedTypeOpen(named)
        }

        // The mirror of gsc's SmartCastStability.IsTypeTestNarrowing: a type test narrows its input to the tested
        // type when that type is the input type without `?`, or converts implicitly to the input type. It narrows to
        // an interface that the input does not implement when the input is a type parameter, an interface or a class
        // that is not sealed. A test of a supertype (`object` for a `string?`) does not narrow.
        private func TypeTestNarrowing(candidate ITypeSymbol?, underlyingType ITypeSymbol?) ITypeSymbol? {
            if candidate == nil || underlyingType == nil {
                return candidate
            }
            let tested = NullabilityImportAdapter.WithDeclaredNonNull(candidate)
            if SymbolEqualityComparer.Default.Equals(tested, underlyingType) {
                return candidate
            }
            let toInput = this.context.Compilation.ClassifyConversion(tested, underlyingType)
            if toInput.IsImplicit && !toInput.IsUserDefined {
                return candidate
            }
            let openInput = underlyingType.TypeKind == TypeKind.TypeParameter ||
                underlyingType.TypeKind == TypeKind.Interface ||
                (underlyingType.TypeKind == TypeKind.Class && this.IsEmittedOpenClass(underlyingType))
            return if tested.TypeKind == TypeKind.Interface &&
                openInput &&
                !this.context.Compilation.ClassifyConversion(underlyingType, tested).IsImplicit {
                candidate
            } else {
                default(ITypeSymbol?)
            }
        }

        /// Structural mirror of (cref:BuildNativePattern): true when the
        /// pattern maps onto G# pattern grammar with designations and no
        /// translator-side substitution (scalar `var` designations do;
        /// positional clauses, whole-list designations, and tuple designations do not).
        private func IsNativelyExpressiblePattern(pattern PatternSyntax?, topLevel bool) bool {
            // Issue #4173 round 3: CAE's faithful G# form is a PREDICATE, not a
            // node type, so no native G# pattern can express it. Refusing here
            // funnels the whole is-pattern to the boolean lowering, where
            // TranslatePatternTest's leaf hook can emit the predicate and
            // not/and/or compose for free.
            if this.PatternMentionsConditionalAccessType(pattern, out _) {
                return false
            }
            switch pattern {
                case constant is ConstantPatternSyntax {
                    return !this.ConstantPatternUsesValueEquality(
                        this.GetPatternComparisonReceiverType(constant),
                        constant.Expression
                    )
                }
                case RelationalPatternSyntax, DiscardPatternSyntax, TypePatternSyntax {
                    return true
                }
                case declaration is DeclarationPatternSyntax {
                    return (declaration.Designation is SingleVariableDesignationSyntax or DiscardDesignationSyntax)
                }
                case varPattern is VarPatternSyntax {
                    return (varPattern.Designation is SingleVariableDesignationSyntax or DiscardDesignationSyntax)
                }
                case recursive is RecursivePatternSyntax {
                    if recursive.PositionalPatternClause != nil ||
                        recursive.Designation is ParenthesizedVariableDesignationSyntax {
                        return false
                    }
                    if recursive.PropertyPatternClause != nil {
                        let directRoots = HashSet[string](StringComparer.Ordinal)
                        let extendedRoots = HashSet[string](StringComparer.Ordinal)
                        let extendedTrees = Dictionary[string, ExtendedPropertyFieldTree](StringComparer.Ordinal)
                        for sub in recursive.PropertyPatternClause!!.Subpatterns {
                            if !this.IsNativelyExpressiblePattern(sub.Pattern, topLevel: false) {
                                return false
                            }
                            if sub.NameColon != nil {
                                directRoots.Add(
                                    this.EmittedName(
                                        this.GetPatternMemberSymbol(sub.NameColon!!.Name),
                                        this.GetSubpatternMemberName(sub)
                                    )!!
                                )
                                continue
                            }
                            if sub.ExpressionColon == nil {
                                return false
                            }
                            let names = SplitMemberPath(sub.ExpressionColon!!.Expression)
                            let rootName = names[0]
                            extendedRoots.Add(rootName)
                            if !extendedTrees.TryGetValue(rootName, out var tree) {
                                tree = ExtendedPropertyFieldTree()
                                extendedTrees[rootName] = tree
                            }
                            tree.Insert(names, 1, sub.Pattern)
                            if tree.HasCollision {
                                return false
                            }
                        }
                        if directRoots.Overlaps(extendedRoots) {
                            return false
                        }
                    }
                    return true
                }
                case unary is UnaryPatternSyntax when unary.OperatorToken.IsKind(SyntaxKind.NotKeyword) {
                    // ADR-0166: G# directly supports a designation under the
                    // top-level `not` of an is-expression.
                    return if topLevel {
                        IsNativelyExpressiblePattern(unary.Pattern, topLevel: true)
                    } else {
                        !PatternIntroducesBinding(unary.Pattern) &&
                            IsNativelyExpressiblePattern(unary.Pattern, topLevel: false)
                    }
                }
                case parenthesized is ParenthesizedPatternSyntax {
                    return IsNativelyExpressiblePattern(parenthesized.Pattern, topLevel)
                }
                case binary is BinaryPatternSyntax when binary.OperatorToken.IsKind(SyntaxKind.AndKeyword) ||
                    binary.OperatorToken.IsKind(SyntaxKind.OrKeyword) {
                    if binary.OperatorToken.IsKind(SyntaxKind.OrKeyword) && PatternIntroducesBinding(binary) {
                        return false
                    }
                    return IsNativelyExpressiblePattern(binary.Left, topLevel: false) &&
                        IsNativelyExpressiblePattern(binary.Right, topLevel: false)
                }
                case list is ListPatternSyntax {
                    if list.Designation != nil {
                        return false
                    }
                    for element in list.Patterns {
                        if element is SlicePatternSyntax slice {
                            if (
                                slice.Pattern is nil or
                                    VarPatternSyntax and
                                    {Designation: SingleVariableDesignationSyntax or DiscardDesignationSyntax} or
                                    DeclarationPatternSyntax and
                                    {Designation: SingleVariableDesignationSyntax or DiscardDesignationSyntax}
                            ) {
                                continue
                            }
                            return false
                        }
                        if !IsNativelyExpressiblePattern(element, topLevel: false) {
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

        /// Builds the G# pattern for a natively expressible C# pattern (see
        /// (cref:IsNativelyExpressiblePattern)), collecting the C# locals
        /// its designations declare so the caller can register them as
        /// identity substitutions.
        private func BuildNativePattern(pattern PatternSyntax?, binders List[ILocalSymbol]) GPattern {
            switch pattern {
                case constant is ConstantPatternSyntax when this.IsTypeReferencePattern(constant.Expression) {
                    return this.BuildPatternTypeTest("_", constant.Expression, constant, designationAfterType: true)
                }
                case constant is ConstantPatternSyntax {
                    return ConstantPattern(this.TranslateExpression(constant.Expression))
                }
                case relational is RelationalPatternSyntax {
                    return RelationalPattern(
                        relational.OperatorToken.Text,
                        this.TranslateExpression(relational.Expression)
                    )
                }
                case DiscardPatternSyntax {
                    return DiscardPattern()
                }
                case typePattern is TypePatternSyntax {
                    return this.BuildPatternTypeTest("_", typePattern.Type, typePattern, designationAfterType: true)
                }
                case declaration is DeclarationPatternSyntax {
                    return this.BuildPatternTypeTest(
                        this.NativeDesignator(declaration.Designation, binders),
                        declaration.Type,
                        declaration,
                        designationAfterType: true
                    )
                }
                case varPattern is VarPatternSyntax {
                    return VarPattern(this.NativeDesignator(varPattern.Designation, binders))
                }
                case recursive is RecursivePatternSyntax {
                    {
                        let fields = this.BuildNativePropertyFields(recursive, binders)
                        let designator string? = this.NativeDesignator(recursive.Designation, binders)
                        if recursive.Type != nil {
                            // `T { }` carries the type test's own non-nil check, and
                            // an empty suffix would read as the statement body in a
                            // G# `if` header, so it is dropped.
                            return this.BuildPatternTypeTest(
                                designator,
                                recursive.Type,
                                recursive,
                                suffix: if fields.Count == 0 {
                                    default(PropertyPattern?)
                                } else {
                                    PropertyPattern(fields)
                                },
                                designationAfterType: true
                            )
                        }
                        return PropertyPattern(
                            fields,
                            if designator == "_" {
                                default(string?)
                            } else {
                                designator
                            }
                        )
                    }
                }
                case unary is UnaryPatternSyntax when unary.OperatorToken.IsKind(SyntaxKind.NotKeyword) {
                    return NotPattern(this.BuildNativePattern(unary.Pattern, binders))
                }
                case parenthesized is ParenthesizedPatternSyntax {
                    return ParenthesizedPattern(this.BuildNativePattern(parenthesized.Pattern, binders))
                }
                case binary is BinaryPatternSyntax {
                    return BinaryPattern(
                        binary.OperatorToken.IsKind(SyntaxKind.AndKeyword),
                        this.BuildNativePattern(binary.Left, binders),
                        this.BuildNativePattern(binary.Right, binders)
                    )
                }
                case list is ListPatternSyntax {
                    {
                        let elements = List[GPattern](list.Patterns.Count)
                        for element in list.Patterns {
                            if element is SlicePatternSyntax slice {
                                let sliceDesignation VariableDesignationSyntax? = switch slice.Pattern {
                                    case varPattern is VarPatternSyntax: varPattern.Designation
                                    case declarationPattern is DeclarationPatternSyntax: declarationPattern.Designation
                                    default: default(VariableDesignationSyntax?)
                                }
                                let sliceDesignator string? = this.NativeDesignator(sliceDesignation, binders)
                                elements.Add(
                                    SlicePattern(
                                        if sliceDesignator == "_" {
                                            default(string?)
                                        } else {
                                            sliceDesignator
                                        }
                                    )
                                )
                                continue
                            }
                            elements.Add(this.BuildNativePattern(element, binders))
                        }
                        return ListPattern(elements)
                    }
                }
                default {
                    this.context.ReportUnsupported(
                        pattern,
                        "pattern '${pattern!!.Kind()}' has no canonical G# form yet (ADR-0115 §B)."
                    )
                    return DiscardPattern()
                }
            }
        }

        private func BuildNativePropertyFields(recursive RecursivePatternSyntax, binders List[ILocalSymbol]) List[
            PropertyPatternField
        ] {
            let fields = List[PropertyPatternField]()
            if recursive.PropertyPatternClause == nil {
                return fields
            }
            let extendedTrees = Dictionary[string, ExtendedPropertyFieldTree](StringComparer.Ordinal)
            let extendedIndexes = Dictionary[string, int32](StringComparer.Ordinal)
            for sub in recursive.PropertyPatternClause!!.Subpatterns {
                if sub.NameColon != nil {
                    var fieldName string? = this.EmittedName(
                        this.GetPatternMemberSymbol(sub.NameColon!!.Name),
                        this.GetSubpatternMemberName(sub)
                    )
                    fieldName = this.TranslateAnalyzerPatternFieldName(recursive, sub, fieldName)
                    fields.Add(PropertyPatternField(fieldName, this.BuildNativePattern(sub.Pattern, binders)))
                    continue
                }
                let names = SplitMemberPath(sub.ExpressionColon!!.Expression)
                let rootName = names[0]
                if !extendedTrees.TryGetValue(rootName, out var tree) {
                    tree = ExtendedPropertyFieldTree()
                    extendedTrees[rootName] = tree
                    extendedIndexes[rootName] = fields.Count
                    fields.Add(default(PropertyPatternField))
                }
                tree.Insert(names, 1, sub.Pattern)
            }
            for pair in extendedTrees {
                fields[extendedIndexes[pair.Key]] = PropertyPatternField(
                    pair.Key,
                    PropertyPattern(pair.Value.ConvertNativeChildren(this, binders))
                )
            }
            return fields
        }

        // Records the local a designation declares and returns its sanitized G#
        // name; a discard or missing designation is `_`.
        private func NativeDesignator(designation VariableDesignationSyntax?, binders List[ILocalSymbol]) string? {
            if designation is SingleVariableDesignationSyntax single &&
                this.context.GetDeclaredSymbol(single) is ILocalSymbol local {
                binders.Add(local)
                return if this.state.NativePatternVariableAliases.TryGetValue(local, out var alias) {
                    alias
                } else {
                    this.EmittedName(single, single.Identifier)
                }
            }
            return "_"
        }

        /// The syntax regions in which G# scopes the pattern variables of
        /// [`isPattern`](paramref) — the mirror of the compiler's
        /// `PatternVariables` classifier and `BindIfStatement` leak rule:
        /// the right operand of an enclosing `&&` (of `||` under
        /// negation), the branch a condition selects, the loop body, the guarded
        /// switch arm, and the statements after an `if` whose other branch
        /// always exits.
        private func ComputeNativePatternVariableRegions(isPattern IsPatternExpressionSyntax) List[SyntaxNode] {
            // `x is not T t` assigns `t` when the whole test is FALSE.
            StripTopLevelNegation(isPattern.Pattern, out var negated)
            return this.ComputePatternFlowRegions(isPattern, whenTrue: !negated)
        }

        private func ComputePatternFlowRegions(
            isPattern IsPatternExpressionSyntax,
            whenTrue bool,
            includeLoopExitRegions bool = false
        ) List[SyntaxNode] -> this.ComputeBooleanFlowRegions(isPattern, whenTrue, includeLoopExitRegions)

        private func ComputeBooleanFlowRegions(
            condition ExpressionSyntax,
            whenTrue bool,
            includeLoopExitRegions bool = false
        ) List[SyntaxNode] {
            var whenTrue = whenTrue
            let regions = List[SyntaxNode]()
            var node SyntaxNode? = condition
            while true {
                let parent SyntaxNode? = node!!.Parent
                switch parent {
                    case ParenthesizedExpressionSyntax {
                        node = parent
                        continue
                    }
                    case prefix is PrefixUnaryExpressionSyntax when prefix.IsKind(SyntaxKind.LogicalNotExpression) {
                        whenTrue = !whenTrue
                        node = parent
                        continue
                    }
                    case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.LogicalAndExpression) {
                        if !whenTrue {
                            return regions
                        }
                        if binary.Left == node {
                            regions.Add(binary.Right)
                        }
                        node = parent
                        continue
                    }
                    case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.LogicalOrExpression) {
                        if whenTrue {
                            return regions
                        }
                        if binary.Left == node {
                            regions.Add(binary.Right)
                        }
                        node = parent
                        continue
                    }
                    case conditional is ConditionalExpressionSyntax when conditional.Condition == node {
                        regions.Add(
                            if whenTrue {
                                conditional.WhenTrue
                            } else {
                                conditional.WhenFalse
                            }
                        )
                        return regions
                    }
                    case ifStatement is IfStatementSyntax when ifStatement.Condition == node {
                        {
                            if whenTrue {
                                regions.Add(ifStatement.Statement)
                            } else if ifStatement.Else != nil {
                                regions.Add(ifStatement.Else!!.Statement)
                            }
                            let leaks = if whenTrue {
                                ifStatement.Else != nil && StatementAlwaysExits(ifStatement.Else!!.Statement)
                            } else {
                                StatementAlwaysExits(ifStatement.Statement)
                            }
                            if leaks {
                                AddFollowingStatements(ifStatement, regions)
                            }
                            return regions
                        }
                    }
                    case whileStatement is WhileStatementSyntax when whileStatement.Condition == node {
                        if whenTrue {
                            regions.Add(whileStatement.Statement)
                        } else if includeLoopExitRegions && this.CanNarrowAfterLoopExit(whileStatement) {
                            AddFollowingStatements(whileStatement, regions)
                        }
                        return regions
                    }
                    case forStatement is ForStatementSyntax when forStatement.Condition == node {
                        if whenTrue {
                            regions.Add(forStatement.Statement)
                        } else if includeLoopExitRegions && this.CanNarrowAfterLoopExit(forStatement) {
                            AddFollowingStatements(forStatement, regions)
                        }
                        return regions
                    }
                    case doStatement is DoStatementSyntax when doStatement.Condition == node {
                        if !whenTrue && includeLoopExitRegions && this.CanNarrowAfterLoopExit(doStatement) {
                            AddFollowingStatements(doStatement, regions)
                        }
                        return regions
                    }
                    case whenClause is WhenClauseSyntax {
                        if whenTrue {
                            if whenClause.Parent is CasePatternSwitchLabelSyntax label &&
                                label.Parent is SwitchSectionSyntax section &&
                                !(
                                    section.Parent is SwitchStatementSyntax switchStmt &&
                                        this.HasGotoIntoSwitchSection(switchStmt)
                                ) &&
                                object.ReferenceEquals(this.ActiveSwitchSectionLabel(section), label) {
                                regions.AddRange(section.Statements)
                            } else if whenClause.Parent is SwitchExpressionArmSyntax arm {
                                regions.Add(arm.Expression)
                            }
                        }
                        return regions
                    }
                    case catchFilter is CatchFilterClauseSyntax when catchFilter.FilterExpression == node {
                        if whenTrue && catchFilter.Parent is CatchClauseSyntax catchClause {
                            regions.Add(catchClause.Block)
                        }
                        return regions
                    }
                    default {
                        return regions
                    }
                }
            }
        }

        // ADR-0213 R7 (f) (#5697): gsc narrows after a loop whose exit condition proves a fact when the loop has no
        // emitted `break` (`ContainsBreakFor`), the function has no user label or `goto`, and the condition stays in
        // the emitted loop header rather than lowering to a `while true` break guard or a block-wrapped `for`.
        private func CanNarrowAfterLoopExit(loop StatementSyntax) bool {
            let condition ExpressionSyntax? = switch loop {
                case whileLoop is WhileStatementSyntax: whileLoop.Condition
                case forLoop is ForStatementSyntax: forLoop.Condition
                case doLoop is DoStatementSyntax: doLoop.Condition
                default: default(ExpressionSyntax?)
            }
            if condition == nil || this.LoopConditionLowersOutOfHeader(loop, condition) {
                return false
            }
            if loop is ForStatementSyntax forLoop &&
                (
                    (forLoop.Declaration?.Variables.Count ?? 0) > 1 ||
                        forLoop.Initializers.Count > 1 ||
                        forLoop.Incrementors.Count > 1 ||
                        forLoop
                            .Initializers
                            .Concat(forLoop.Incrementors)
                            .Any(
                                (expr ExpressionSyntax) -> ClauseContainsAssignment(expr) ||
                                    this.ClauseRequiresOutPredeclaration(expr)
                            )
                ) {
                return false
            }
            if this.LoopContainsEmittedBreak(loop) {
                return false
            }
            let body = loop
                .Ancestors()
                .FirstOrDefault(
                    (node SyntaxNode) -> node is BaseMethodDeclarationSyntax ||
                        node is AccessorDeclarationSyntax ||
                        node is LocalFunctionStatementSyntax ||
                        node is AnonymousFunctionExpressionSyntax
                ) ??
                loop.SyntaxTree.GetRoot()
            if this.GetScopeGotoIndex(body).Jumps.Count > 0 || this.ScopeSynthesizesLoopContinueLabel(body) {
                return false
            }
            return !body
                .DescendantNodes(
                    (node SyntaxNode) -> !(
                        node is LocalFunctionStatementSyntax || node is AnonymousFunctionExpressionSyntax
                    )
                )
                .Any((node SyntaxNode) -> node is LabeledStatementSyntax)
        }

        private func ScopeSynthesizesLoopContinueLabel(body SyntaxNode) bool {
            for node in this.GetScopeGotoIndex(body).LoopLabelCandidates {
                GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements.Count("translation.guard_candidate_visits")
                if node is DoStatementSyntax doLoop &&
                    this.LoopConditionLowersOutOfHeader(doLoop, doLoop.Condition) &&
                    BodyContainsOwnLoopContinue(doLoop.Statement) {
                    return true
                }
                if node is IfStatementSyntax ifStatement &&
                    ifStatement.Else != nil &&
                    !this.ConditionUsesNativePatternVariables(ifStatement.Condition) {
                    DecomposeConjunction(ifStatement.Condition, out var leftmost, out var guards)
                    if guards.Count > 0 &&
                        !guards.Any(
                            ($guard ExpressionSyntax) -> ContainsSpillHoistingConstruct(
                                $guard,
                                includeOutVarDeclarations: false
                            )
                        ) &&
                        leftmost is IsPatternExpressionSyntax isPattern &&
                        TryExtractSingleVarTypePattern(isPattern.Pattern, out var typeSyntax, out var single) &&
                        this.context.GetRawCSharpExpressionType(typeSyntax, RawRoslynTypeReason.SyntaxDispatch) is {
                            IsValueType: true
                        } &&
                        this.context.GetDeclaredSymbol(single) is ILocalSymbol &&
                        !this.TryResolveSharedNodeGuardHoistType(typeSyntax, out _, out _, out _) {
                        return true
                    }
                }
                if node is ForStatementSyntax forLoop &&
                    forLoop.Incrementors.Count > 0 &&
                    BodyContainsOwnLoopContinue(forLoop.Statement) &&
                    this.ForRequiresWhileLowering(forLoop) &&
                    this.ForUsesSharedContinueIncrementors(forLoop) {
                    return true
                }
            }
            return false
        }

        private func LoopConditionLowersOutOfHeader(loop StatementSyntax, condition ExpressionSyntax) bool {
            if this.ClauseRequiresOutPredeclaration(condition) || ClauseContainsAssignment(condition) {
                return true
            }
            let hasFallbackLoss = condition
                .DescendantNodesAndSelf(
                    (node SyntaxNode) -> !(
                        node is LocalFunctionStatementSyntax || node is AnonymousFunctionExpressionSyntax
                    )
                )
                .OfType[IsPatternExpressionSyntax]()
                .Any(
                    (isPattern IsPatternExpressionSyntax) -> PatternUsesNativeVariableSyntax(isPattern.Pattern) &&
                        this.FallbackPatternBinderLosesHeaderNarrowing(isPattern, condition)
                )
            if hasFallbackLoss && !this.ConditionUsesNativePatternVariables(condition) {
                return true
            }
            if !this.ClauseRequiresOutPredeclaration(condition) && this.ConditionUsesNativePatternVariables(condition) {
                return false
            }
            if loop is WhileStatementSyntax whileLoop &&
                this.TryBuildWhileLetLoop(condition, whileLoop.Statement, out _) {
                return true
            }
            return this.ForConditionRequiresHoist(condition)
        }

        private func FallbackPatternBinderLosesHeaderNarrowing(
            isPattern IsPatternExpressionSyntax,
            condition ExpressionSyntax
        ) bool {
            let stripped = StripTopLevelNegation(isPattern.Pattern, out var negated)
            if negated || stripped is not DeclarationPatternSyntax declaration {
                return true
            }
            let receiverType = this.context.GetRawCSharpExpressionType(
                isPattern.Expression,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let targetType = this.context.GetRawCSharpExpressionType(
                declaration.Type,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if receiverType == nil ||
                targetType == nil ||
                !targetType.IsValueType ||
                !IsBuiltInRegionConversionType(receiverType) ||
                !IsBuiltInRegionConversionType(targetType) {
                return true
            }
            let resolved = this.ResolveExpressionRegionReceiverTypes(isPattern.Expression, condition)
            return resolved == nil || resolved.Count == 0 || !resolved.All(IsBuiltInRegionConversionType)
        }

        private func IsBuiltInRegionConversionType(type ITypeSymbol) bool {
            let unwrapped = if type is INamedTypeSymbol nullable &&
                nullable.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T &&
                nullable.TypeArguments.Length == 1 {
                nullable.TypeArguments[0]
            } else {
                type
            }
            if unwrapped.TypeKind == TypeKind.Enum {
                return false
            }
            let special = unwrapped.SpecialType
            return special == SpecialType.System_Object ||
                special == SpecialType.System_String ||
                special == SpecialType.System_Boolean ||
                special == SpecialType.System_Char ||
                special == SpecialType.System_Decimal ||
                (special >= SpecialType.System_SByte && special <= SpecialType.System_Double) ||
                special == SpecialType.System_IntPtr ||
                special == SpecialType.System_UIntPtr
        }

        private func LoopContainsEmittedBreak(loop StatementSyntax) bool {
            return loop
                .DescendantNodes(
                    (child SyntaxNode) -> !(
                        child is LocalFunctionStatementSyntax ||
                            child is AnonymousFunctionExpressionSyntax ||
                            this.IsDroppedStatementOrLoopClause(child)
                    )
                )
                .OfType[BreakStatementSyntax]()
                .Any(
                    (breakStatement BreakStatementSyntax) -> object.ReferenceEquals(
                        GetBreakTarget(breakStatement),
                        loop
                    )
                )
        }

        shared {
            private func HasUnsupportedBindingUnderTopLevelNot(pattern PatternSyntax) bool {
                var pattern = pattern
                while pattern is ParenthesizedPatternSyntax parenthesized {
                    pattern = parenthesized.Pattern
                }
                if pattern is not UnaryPatternSyntax unary ||
                    !unary.OperatorToken.IsKind(SyntaxKind.NotKeyword) ||
                    !PatternIntroducesBinding(unary.Pattern) {
                    return false
                }
                return switch unary.Pattern {
                    case declaration is DeclarationPatternSyntax: !(
                        declaration.Designation is SingleVariableDesignationSyntax
                    )
                    case recursive is RecursivePatternSyntax: !(
                        recursive.Designation is SingleVariableDesignationSyntax
                    ) ||
                        recursive
                            .PropertyPatternClause
                            ?.Subpatterns
                            .Any((subpattern SubpatternSyntax) -> PatternIntroducesBinding(subpattern.Pattern)) == true
                    default: true
                }
            }

            private func PatternUsesNativeVariableSyntax(pattern PatternSyntax) bool -> PatternIntroducesBinding(
                pattern
            ) ||
                pattern
                    .DescendantNodesAndSelf()
                    .OfType[VarPatternSyntax]()
                    .Any(
                        (varPattern VarPatternSyntax) -> (
                            varPattern.Designation is SingleVariableDesignationSyntax or DiscardDesignationSyntax
                        )
                    )

            /// The outermost boolean context an `is` pattern participates in:
            /// the chain of parentheses, `!`, `&&`, and `||`
            /// above it. The dispatchers ask about this same node, so the native
            /// decision is consistent between the statement/expression lowering and
            /// the pattern itself.
            private func GetConditionRoot(node ExpressionSyntax) ExpressionSyntax {
                var root = node
                while true {
                    switch root.Parent {
                        case parenthesized is ParenthesizedExpressionSyntax {
                            root = parenthesized
                            continue
                        }
                        case prefix is PrefixUnaryExpressionSyntax when prefix.IsKind(SyntaxKind.LogicalNotExpression) {
                            root = prefix
                            continue
                        }
                        case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.LogicalAndExpression) ||
                            binary.IsKind(SyntaxKind.LogicalOrExpression) {
                            root = binary
                            continue
                        }
                        default {
                            return root
                        }
                    }
                }
            }

            private func TryGetPatternNonNullPolarity(pattern PatternSyntax, out whenTrue bool) bool {
                switch pattern {
                    case parenthesized is ParenthesizedPatternSyntax {
                        return TryGetPatternNonNullPolarity(parenthesized.Pattern, out whenTrue)
                    }
                    case unary is UnaryPatternSyntax when unary.OperatorToken.IsKind(SyntaxKind.NotKeyword) {
                        if TryGetPatternNonNullPolarity(unary.Pattern, out whenTrue) {
                            whenTrue = !whenTrue
                            return true
                        }
                    }
                    case constant is ConstantPatternSyntax when IsNullLiteral(constant.Expression) {
                        whenTrue = false
                        return true
                    }
                    case binary is BinaryPatternSyntax when binary.OperatorToken.IsKind(SyntaxKind.AndKeyword) {
                        {
                            let leftKnown = TryGetPatternNonNullPolarity(binary.Left, out var leftWhenTrue)
                            let rightKnown = TryGetPatternNonNullPolarity(binary.Right, out var rightWhenTrue)
                            if (leftKnown && leftWhenTrue) || (rightKnown && rightWhenTrue) {
                                whenTrue = true
                                return true
                            }
                            if leftKnown && rightKnown && !leftWhenTrue && !rightWhenTrue {
                                whenTrue = false
                                return true
                            }
                        }
                    }
                    case binary is BinaryPatternSyntax when binary.OperatorToken.IsKind(SyntaxKind.OrKeyword) {
                        {
                            let leftKnown = TryGetPatternNonNullPolarity(binary.Left, out var leftWhenTrue)
                            let rightKnown = TryGetPatternNonNullPolarity(binary.Right, out var rightWhenTrue)
                            if (leftKnown && !leftWhenTrue) || (rightKnown && !rightWhenTrue) {
                                whenTrue = false
                                return true
                            }
                            if leftKnown && rightKnown && leftWhenTrue && rightWhenTrue {
                                whenTrue = true
                                return true
                            }
                        }
                    }
                    case VarPatternSyntax, DiscardPatternSyntax { }
                    case ConstantPatternSyntax,
                    RelationalPatternSyntax,
                    TypePatternSyntax,
                    DeclarationPatternSyntax,
                    RecursivePatternSyntax,
                    ListPatternSyntax {
                        whenTrue = true
                        return true
                    }
                }
                whenTrue = false
                return false
            }

            // Peels parentheses and top-level `not` layers off a pattern, reporting
            // whether an odd number of negations remained: designations under such a
            // `not` are assigned when the enclosing test evaluates to false.
            private func StripTopLevelNegation(pattern PatternSyntax, out negated bool) PatternSyntax {
                var pattern = pattern
                negated = false
                while true {
                    if pattern is ParenthesizedPatternSyntax parenthesized {
                        pattern = parenthesized.Pattern
                        continue
                    }
                    if pattern is UnaryPatternSyntax unary && unary.OperatorToken.IsKind(SyntaxKind.NotKeyword) {
                        negated = !negated
                        pattern = unary.Pattern
                        continue
                    }
                    return pattern
                }
            }

            // The statements after `target` in its enclosing statement list.
            // Only a direct child of a block (or switch section) leaks in G#; an
            // `else if` never does, because the outer condition's other path
            // reaches the following statements without the match.
            private func AddFollowingStatements(target StatementSyntax, regions List[SyntaxNode]) {
                var statements SyntaxList[StatementSyntax]
                switch target.Parent {
                    case block is BlockSyntax {
                        statements = block.Statements
                    }
                    case section is SwitchSectionSyntax {
                        statements = section.Statements
                    }
                    default {
                        return
                    }
                }
                var after = false
                for statement in statements {
                    if after {
                        regions.Add(statement)
                    } else if statement == target {
                        after = true
                    }
                }
            }
        }
    }
}
