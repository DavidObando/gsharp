// <copyright file="CompilationWithAnalyzersOptions.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Analyzers

import GSharp.Core.CodeAnalysis

/// Options controlling a (cref:CompilationWithAnalyzers) analysis run (issue #6277).
class CompilationWithAnalyzersOptions {
    /// Initializes a new instance of the (cref:CompilationWithAnalyzersOptions) class.
    /// @param analyzerOptions Optional driver options such as a per-analyzer time budget.
    /// @param severityOptions Optional build-equivalent severity configuration; `null` uses defaults.
    init(analyzerOptions AnalyzerOptions? = nil, severityOptions DiagnosticSeverityOptions? = nil) {
        AnalyzerOptions = if analyzerOptions == nil {
            default(AnalyzerOptions?)
        } else {
            AnalyzerOptions{TimeBudgetMilliseconds: analyzerOptions.TimeBudgetMilliseconds}
        }
        SeverityOptions = severityOptions ?? DiagnosticSeverityOptions.Default
    }

    /// Gets the driver options, or `null` for driver defaults.
    prop AnalyzerOptions AnalyzerOptions? {
        get;
    }

    /// Gets the severity configuration applied to compiler and analyzer diagnostics.
    prop SeverityOptions DiagnosticSeverityOptions {
        get;
    }

    shared {
        /// Gets the default analysis options.
        let Default CompilationWithAnalyzersOptions = CompilationWithAnalyzersOptions()
    }
}
