// <copyright file="NullabilityRepresentationAnalyzer.gs" company="GSharp">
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

/// GSA0008 (ADR-0193 §3): the consumer query guard. Reports any operation or
/// generic constraint in `GSharp.Core` that tests for, casts to, matches, or
/// names `NullableTypeSymbol`, `PlatformTypeSymbol`, or
/// `NullabilityAnnotatedTypeSymbol` directly outside members marked with
/// `[NullabilityRepresentation]` or inside those three wrapper classes
/// themselves.
@GSharpDiagnosticAnalyzer
class NullabilityRepresentationAnalyzer : GSharpDiagnosticAnalyzer {
    private var _supportedDiagnostics ImmutableArray[DiagnosticDescriptor] = ImmutableArray.Create(
        DiagnosticDescriptors.NullabilityRepresentationBypass
    )

    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> _supportedDiagnostics

    override func Initialize(context AnalysisContext) {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None)
        context.EnableConcurrentExecution()
        context.RegisterBoundBodyAction(AnalyzeBlock)
        context.RegisterSymbolAction(AnalyzeSymbol, SymbolKind.Type, SymbolKind.Function)
    }

    shared {
        private const RepresentationAttributeName string = "NullabilityRepresentationAttribute"
        private const CoreNamespacePrefix string = "GSharp.Core"
        private const SymbolsNamespace string = "GSharp.Core.CodeAnalysis.Symbols"

        private func AnalyzeBlock(context BoundBodyAnalysisContext) {
            let owner = context.OwningSymbol
            if !IsInCore(owner) || IsExemptMember(owner) {
                return
            }
            for block in context.Bodies {
                for node in block.DescendantsAndSelf() {
                    if node is BoundIsExpression isExpr {
                        if isExpr.TypeOperand is {} operand {
                            CheckType(context, isExpr, operand, "is")
                        }
                    } else if node is BoundTypePattern typePattern {
                        CheckType(context, typePattern, typePattern.TargetType, "pattern")
                    } else if node is BoundAsExpression asExpr {
                        CheckType(context, asExpr, asExpr.TargetType, "as")
                    } else if node is BoundConversionExpression conversion && IsExplicitCast(conversion) {
                        CheckType(context, conversion, conversion.Type, "cast")
                    } else if node is BoundTypeOfExpression typeOfExpr {
                        CheckType(context, typeOfExpr, typeOfExpr.OperandType, "typeof")
                    } else if node is BoundCallExpression call {
                        CheckTypeArguments(context, call, call.MethodTypeArguments)
                    } else if node is BoundUserInstanceCallExpression userCall {
                        CheckTypeArguments(context, userCall, userCall.MethodTypeArguments)
                    } else if node is BoundImportedCallExpression importedCall {
                        CheckNullableTypeArguments(context, importedCall, importedCall.TypeArgumentSymbols)
                    } else if node is BoundImportedInstanceCallExpression importedInstCall {
                        CheckNullableTypeArguments(context, importedInstCall, importedInstCall.TypeArgumentSymbols)
                    } else if node is BoundConstrainedStaticCallExpression constrainedCall {
                        CheckNullableTypeArguments(context, constrainedCall, constrainedCall.TypeArgumentSymbols)
                    }
                }
            }
        }

        private func AnalyzeSymbol(context SymbolAnalysisContext) {
            let symbol = context.Symbol
            if !IsInCore(symbol) || IsExemptMember(symbol) {
                return
            }
            var typeParameters ImmutableArray[TypeParameterSymbol] = ImmutableArray[TypeParameterSymbol].Empty
            var location TextLocation = default(TextLocation)
            switch symbol {
                case s is StructSymbol {
                    typeParameters = s.TypeParameters
                    location = s.Declaration?.Location ?? default(TextLocation)
                }
                case i is InterfaceSymbol {
                    typeParameters = i.TypeParameters
                    location = i.Declaration?.Location ?? default(TextLocation)
                }
                case d is DelegateTypeSymbol {
                    typeParameters = d.TypeParameters
                    location = d.Declaration?.Location ?? default(TextLocation)
                }
                case f is FunctionSymbol {
                    typeParameters = f.TypeParameters
                    location = f.Declaration?.Location ?? default(TextLocation)
                }
            }
            if typeParameters.IsDefaultOrEmpty {
                return
            }
            for tp in typeParameters {
                CheckConstraint(context, location, tp.ClassConstraint)
                CheckConstraint(context, location, tp.InterfaceConstraint)
                CheckConstraint(context, location, tp.ClrInterfaceConstraint)
            }
        }

        private func CheckConstraint(context SymbolAnalysisContext, location TextLocation, constraint TypeSymbol?) {
            if TryGetWrapperTypeName(constraint) is {} wrapperName {
                context.ReportDiagnostic(
                    Diagnostic.Create(
                        DiagnosticDescriptors.NullabilityRepresentationBypass,
                        location,
                        BuildMessage(wrapperName, "constraint")
                    )
                )
            }
        }

        private func CheckTypeArguments(
            context BoundBodyAnalysisContext,
            node BoundNode,
            typeArguments ImmutableArray[TypeSymbol]
        ) {
            if typeArguments.IsDefaultOrEmpty {
                return
            }
            for arg in typeArguments {
                CheckType(context, node, arg, "type argument")
            }
        }

        private func CheckNullableTypeArguments(
            context BoundBodyAnalysisContext,
            node BoundNode,
            typeArguments ImmutableArray[TypeSymbol?]
        ) {
            if typeArguments.IsDefaultOrEmpty {
                return
            }
            for arg in typeArguments {
                if arg != nil {
                    CheckType(context, node, arg, "type argument")
                }
            }
        }

        private func CheckType(context BoundBodyAnalysisContext, node BoundNode, type TypeSymbol?, form string) {
            if TryGetWrapperTypeName(type) is {} wrapperName {
                let location = node.Syntax?.Location ?? default(TextLocation)
                context.ReportDiagnostic(
                    Diagnostic.Create(
                        DiagnosticDescriptors.NullabilityRepresentationBypass,
                        location,
                        BuildMessage(wrapperName, form)
                    )
                )
            }
        }

        private func BuildMessage(wrapperName string, form string) string {
            let suggestion = switch wrapperName {
                case "NullableTypeSymbol": "ReferenceNullability, IsStatedNullable, AdmitsNil, TryGetValueNullableUnderlying, or StripReferenceNullability"
                case "PlatformTypeSymbol": "ReferenceNullability, AdmitsNil, StripReferenceNullability, or JoinReferenceNullability"
                default: "ReferenceNullability, GetElementPositions, or StripReferenceNullability"
            }
            return "Do not inspect '$wrapperName' directly via $form; query TypeSymbol ($suggestion) or mark a representation member with [NullabilityRepresentation]"
        }

        private func IsExplicitCast(conversion BoundConversionExpression) bool {
            if conversion.Syntax is CallExpressionSyntax call {
                return call.ConversionTypeClause != nil ||
                    (call.Identifier.ValueText == "cast" && call.TypeArgumentList != nil)
            }
            return false
        }

        private func TryGetWrapperTypeName(type TypeSymbol?) string? {
            var current = type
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
                break
            }
            if current == nil {
                return nil
            }
            let ns string? = current.ContainingNamespace
            let name = current.Name
            let shortName = if ns != nil &&
                name.Length > ns.Length +
                1 &&
                name.StartsWith(ns, StringComparison.Ordinal) &&
                name[ns.Length] == '.' {
                name.Substring(ns.Length + 1)
            } else {
                name
            }
            if shortName != "NullableTypeSymbol" &&
                shortName != "PlatformTypeSymbol" &&
                shortName != "NullabilityAnnotatedTypeSymbol" {
                return nil
            }
            if ns == SymbolsNamespace {
                return shortName
            }
            return nil
        }

        private func IsInCore(symbol Symbol?) bool {
            let ns string? = symbol?.ContainingNamespace
            return ns != nil &&
                (ns == CoreNamespacePrefix || ns.StartsWith(CoreNamespacePrefix + ".", StringComparison.Ordinal))
        }

        private func IsExemptMember(member Symbol) bool {
            if IsInsideWrapperClass(member) || HasRepresentationAttribute(member) {
                return true
            }
            return member is FunctionSymbol accessor &&
                accessor.AssociatedSymbol != nil &&
                HasRepresentationAttribute(accessor.AssociatedSymbol!!)
        }

        private func IsInsideWrapperClass(symbol Symbol) bool {
            var current Symbol? = symbol
            while current != nil {
                if current is StructSymbol s &&
                    s.ContainingNamespace == SymbolsNamespace &&
                    (
                        s.Name == "NullableTypeSymbol" ||
                            s.Name == "PlatformTypeSymbol" ||
                            s.Name == "NullabilityAnnotatedTypeSymbol"
                    ) {
                    return true
                }
                current = current.ContainingType
            }
            return false
        }

        private func HasRepresentationAttribute(symbol Symbol) bool {
            for attribute in symbol.GetAttributes() {
                if attribute.AttributeClass?.Name == RepresentationAttributeName {
                    return true
                }
            }
            return false
        }
    }
}
