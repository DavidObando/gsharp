// <copyright file="FactMethodMustNotHaveParametersAnalyzer.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Analyzers.Xunit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Symbols
import System.Collections.Immutable

/// xUnit1001 (issue #6714, ADR-0239 slice 3): a G# port of xunit.analyzers'
/// `FactMethodMustNotHaveParameters`. It reports a function that has parameters and is annotated
/// with exactly `Xunit.FactAttribute`; derived attributes such as `Xunit.TheoryAttribute` do not match.
/// The attribute is matched by its full name, so xUnit v2 (`xunit.core`) and v3 (`xunit.v3.core`)
/// behave the same, as upstream does.
@GSharpDiagnosticAnalyzer
class FactMethodMustNotHaveParametersAnalyzer : GSharpDiagnosticAnalyzer {
    shared {
        let Rule DiagnosticDescriptor = DiagnosticDescriptor(
            "xUnit1001",
            "Fact methods cannot have parameters",
            "Fact methods cannot have parameters. Remove the parameters from the method or convert it into a Theory.",
            "Usage",
            DiagnosticSeverity.Error,
            isEnabledByDefault: true,
            helpLinkUri: "https://xunit.net/xunit.analyzers/rules/xUnit1001"
        )

        private const FactAttributeName string = "global::Xunit.FactAttribute"
    }

    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> ImmutableArray.Create(Rule)

    override func Initialize(context AnalysisContext) {
        // Upstream's XunitDiagnosticAnalyzer also analyzes and reports in generated code.
        context.ConfigureGeneratedCodeAnalysis(
            GeneratedCodeAnalysisFlags.Analyze | GeneratedCodeAnalysisFlags.ReportDiagnostics
        )
        context.RegisterSymbolAction(
            (symbolContext SymbolAnalysisContext) -> {
                if symbolContext.Symbol is FunctionSymbol function &&
                    function.Parameters.Length > 0 &&
                    function.Declaration is {} declaration {
                    for attribute in function.Attributes {
                        if attribute.AttributeType.ToDisplayString(DisplayFormat.FullyQualified) == FactAttributeName {
                            symbolContext.ReportDiagnostic(Diagnostic.Create(Rule, declaration.Identifier.Location))
                            return
                        }
                    }
                }
            },
            SymbolKind.Function
        )
    }
}
