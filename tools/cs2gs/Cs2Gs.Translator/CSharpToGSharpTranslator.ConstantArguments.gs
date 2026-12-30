// <copyright file="CSharpToGSharpTranslator.ConstantArguments.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor {
        private func TranslateNumericCallArgument(argument ArgumentSyntax, value GExpression?) GExpression? {
            let preserved = this.PreserveWideConstantArgument(argument, value)
            return if object.ReferenceEquals(preserved, value) {
                this.CoerceNumericArgumentToConverted(argument, value)
            } else {
                preserved
            }
        }

        private func PreserveWideConstantArgument(argument ArgumentSyntax, value GExpression?) GExpression? {
            let list = argument.Parent as BaseArgumentListSyntax
            let call = list?.Parent
            var target = this.context.GetRawCSharpConvertedType(
                argument.Expression,
                RawRoslynTypeReason.OverloadResolution
            )
            if target?.SpecialType == SpecialType.System_Object &&
                IsIntegerArgumentType(
                    this.context.GetRawCSharpExpressionType(argument.Expression, RawRoslynTypeReason.OverloadResolution)
                ) &&
                this.context.SemanticModel.GetConstantValue(argument.Expression).HasValue &&
                this.GetArgumentParameter(argument) is {} parameter &&
                !parameter.IsParams {
                let declared = TranslationContext.GetRawCSharpParameterType(
                    parameter,
                    RawRoslynTypeReason.OverloadResolution
                )
                if NullabilityImportAdapter.IsDeclaredNullable(declared) &&
                    SymbolEqualityComparer.Default.Equals(declared, target) {
                    target = declared
                }
            }
            let adaptable = this.IsAdaptableWideConstant(argument.Expression, value, target)
            if this.NeedsFoldedIntegerArgumentConversion(argument.Expression, value, target) {
                return this.CoerceOperandTo(value, target, argument.GetLocation())
            }
            let literal = if call is InvocationExpressionSyntax {
                this.ExactIntegerArgumentLiteral(argument.Expression)
            } else {
                nil
            }
            if list == nil || call == nil || (!adaptable && literal == nil) {
                return value
            }
            let model = this.context.SemanticModel
            let selected = this.context.GetSymbolInfo(call).Symbol
            let candidates IEnumerable[ISymbol] = switch call {
                case invocation is InvocationExpressionSyntax: model.GetMemberGroup(invocation.Expression)
                case _ when selected is IMethodSymbol{MethodKind: MethodKind.Constructor} ctor:
                ctor.ContainingType.InstanceConstructors
                case _ when selected is IPropertySymbol:
                this.LookupConstantArgumentIndexers(call, selected.ContainingType)
                default: Enumerable.Empty[ISymbol]()
            }
            let expressions = list.Arguments.Select((arg ArgumentSyntax) -> arg.Expression).ToArray()
            let index = list.Arguments.IndexOf(argument)
            let pinned = if adaptable {
                this.PreserveWideConstantSelection(expressions, index, selected, target, value, candidates, list)
            } else {
                nil
            }
            if call is InvocationExpressionSyntax && this.CanRetypeExactCallLiterals(expressions) {
                if pinned != nil && literal == nil && IsProbeableWideArgument(argument.Expression) {
                    return value
                }
                if literal != nil {
                    for var i = 0; i < expressions.Length; i++ {
                        let source = expressions[i]
                        let probe = IdentifierExpression("unused")
                        if i == index ||
                            !IsProbeableWideArgument(source) ||
                            !this.IsAdaptableWideConstant(source, probe) {
                            continue
                        }
                        let converted = this.context.GetRawCSharpConvertedType(
                            source,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        if this.PreserveWideConstantSelection(
                            expressions,
                            i,
                            selected,
                            converted,
                            probe,
                            candidates,
                            list
                        ) != nil {
                            return literal
                        }
                    }
                }
            }
            return pinned ?? value
        }

        private func NeedsFoldedIntegerArgumentConversion(
            source ExpressionSyntax,
            value GExpression?,
            target ITypeSymbol?
        ) bool -> UnwrapTranslatedValue(value) is BinaryExpression &&
            target != nil &&
            IsIntegerArgumentType(UnwrapNullable(target)) &&
            this.context.GetRawCSharpExpressionType(source, RawRoslynTypeReason.OverloadResolution)?.SpecialType ==
                SpecialType.System_Int32 &&
            !IsGSharpImplicitNumericWidening(
                SpecialType.System_Int32,
                UnwrapNullable(target)?.SpecialType ?? SpecialType.None
            ) &&
            this.context.SemanticModel.GetConstantValue(source).Value is int32 &&
            this.context.SemanticModel.ClassifyConversion(source, target).IsImplicit

        private func IsProbeableWideArgument(source ExpressionSyntax) bool {
            let expression = UnwrapParenthesesAndSuppressions(source) ?? source
            return expression is IdentifierNameSyntax or MemberAccessExpressionSyntax or CastExpressionSyntax ||
                IsFoldableIntegerLiteral(expression)
        }

        private func CanRetypeExactCallLiterals(arguments []ExpressionSyntax) bool ->
        arguments.Any((expression ExpressionSyntax) -> this.ExactIntegerArgumentLiteral(expression) != nil) &&
            arguments.All(
                (expression ExpressionSyntax) -> {
                    let own = this.context.GetRawCSharpExpressionType(
                        expression,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    let target = this.context.GetRawCSharpConvertedType(
                        expression,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    return SymbolEqualityComparer.Default.Equals(own, target) ||
                        expression is DeclarationExpressionSyntax ||
                        this.ExactIntegerArgumentLiteral(expression) != nil
                }
            )

        private func ExactIntegerArgumentLiteral(expression ExpressionSyntax) LiteralExpression? {
            let source = UnwrapParenthesesAndSuppressions(expression) ?? expression
            if !IsFoldableIntegerLiteral(source) {
                return nil
            }
            let own = this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.OverloadResolution)
            let target = this.context.GetRawCSharpConvertedType(expression, RawRoslynTypeReason.OverloadResolution)
            let value = this.context.SemanticModel.GetConstantValue(expression).Value
            if own?.SpecialType == target?.SpecialType || value is not(int32 or uint32 or int64 or uint64) {
                return nil
            }
            let suffix = switch target?.SpecialType {
                case SpecialType.System_Int64: "L"
                case SpecialType.System_UInt32: "u"
                case SpecialType.System_UInt64: "UL"
                default: string.Empty
            }
            return if suffix.Length == 0 {
                nil
            } else {
                LiteralExpression.Int(Convert.ToString(value, CultureInfo.InvariantCulture) + suffix)
            }
        }

        private func LookupConstantArgumentIndexers(call SyntaxNode, fallback INamedTypeSymbol?) IEnumerable[ISymbol] {
            let receiver = switch call {
                case access is ElementAccessExpressionSyntax: access.Expression
                case binding is ElementBindingExpressionSyntax
                    when binding.Parent is ConditionalAccessExpressionSyntax access:
                access.Expression
                default: default(ExpressionSyntax?)
            }
            let type = this.context.GetRawCSharpExpressionType(
                receiver,
                RawRoslynTypeReason.OverloadResolution
            ) as INamedTypeSymbol
            let candidates = List[ISymbol]()
            var owner = type ?? fallback
            if owner != nil && owner.TypeKind == TypeKind.Interface {
                for baseInterface in owner.AllInterfaces {
                    candidates.AddRange(
                        baseInterface.GetMembers().Where((symbol ISymbol) -> symbol is IPropertySymbol{IsIndexer: true})
                    )
                }
            }
            while owner != nil {
                candidates.AddRange(
                    owner.GetMembers().Where((symbol ISymbol) -> symbol is IPropertySymbol{IsIndexer: true})
                )
                owner = owner.BaseType
            }
            return candidates
        }

        private func PreserveWideCollectionAddArgument(
            source ExpressionSyntax,
            value GExpression?,
            target ITypeSymbol?,
            parameter IParameterSymbol
        ) GExpression? {
            if !this.IsAdaptableWideConstant(source, value, target) {
                return value
            }
            let initializer = source.Parent as InitializerExpressionSyntax
            let complex = if initializer?.IsKind(SyntaxKind.ComplexElementInitializerExpression) == true {
                initializer
            } else {
                nil
            }
            let outer = complex?.Parent ?? initializer
            let collection = switch outer?.Parent {
                case creation is BaseObjectCreationExpressionSyntax: cast[ExpressionSyntax](creation)
                case assignment is AssignmentExpressionSyntax: assignment.Left
                default: source.Parent?.Parent as CollectionExpressionSyntax
            }
            let selected = parameter.ContainingSymbol as IMethodSymbol
            let receiver = this.context.GetRawCSharpExpressionType(
                collection,
                RawRoslynTypeReason.OverloadResolution
            ) as INamedTypeSymbol ??
                selected?.ContainingType
            if receiver == nil {
                return value
            }
            let candidates = this
                .context
                .SemanticModel
                .LookupSymbols(source.SpanStart, receiver, "Add", includeReducedExtensionMethods: true)
            let arguments = if complex != nil { complex.Expressions.ToArray() } else { []ExpressionSyntax{source} }
            return this.PreserveWideConstantSelection(
                arguments,
                if complex != nil { complex.Expressions.IndexOf(source) } else { 0 },
                selected,
                target,
                value,
                candidates
            ) ??
                value
        }

        private func BuildExactWideOperatorCall(
            source ExpressionSyntax,
            selected IMethodSymbol,
            left GExpression?,
            right GExpression?
        ) GExpression {
            let owner = this.typeMapper.Map(selected.ContainingType, this.context, source.GetLocation())
            return InvocationExpression(
                MemberAccessExpression(TypeExpression(owner), selected.Name),
                []GExpression{left!!, right!!}
            )
        }

        private func PreserveWideOperatorOperand(
            source ExpressionSyntax,
            other ExpressionSyntax,
            value GExpression?,
            selected IMethodSymbol,
            position int32
        ) GExpression? {
            let target = this.context.GetRawCSharpConvertedType(source, RawRoslynTypeReason.OverloadResolution)
            if !this.IsAdaptableWideConstant(source, value, target) {
                return value
            }
            if !OperatorHasCallableOwner(selected) && target?.IsReferenceType == true && position == 0 {
                return value
            }
            let candidates = selected.ContainingType.GetMembers(selected.Name)
            return this.PreserveWideConstantSelection(
                if position == 0 { []ExpressionSyntax{source, other} } else { []ExpressionSyntax{other, source} },
                position,
                selected,
                target,
                value,
                candidates,
                operatorCall: true
            ) ??
                value
        }

        private func OperatorHasCallableOwner(selected IMethodSymbol) bool ->
        selected.DeclaringSyntaxReferences.IsDefaultOrEmpty ||
            SymbolEqualityComparer.Default.Equals(
                UnwrapNullable(
                    TranslationContext.GetRawCSharpParameterType(
                        selected.Parameters[0],
                        RawRoslynTypeReason.OverloadResolution
                    )
                ),
                selected.ContainingType
            )

        private func IsAdaptableWideConstant(
            source ExpressionSyntax,
            value GExpression?,
            target ITypeSymbol? = nil
        ) bool {
            let value = UnwrapTranslatedValue(value)
            let expression = UnwrapParenthesesAndSuppressions(source)
            let own = this.context.GetRawCSharpExpressionType(source, RawRoslynTypeReason.OverloadResolution)
            if !IsIntegerArgumentType(own) ||
                (
                    own?.SpecialType == SpecialType.System_Int32 &&
                        (
                            target == nil ||
                                target.SpecialType == SpecialType.System_Int32 ||
                                !IsIntegerArgumentType(UnwrapNullable(target)) &&
                                    !(target.IsReferenceType && NullabilityImportAdapter.IsDeclaredNullable(target))
                        )
                ) ||
                this
                    .context
                    .SemanticModel
                    .GetConstantValue(source)
                    .Value is not(int8 or uint8 or int16 or uint16 or char or int64 or uint32 or uint64 or int32) {
                return false
            }
            if value is ConversionExpression && expression is CastExpressionSyntax {
                return true
            }
            if value is CheckedExpression checkedValue && expression is CheckedExpressionSyntax checkedSource {
                return this.IsAdaptableWideConstant(checkedSource.Expression, checkedValue.Inner, target)
            }
            if value is not(
                LiteralExpression{Kind: LiteralKind.Int} or
                    LiteralExpression{Kind: LiteralKind.Char} or
                    IdentifierExpression or
                    MemberAccessExpression or
                    UnaryExpression{Operator: "+" or "-"}
            ) {
                return false
            }
            return true
        }

        private func IsIntegerArgumentType(type ITypeSymbol?) bool -> type?.SpecialType is
        SpecialType.System_SByte or
            SpecialType.System_Byte or
            SpecialType.System_Int16 or
            SpecialType.System_UInt16 or
            SpecialType.System_Char or
            SpecialType.System_Int32 or
            SpecialType.System_UInt32 or
            SpecialType.System_Int64 or
            SpecialType.System_UInt64 or
            SpecialType.System_IntPtr or
            SpecialType.System_UIntPtr

        private func PreserveWideConstantSelection(
            arguments []ExpressionSyntax,
            index int32,
            selected ISymbol?,
            target ITypeSymbol?,
            value GExpression?,
            candidates IEnumerable[ISymbol],
            syntax BaseArgumentListSyntax? = nil,
            operatorCall bool = false
        ) GExpression? {
            if selected == nil || target == nil {
                return nil
            }
            let source = arguments[index]
            let sourceType = this.context.GetRawCSharpExpressionType(source, RawRoslynTypeReason.OverloadResolution)
            if sourceType == nil {
                return nil
            }
            let exactTarget = SymbolEqualityComparer.Default.Equals(sourceType, target)
            let imported = selected.DeclaringSyntaxReferences.IsDefaultOrEmpty
            if exactTarget &&
                !operatorCall &&
                arguments.All(
                    (argument ExpressionSyntax) -> {
                        let own = this.context.GetRawCSharpExpressionType(
                            argument,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        let converted = this.context.GetRawCSharpConvertedType(
                            argument,
                            RawRoslynTypeReason.OverloadResolution
                        )
                        return SymbolEqualityComparer.Default.Equals(own, converted) ||
                            argument is DeclarationExpressionSyntax
                    }
                ) {
                return nil
            }
            let model = this.context.SemanticModel
            let within ISymbol = (model.GetEnclosingSymbol(source.SpanStart)?.ContainingType as ISymbol) ??
                this.context.Compilation.Assembly
            for candidate in candidates {
                if SymbolEqualityComparer.Default.Equals(candidate.OriginalDefinition, selected.OriginalDefinition) ||
                    !this.context.Compilation.IsSymbolAccessibleWithin(candidate, within) {
                    continue
                }
                let parameters = switch candidate {
                    case method is IMethodSymbol: method.Parameters
                    case property is IPropertySymbol: property.Parameters
                    default: default(ImmutableArray[IParameterSymbol])
                }
                if parameters.IsDefaultOrEmpty {
                    continue
                }
                let used = HashSet[int32]()
                var applies = true
                var competesWithExactTarget = operatorCall
                var hasOtherIdentityAdvantage = false
                var narrowsInsteadOfBoxing = false
                for var i = 0; i < arguments.Length; i++ {
                    let arg = arguments[i]
                    let name = syntax?.Arguments[i].NameColon?.Name.Identifier.ValueText
                    let parameter = if name != nil {
                        parameters.FirstOrDefault((p IParameterSymbol) -> p.Name == name)
                    } else if i < parameters.Length || parameters[parameters.Length - 1].IsParams {
                        parameters[Math.Min(i, parameters.Length - 1)]
                    } else {
                        default(IParameterSymbol?)
                    }
                    if parameter == nil || !MatchesWideCandidateRefKind(syntax?.Arguments[i], parameter.RefKind) {
                        applies = false
                        break
                    }
                    if !used.Add(parameter.Ordinal) && !parameter.IsParams {
                        applies = false
                        break
                    }
                    let parameterType = TranslationContext.GetRawCSharpParameterType(
                        parameter,
                        RawRoslynTypeReason.OverloadResolution
                    )
                    if i != index && parameter.RefKind is RefKind.Out or RefKind.Ref {
                        continue
                    }
                    let conversion = model.ClassifyConversion(arg, parameterType)
                    let destination = if parameter.IsParams && name == nil && !conversion.IsImplicit {
                        GetParamsElementType(parameter) ?? parameterType
                    } else {
                        parameterType
                    }
                    let alternativeConversion = if object.ReferenceEquals(destination, parameterType) {
                        conversion
                    } else {
                        model.ClassifyConversion(arg, destination)
                    }
                    let implicitInCSharp = alternativeConversion.IsImplicit
                    let scalar = UnwrapNullable(destination)?.SpecialType ?? SpecialType.None
                    let adapts = !implicitInCSharp &&
                        IsIntegralNumericKind(scalar) &&
                        scalar != SpecialType.System_Char &&
                        (i != index || sourceType.SpecialType != SpecialType.System_Char) &&
                        (i == index || this.IsOtherAdaptableIntegerArgument(arg)) &&
                        this.IntegralConstantFits(arg, scalar)
                    if i == index {
                        let preferredAlternative = adapts &&
                            this.WideConstantPrefersAlternative(destination, scalar, target, imported)
                        narrowsInsteadOfBoxing = imported && adapts && target.IsReferenceType && !preferredAlternative
                        // Imported calls rank boxing ahead of constant-only numeric conversion.
                        let boxesBeforeNarrowing = (imported || operatorCall) &&
                            !exactTarget &&
                            implicitInCSharp &&
                            alternativeConversion.IsBoxing &&
                            IsIntegerArgumentType(target) &&
                            !IsGSharpImplicitNumericWidening(sourceType.SpecialType, target.SpecialType)
                        let nullableTarget = UnwrapNullable(target)
                        let nullableAlternative = UnwrapNullable(destination)
                        let targetIsLifted = !SymbolEqualityComparer.Default.Equals(nullableTarget, target)
                        let alternativeIsLifted = !SymbolEqualityComparer.Default.Equals(
                            nullableAlternative,
                            destination
                        )
                        let competesWithLift = IsIntegerArgumentType(nullableTarget) &&
                            IsIntegerArgumentType(nullableAlternative) &&
                            (
                                targetIsLifted && !alternativeIsLifted && (implicitInCSharp || adapts) ||
                                    alternativeIsLifted &&
                                        !targetIsLifted &&
                                        implicitInCSharp &&
                                        !exactTarget &&
                                        (
                                            !IsGSharpImplicitNumericWidening(
                                                sourceType.SpecialType,
                                                target.SpecialType
                                            ) ||
                                                !imported &&
                                                    IsGSharpImplicitNumericWidening(sourceType.SpecialType, scalar) &&
                                                    this.WideConstantPrefersAlternative(
                                                        destination,
                                                        scalar,
                                                        target,
                                                        imported
                                                    )
                                        )
                            )
                        let variadicBoxing = parameter.IsParams &&
                            target.IsReferenceType &&
                            alternativeConversion.IsBoxing &&
                            NullabilityImportAdapter.IsDeclaredNullable(target) &&
                            !NullabilityImportAdapter.IsDeclaredNullable(destination) &&
                            SymbolEqualityComparer.Default.Equals(target, destination)
                        applies = (adapts && (exactTarget || narrowsInsteadOfBoxing || preferredAlternative)) ||
                            boxesBeforeNarrowing ||
                            competesWithLift ||
                            variadicBoxing
                    } else {
                        let unbound = ContainsUnboundArgumentType(destination)
                        applies = implicitInCSharp || adapts || unbound
                        let chosen = this.context.GetRawCSharpConvertedType(arg, RawRoslynTypeReason.OverloadResolution)
                        let own = this.context.GetRawCSharpExpressionType(arg, RawRoslynTypeReason.OverloadResolution)
                        hasOtherIdentityAdvantage |= SymbolEqualityComparer.Default.Equals(own, destination) &&
                            !SymbolEqualityComparer.Default.Equals(own, chosen)
                        competesWithExactTarget |= unbound ||
                            !SymbolEqualityComparer.Default.Equals(chosen, destination)
                    }
                    if !applies {
                        break
                    }
                }
                if applies &&
                    (!narrowsInsteadOfBoxing || hasOtherIdentityAdvantage) &&
                    (!exactTarget || competesWithExactTarget) &&
                    parameters.All((p IParameterSymbol) -> used.Contains(p.Ordinal) || p.IsOptional || p.IsParams) {
                    // Pin the C# parameter type, not the literal's type: an identity cast still narrows in G#.
                    if target.IsReferenceType {
                        return ConversionExpression(
                            this.typeMapper.Map(target, this.context, source.GetLocation()),
                            value,
                            isCheckedReferenceCast: true
                        )
                    }
                    return if exactTarget {
                        this.PinExactWideConstant(source, value, target)
                    } else {
                        (
                            if sourceType.SpecialType == SpecialType.System_Int32 {
                                this.ExactIntegerArgumentLiteral(source)
                            } else {
                                nil
                            }
                        ) ??
                            this.CoerceOperandTo(value, target, source.GetLocation())
                    }
                }
            }
            return nil
        }

        private func PinExactWideConstant(source ExpressionSyntax, value GExpression?, target ITypeSymbol) GExpression {
            // An identity conversion keeps constant narrowing enabled. Convert from a different integer type.
            if UnwrapTranslatedValue(value) is LiteralExpression &&
                this.IntegralConstantFits(source, SpecialType.System_Int32) {
                let raw = this.context.SemanticModel.GetConstantValue(source).Value
                return this.CoerceOperandTo(
                    LiteralExpression.Int(
                        Convert.ToInt32(raw, CultureInfo.InvariantCulture).ToString(CultureInfo.InvariantCulture)
                    ),
                    target,
                    source.GetLocation()
                )
            }
            // G# can fold nested conversions back to a constant. A zero mask retains the name and prevents narrowing.
            let zero GExpression = switch target.SpecialType {
                case SpecialType.System_Int64: LiteralExpression.Int("0L")
                case SpecialType.System_UInt32: LiteralExpression.Int("0u")
                case SpecialType.System_UInt64: LiteralExpression.Int("0UL")
                default: DefaultValueExpression(this.typeMapper.Map(target, this.context, source.GetLocation()))
            }
            return BinaryExpression(value, "|", zero)
        }

        private func ContainsUnboundArgumentType(type ITypeSymbol?) bool -> switch type {
            case ITypeParameterSymbol: true
            case array is IArrayTypeSymbol: ContainsUnboundArgumentType(array.ElementType)
            case named is INamedTypeSymbol: named.TypeArguments.Any(ContainsUnboundArgumentType)
            default: false
        }

        private func MatchesWideCandidateRefKind(argument ArgumentSyntax?, kind RefKind) bool ->
        switch argument?.RefKindKeyword.Kind() {
            case SyntaxKind.OutKeyword: kind == RefKind.Out
            case SyntaxKind.RefKeyword: kind == RefKind.Ref || kind == RefKind.RefReadOnlyParameter
            case SyntaxKind.InKeyword: kind == RefKind.In || kind == RefKind.RefReadOnlyParameter
            default: kind == RefKind.None || kind == RefKind.In || kind == RefKind.RefReadOnlyParameter
        }

        private func IsOtherAdaptableIntegerArgument(argument ExpressionSyntax) bool {
            let expression = UnwrapParenthesesAndSuppressions(argument) ?? argument
            if IsFoldableIntegerLiteral(expression) {
                return true
            }
            return expression is IdentifierNameSyntax or MemberAccessExpressionSyntax or PrefixUnaryExpressionSyntax &&
                this.context.SemanticModel.GetConstantValue(expression).Value is int8 or
                    uint8 or
                    int16 or
                    uint16 or
                    int32 or
                    uint32 or
                    int64 or
                    uint64
        }

        private func WideConstantPrefersAlternative(
            alternativeType ITypeSymbol,
            alternative SpecialType,
            target ITypeSymbol,
            imported bool
        ) bool {
            if target.IsReferenceType {
                // CLR ranking prefers boxing to integer narrowing, unless the nullable target is more specific.
                let underlying = UnwrapNullable(alternativeType)
                return !imported ||
                    underlying != nil &&
                        !SymbolEqualityComparer.Default.Equals(alternativeType, underlying) &&
                        this.context.Compilation.ClassifyConversion(underlying, target).IsImplicit
            }
            let selected = UnwrapNullable(target)?.SpecialType ?? SpecialType.None
            if (!TryGetNumericKind(target, out _) && !IsIntegerArgumentType(UnwrapNullable(target))) ||
                selected == alternative {
                return false
            }
            if IsGSharpImplicitNumericWidening(alternative, selected) {
                return true
            }
            return switch alternative {
                case SpecialType.System_SByte: selected is SpecialType.System_Byte or
                    SpecialType.System_UInt16 or
                    SpecialType.System_UInt32 or
                    SpecialType.System_UInt64
                case SpecialType.System_Int16: selected is SpecialType.System_UInt16 or
                    SpecialType.System_UInt32 or
                    SpecialType.System_UInt64
                case SpecialType.System_Int32: selected is SpecialType.System_UInt32 or SpecialType.System_UInt64
                case SpecialType.System_Int64: selected == SpecialType.System_UInt64
                default: false
            }
        }
    }
}
