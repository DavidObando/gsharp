// <copyright file="NullabilityImportAdapterAnalyzer.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable

/// GSA0009 (ADR-0193 Phase 5): enforces that `Cs2Gs.Translator` routes every
/// Roslyn `NullableAnnotation` read/comparison/mutation and every
/// `ClrNullabilityState` reference through `[NullabilityImportAdapterMember]`
/// members of `Cs2Gs.Translator.NullabilityImportAdapter`, regardless of the
/// enclosing member's return type.
@GSharpDiagnosticAnalyzer
class NullabilityImportAdapterAnalyzer : GSharpDiagnosticAnalyzer {
    private var _supportedDiagnostics ImmutableArray[DiagnosticDescriptor] = ImmutableArray.Create(
        DiagnosticDescriptors.TranslatorNullabilityImportBypass
    )

    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> _supportedDiagnostics

    override func Initialize(context AnalysisContext) {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None)
        context.EnableConcurrentExecution()
        context.RegisterBoundBodyAction(AnalyzeBlock)
        context.RegisterSymbolAction(AnalyzeSymbol, SymbolKind.Function, SymbolKind.Property, SymbolKind.Field)
    }

    shared {
        private const AdapterAttributeName string = "NullabilityImportAdapterMemberAttribute"
        private const AdapterTypeName string = "NullabilityImportAdapter"
        private const TranslatorNamespacePrefix string = "Cs2Gs.Translator"
        private const RoslynNamespace string = "Microsoft.CodeAnalysis"
        private const CoreSymbolsNamespace string = "GSharp.Core.CodeAnalysis.Symbols"
        private const NullableAnnotationTypeName string = "NullableAnnotation"
        private const ClrNullabilityStateTypeName string = "ClrNullabilityState"

        private func AnalyzeBlock(context BoundBodyAnalysisContext) {
            let owner = context.OwningSymbol
            if !IsInTranslator(owner) || IsExemptAdapterMember(owner) {
                return
            }
            for block in context.Bodies {
                for node in block.DescendantsAndSelf() {
                    if node is BoundPropertyReferenceOperationExpression propRef {
                        CheckExpressionType(context, propRef, propRef.Type, "property read")
                    } else if node is BoundFieldAccessExpression fieldRef {
                        CheckExpressionType(context, fieldRef, fieldRef.Type, "field read")
                    } else if node is BoundPropertyPatternField patternField {
                        CheckExpressionType(context, patternField, patternField.Type, "property pattern")
                    } else if node is BoundLiteralExpression literal {
                        CheckExpressionType(context, literal, literal.Type, "enum reference")
                    } else if node is BoundDefaultExpression defaultExpr &&
                        defaultExpr.Syntax is DefaultExpressionSyntax {
                        CheckExpressionType(context, defaultExpr, defaultExpr.Type, "default expression")
                    } else if node is BoundIsExpression isExpr {
                        if isExpr.TypeOperand is {} operand {
                            CheckExpressionType(context, isExpr, operand, "is")
                        }
                    } else if node is BoundAsExpression asExpr {
                        CheckExpressionType(context, asExpr, asExpr.TargetType, "as")
                    } else if node is BoundTypePattern typePattern {
                        CheckExpressionType(context, typePattern, typePattern.TargetType, "pattern")
                    } else if node is BoundConversionExpression conversion && IsExplicitCast(conversion) {
                        CheckExpressionType(context, conversion, conversion.Type, "cast")
                    } else if node is BoundTypeOfExpression typeOfExpr {
                        CheckExpressionType(context, typeOfExpr, typeOfExpr.OperandType, "typeof")
                    } else if node is BoundCallOperationExpression call {
                        if IsWithNullableAnnotationCall(call) {
                            ReportBody(context, call, NullableAnnotationTypeName, "WithNullableAnnotation call")
                        } else {
                            CheckTypeArguments(context, call)
                        }
                    } else if node is BoundVariableDeclaration varDecl {
                        // Only flag explicit declarations whose initializer does not already
                        // carry the offending type (or when there is no initializer).
                        if varDecl.Initializer == nil {
                            CheckExpressionType(context, varDecl, varDecl.Variable.Type, "local declaration")
                        }
                    }
                }
            }
        }

        private func AnalyzeSymbol(context SymbolAnalysisContext) {
            let symbol = context.Symbol
            if !IsInTranslator(symbol) || IsExemptAdapterMember(symbol) {
                return
            }
            switch symbol {
                case funcSym is FunctionSymbol {
                    let location = funcSym.Declaration?.Location ?? default(TextLocation)
                    CheckSymbolType(context, location, funcSym.Type, "return type")
                    for param in funcSym.Parameters {
                        CheckSymbolType(context, location, param.Type, "parameter")
                    }
                }
                case propSym is PropertySymbol {
                    let location = propSym.Declaration?.Location ?? default(TextLocation)
                    CheckSymbolType(context, location, propSym.Type, "property type")
                }
                case fieldSym is FieldSymbol {
                    let location = fieldSym.Declaration?.Location ?? default(TextLocation)
                    CheckSymbolType(context, location, fieldSym.Type, "field type")
                }
            }
        }

        private func CheckTypeArguments(context BoundBodyAnalysisContext, call BoundCallOperationExpression) {
            if call is BoundCallExpression userCall {
                if !userCall.MethodTypeArguments.IsDefaultOrEmpty {
                    for arg in userCall.MethodTypeArguments {
                        CheckExpressionType(context, call, arg, "type argument")
                    }
                }
            } else if call is BoundUserInstanceCallExpression instCall {
                if !instCall.MethodTypeArguments.IsDefaultOrEmpty {
                    for arg in instCall.MethodTypeArguments {
                        CheckExpressionType(context, call, arg, "type argument")
                    }
                }
            } else if call is BoundImportedCallExpression importedCall {
                if !importedCall.TypeArgumentSymbols.IsDefaultOrEmpty {
                    for arg in importedCall.TypeArgumentSymbols {
                        if arg != nil {
                            CheckExpressionType(context, call, arg, "type argument")
                        }
                    }
                }
            } else if call is BoundImportedInstanceCallExpression importedInstCall {
                if !importedInstCall.TypeArgumentSymbols.IsDefaultOrEmpty {
                    for arg in importedInstCall.TypeArgumentSymbols {
                        if arg != nil {
                            CheckExpressionType(context, call, arg, "type argument")
                        }
                    }
                }
            } else if call is BoundConstrainedStaticCallExpression constrainedCall {
                if !constrainedCall.TypeArgumentSymbols.IsDefaultOrEmpty {
                    for arg in constrainedCall.TypeArgumentSymbols {
                        if arg != nil {
                            CheckExpressionType(context, call, arg, "type argument")
                        }
                    }
                }
            }
        }

        private func IsWithNullableAnnotationCall(call BoundCallOperationExpression) bool {
            let target = call.CalledFunction
            if target.Name != "WithNullableAnnotation" {
                return false
            }
            let owner = target.ContainingType
            if owner == nil {
                return false
            }
            let ns string? = owner.ContainingNamespace ?? owner.ClrType?.Namespace
            return ns == RoslynNamespace
        }

        private func CheckExpressionType(
            context BoundBodyAnalysisContext,
            node BoundNode,
            type TypeSymbol?,
            form string
        ) {
            if TryGetForbiddenTypeName(type) is {} forbiddenName {
                ReportBody(context, node, forbiddenName, form)
            }
        }

        private func ReportBody(context BoundBodyAnalysisContext, node BoundNode, forbiddenName string, form string) {
            let location = node.Syntax?.Location ?? default(TextLocation)
            context.ReportDiagnostic(
                Diagnostic.Create(
                    DiagnosticDescriptors.TranslatorNullabilityImportBypass,
                    location,
                    BuildMessage(forbiddenName, form)
                )
            )
        }

        private func CheckSymbolType(
            context SymbolAnalysisContext,
            location TextLocation,
            type TypeSymbol?,
            form string
        ) {
            if TryGetForbiddenTypeName(type) is {} forbiddenName {
                context.ReportDiagnostic(
                    Diagnostic.Create(
                        DiagnosticDescriptors.TranslatorNullabilityImportBypass,
                        location,
                        BuildMessage(forbiddenName, form)
                    )
                )
            }
        }

        private func BuildMessage(forbiddenName string, form string) string ->
        "Do not use '$forbiddenName' directly via $form in Cs2Gs.Translator; route nullability spelling and queries through NullabilityImportAdapter"

        private func IsExplicitCast(conversion BoundConversionExpression) bool {
            if conversion.Syntax is CallExpressionSyntax call {
                return call.ConversionTypeClause != nil ||
                    (call.Identifier.ValueText == "cast" && call.TypeArgumentList != nil)
            }
            return false
        }

        private func TryGetForbiddenTypeName(type TypeSymbol?) string? {
            if type == nil {
                return nil
            }
            var current TypeSymbol? = type
            while true {
                if current is NullableTypeSymbol nullable {
                    current = nullable.UnderlyingType
                    continue
                }
                if current is PlatformTypeSymbol platform {
                    current = platform.UnderlyingType
                    continue
                }
                if current is NullabilityAnnotatedTypeSymbol annotated {
                    current = annotated.BaseType
                    continue
                }
                if current is ByRefTypeSymbol byRef {
                    current = byRef.PointeeType
                    continue
                }
                if current is ArrayTypeSymbol array {
                    current = array.ElementType
                    continue
                }
                break
            }
            if current == nil {
                return nil
            }
            let name = current.Name
            let ns string? = current.ContainingNamespace ?? current.ClrType?.Namespace
            let shortName = current.ClrType?.Name ?? name
            if (shortName == NullableAnnotationTypeName && ns == RoslynNamespace) ||
                name == RoslynNamespace +
                "." +
                NullableAnnotationTypeName {
                return NullableAnnotationTypeName
            }
            if (shortName == ClrNullabilityStateTypeName && ns == CoreSymbolsNamespace) ||
                name == CoreSymbolsNamespace +
                "." +
                ClrNullabilityStateTypeName {
                return ClrNullabilityStateTypeName
            }
            if current is TupleTypeSymbol tuple {
                for elem in tuple.ElementTypes {
                    if TryGetForbiddenTypeName(elem) is {} found {
                        return found
                    }
                }
                return nil
            }
            let typeArgs = current.ConstructedTypeArguments
            if !typeArgs.IsDefaultOrEmpty {
                for arg in typeArgs {
                    if TryGetForbiddenTypeName(arg) is {} found {
                        return found
                    }
                }
            } else if current.ClrType is {} clr && clr.IsGenericType {
                for clrArg in clr.GetGenericArguments() {
                    if TryGetForbiddenClrTypeName(clrArg) is {} found {
                        return found
                    }
                }
            }
            return nil
        }

        private func TryGetForbiddenClrTypeName(clr Type) string? {
            if clr.Name == NullableAnnotationTypeName && clr.Namespace == RoslynNamespace {
                return NullableAnnotationTypeName
            }
            if clr.Name == ClrNullabilityStateTypeName && clr.Namespace == CoreSymbolsNamespace {
                return ClrNullabilityStateTypeName
            }
            if clr.HasElementType && clr.GetElementType() is {} elem {
                if TryGetForbiddenClrTypeName(elem) is {} found {
                    return found
                }
            }
            if clr.IsGenericType {
                for arg in clr.GetGenericArguments() {
                    if TryGetForbiddenClrTypeName(arg) is {} found {
                        return found
                    }
                }
            }
            return nil
        }

        private func IsInTranslator(symbol Symbol?) bool {
            let ns string? = symbol?.ContainingNamespace
            return ns != nil &&
                (
                ns == TranslatorNamespacePrefix || ns.StartsWith(
                    TranslatorNamespacePrefix + ".",
                    StringComparison.Ordinal
                )
            )
        }

        private func IsExemptAdapterMember(member Symbol) bool {
            if !IsDirectAdapterMember(member) {
                return false
            }
            if HasAdapterMemberAttribute(member) {
                return true
            }
            return member is FunctionSymbol accessor &&
                accessor.AssociatedSymbol != nil &&
                HasAdapterMemberAttribute(accessor.AssociatedSymbol!!)
        }

        private func IsDirectAdapterMember(member Symbol) bool {
            let owner = member.ContainingType
            return owner is StructSymbol s &&
                s.ContainingNamespace == TranslatorNamespacePrefix &&
                s.Name == AdapterTypeName
        }

        private func HasAdapterMemberAttribute(symbol Symbol) bool {
            for attribute in symbol.GetAttributes() {
                if attribute.AttributeClass?.Name == AdapterAttributeName {
                    return true
                }
            }
            return false
        }
    }
}
