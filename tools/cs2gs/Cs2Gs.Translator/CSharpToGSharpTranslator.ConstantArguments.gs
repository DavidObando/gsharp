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
            if list == nil || call == nil || !this.IsAdaptableWideConstant(argument.Expression, value) {
                return value
            }
            let model = this.context.SemanticModel
            let selected = this.context.GetSymbolInfo(call).Symbol
            let target = this.context.GetRawCSharpConvertedType(
                argument.Expression,
                RawRoslynTypeReason.OverloadResolution
            )
            let candidates IEnumerable[ISymbol] = switch call {
                case invocation is InvocationExpressionSyntax: model.GetMemberGroup(invocation.Expression)
                case _ when selected is IMethodSymbol{MethodKind: MethodKind.Constructor} ctor:
                ctor.ContainingType.InstanceConstructors
                case _ when selected is IPropertySymbol:
                this.LookupConstantArgumentIndexers(call, selected.ContainingType)
                default: Enumerable.Empty[ISymbol]()
            }
            return this.PreserveWideConstantSelection(
                list.Arguments.Select((arg ArgumentSyntax) -> arg.Expression).ToArray(),
                list.Arguments.IndexOf(argument),
                selected,
                target,
                value,
                candidates,
                list
            ) ??
                value
        }

        private func LookupConstantArgumentIndexers(call SyntaxNode, fallback INamedTypeSymbol?) IEnumerable[ISymbol] {
            let receiver = switch call {
                case access is ElementAccessExpressionSyntax: access.Expression
                case binding is ElementBindingExpressionSyntax when binding.Parent is ConditionalAccessExpressionSyntax access:
                access.Expression
                default: default(ExpressionSyntax?)
            }
            let type = this.context.GetRawCSharpExpressionType(
                receiver,
                RawRoslynTypeReason.OverloadResolution
            ) as INamedTypeSymbol
            let candidates = List[ISymbol]()
            var owner = type ?? fallback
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
            if !this.IsAdaptableWideConstant(source, value) ||
                source.Parent is not InitializerExpressionSyntax initializer {
                return value
            }
            let complex = initializer.IsKind(SyntaxKind.ComplexElementInitializerExpression)
            let outer = if complex { initializer.Parent } else { initializer }
            let collection = switch outer?.Parent {
                case creation is BaseObjectCreationExpressionSyntax: cast[ExpressionSyntax](creation)
                case assignment is AssignmentExpressionSyntax: assignment.Left
                default: default(ExpressionSyntax?)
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
            let arguments = if complex { initializer.Expressions.ToArray() } else { []ExpressionSyntax{source} }
            return this.PreserveWideConstantSelection(
                arguments,
                if complex { initializer.Expressions.IndexOf(source) } else { 0 },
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
            if !this.IsAdaptableWideConstant(source, value) {
                return value
            }
            let target = this.context.GetRawCSharpConvertedType(source, RawRoslynTypeReason.OverloadResolution)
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

        private func IsAdaptableWideConstant(source ExpressionSyntax, value GExpression?) bool {
            let value = UnwrapTranslatedValue(value)
            let expression = UnwrapParenthesesAndSuppressions(source)
            if value is ConversionExpression converted &&
                expression is CastExpressionSyntax conversion &&
                this.context.SemanticModel.GetConversion(conversion.Expression).IsIdentity {
                return this.IsAdaptableWideConstant(conversion.Expression, converted.Operand)
            }
            if value is CheckedExpression checkedValue && expression is CheckedExpressionSyntax checkedSource {
                return this.IsAdaptableWideConstant(checkedSource.Expression, checkedValue.Inner)
            }
            if value is not(
                LiteralExpression{Kind: LiteralKind.Int} or
                    IdentifierExpression or
                    MemberAccessExpression or
                    UnaryExpression{Operator: "+" or "-"}
            ) {
                return false
            }
            return this.context.SemanticModel.GetConstantValue(source).Value is int64 or uint32 or uint64
        }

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
            if sourceType == nil || (!operatorCall && SymbolEqualityComparer.Default.Equals(sourceType, target)) {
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
                    if parameter == nil || parameter.RefKind != RefKind.None {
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
                    let conversion = model.ClassifyConversion(arg, parameterType)
                    let destination = if parameter.IsParams && name == nil && !conversion.IsImplicit {
                        GetParamsElementType(parameter) ?? parameterType
                    } else {
                        parameterType
                    }
                    let implicitInCSharp = if object.ReferenceEquals(destination, parameterType) {
                        conversion.IsImplicit
                    } else {
                        model.ClassifyConversion(arg, destination).IsImplicit
                    }
                    let scalar = UnwrapNullable(destination)?.SpecialType ?? SpecialType.None
                    let adapts = !implicitInCSharp &&
                        IsIntegralNumericKind(scalar) &&
                        scalar != SpecialType.System_Char &&
                        (i == index || this.IsOtherAdaptableIntegerArgument(arg)) &&
                        this.IntegralConstantFits(arg, scalar)
                    if i == index {
                        applies = adapts &&
                            this.WideConstantPrefersAlternative(
                                destination,
                                scalar,
                                target,
                                imported: selected.DeclaringSyntaxReferences.IsDefaultOrEmpty
                            )
                    } else {
                        applies = implicitInCSharp || adapts || destination is ITypeParameterSymbol
                    }
                    if !applies {
                        break
                    }
                }
                if applies &&
                    parameters.All((p IParameterSymbol) -> used.Contains(p.Ordinal) || p.IsOptional || p.IsParams) {
                    // Pin the C# parameter type, not the literal's type: an identity cast still narrows in G#.
                    if target.IsReferenceType {
                        return ConversionExpression(
                            this.typeMapper.Map(target, this.context, source.GetLocation()),
                            value,
                            isCheckedReferenceCast: true
                        )
                    }
                    return this.CoerceOperandTo(value, target, source.GetLocation())
                }
            }
            return nil
        }

        private func IsOtherAdaptableIntegerArgument(argument ExpressionSyntax) bool {
            let expression = UnwrapParenthesesAndSuppressions(argument) ?? argument
            if IsFoldableIntegerLiteral(expression) {
                return true
            }
            return expression is IdentifierNameSyntax or
                MemberAccessExpressionSyntax or
                PrefixUnaryExpressionSyntax &&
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
            if !TryGetNumericKind(target, out var selected) || selected == alternative {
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
