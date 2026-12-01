// <copyright file="ReportDiagnostic.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis

/// Controls how a diagnostic is reported after severity configuration (issue #6277).
enum ReportDiagnostic {
    /// Uses the diagnostic's default severity.
    Default,
    /// Reports the diagnostic as an error.
    Error,
    /// Reports the diagnostic as a warning.
    Warn,
    /// Reports the diagnostic as an informational message.
    Info,
    /// Keeps the diagnostic as hidden.
    Hidden,
    /// Suppresses the diagnostic.
    Suppress
}
