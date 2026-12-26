// <copyright file="MarkAttributesWithAttributeUsageAnalyzer.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Analyzers.NetAnalyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Symbols
import System.Collections.Immutable

/// CA1018 (issue #6715, ADR-0239 slice 4): a G# port of the .NET analyzers'
/// `MarkAttributesWithAttributeUsageAnalyzer`. It reports a non-abstract class whose immediate base
/// class is `System.Attribute` and that has no `System.AttributeUsageAttribute` of its own. As
/// upstream does, a class that derives from another attribute class is not reported, and generated
/// (`.g.gs`) code is not analyzed, which is the driver default.
@GSharpDiagnosticAnalyzer
class MarkAttributesWithAttributeUsageAnalyzer : GSharpDiagnosticAnalyzer {
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor(
            "CA1018",
            "Mark attributes with AttributeUsageAttribute",
            "Specify AttributeUsage on {0}",
            "Design",
            DiagnosticSeverity.Info,
            isEnabledByDefault: true,
            helpLinkUri: "https://learn.microsoft.com/dotnet/fundamentals/code-analysis/quality-rules/ca1018"
        )

        private const AttributeName string = "global::System.Attribute"
        private const AttributeUsageName string = "global::System.AttributeUsageAttribute"
    }

    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

    override func Initialize(context AnalysisContext) {
        context.RegisterSymbolAction(
            (symbolContext SymbolAnalysisContext) -> {
                if symbolContext.Symbol is StructSymbol type &&
                    type.IsClass &&
                    !type.IsAbstract &&
                    type.Declaration is {} declaration &&
                    type.BaseType?.ToDisplayString(DisplayFormat.FullyQualified) == AttributeName {
                    for attribute in type.Attributes {
                        if attribute.AttributeType.ToDisplayString(DisplayFormat.FullyQualified) == AttributeUsageName {
                            return
                        }
                    }
                    symbolContext.ReportDiagnostic(Diagnostic.Create(Rule, declaration.Identifier.Location, type.Name))
                }
            },
            SymbolKind.Type
        )
    }
}
