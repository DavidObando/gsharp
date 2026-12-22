// <copyright file="GeneratorHostDiagnostic.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.GeneratorHost

import GSharp.Core.CodeAnalysis.Text
import Microsoft.CodeAnalysis

/// A diagnostic the generator host itself reports (not a generator's), with
/// the user-source location it concerns.
class GeneratorHostDiagnostic {
    /// Initializes a new instance of the (cref:GeneratorHostDiagnostic) class.
    /// @param id The diagnostic id.
    /// @param message The message.
    /// @param location The G# source location.
    /// @param severity The severity; errors unless stated.
    init(id string, message string, location TextLocation, severity DiagnosticSeverity = DiagnosticSeverity.Error) {
        Id = id
        Message = message
        Location = location
        Severity = severity
    }

    /// Gets the severity.
    prop Severity DiagnosticSeverity {
        get;
    }

    /// Gets the diagnostic id.
    prop Id string {
        get;
    }

    /// Gets the message.
    prop Message string {
        get;
    }

    /// Gets the G# source location.
    prop Location TextLocation {
        get;
    }
}
