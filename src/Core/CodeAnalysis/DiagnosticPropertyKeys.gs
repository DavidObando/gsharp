// <copyright file="DiagnosticPropertyKeys.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis

/// Defines stable (cref:Diagnostic.Properties) keys for structured binding diagnostic payloads.
shared class DiagnosticPropertyKeys {
    /// Stores the unresolved member, function, or variable name (GS0125, GS0130, GS0158, GS0159).
    const MissingName string = "MissingName"

    /// Stores the zero-based start offset of the receiver expression in source text (GS0158, GS0159, GS0154).
    const ReceiverSpanStart string = "ReceiverSpanStart"

    /// Stores the character length of the receiver expression in source text (GS0158, GS0159, GS0154).
    const ReceiverSpanLength string = "ReceiverSpanLength"

    /// Stores the source-compatible display string of the receiver type (GS0158, GS0159, GS0154).
    const ReceiverType string = "ReceiverType"

    /// Stores the documentation identifier of the receiver type when available (GS0158, GS0159, GS0154).
    const ReceiverTypeId string = "ReceiverTypeId"

    /// Stores the simple name of the target callee function, method, or constructor (GS0154).
    const CalleeName string = "CalleeName"

    /// Stores the formatted display signature of the target callee (GS0154).
    const CalleeDisplay string = "CalleeDisplay"

    /// Stores the documentation identifier of the target callee when available (GS0154).
    const CalleeSymbolId string = "CalleeSymbolId"

    /// Stores newline-separated candidate overload signatures in deterministic order (GS0154).
    const CandidateOverloads string = "CandidateOverloads"

    /// Stores the target parameter name for an argument type mismatch (GS0154).
    const ParameterName string = "ParameterName"

    /// Stores the expected parameter type display string for an argument type mismatch (GS0154).
    const ExpectedType string = "ExpectedType"

    /// Stores the actual argument type display string for an argument type mismatch (GS0154).
    const ActualType string = "ActualType"

    /// Stores the zero-based source offset where name lookup failed (GS0125, GS0130).
    const LookupPosition string = "LookupPosition"

    /// Stores the kind of enclosing lexical scope where name lookup failed (GS0125, GS0130).
    const ScopeKind string = "ScopeKind"

    /// Stores the display name of the enclosing scope symbol or package when available (GS0125, GS0130).
    const EnclosingScope string = "EnclosingScope"

    /// Stores the documentation identifier of the enclosing scope symbol or package when available (GS0125, GS0130).
    const EnclosingScopeId string = "EnclosingScopeId"
}
