// <copyright file="UnsafeAccessorBinder.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax

/// Recognises body-less functions whose implementation the runtime supplies
/// through (cref:System.Runtime.CompilerServices.UnsafeAccessorAttribute) (ADR-0248).
internal shared class UnsafeAccessorBinder {
    /// Marks a valid `@UnsafeAccessor` declaration as an extern function.
    /// @returns `true` when the function carries the runtime attribute.
    internal func TryMarkUnsafeAccessor(
        function FunctionSymbol,
        syntax FunctionDeclarationSyntax,
        diagnostics DiagnosticBag,
        isInterfaceMember bool = false
    ) bool {
        if KnownAttributes.FindUnsafeAccessor(function.Attributes) == nil {
            return false
        }

        var isValid = true
        let location = syntax.Identifier.Location
        if syntax.Body != nil {
            diagnostics.ReportDllImportInvalidFunctionShape(
                location,
                "UnsafeAccessor",
                function.Name,
                "must not have a body"
            )
            isValid = false
        }
        if !syntax.HasSemicolonBody {
            diagnostics.ReportDllImportInvalidFunctionShape(
                location,
                "UnsafeAccessor",
                function.Name,
                "must use a ';' body marker"
            )
            isValid = false
        }
        if function.IsInstanceMethod && !isInterfaceMember {
            diagnostics.ReportDllImportInvalidFunctionShape(location, "UnsafeAccessor", function.Name, "must be static")
            isValid = false
        }
        if function.IsAsyncOrSuspending {
            diagnostics.ReportDllImportInvalidFunctionShape(
                location,
                "UnsafeAccessor",
                function.Name,
                "must not be async or suspending"
            )
            isValid = false
        }
        if isInterfaceMember {
            diagnostics.ReportDllImportInvalidFunctionShape(
                location,
                "UnsafeAccessor",
                function.Name,
                "is not supported on interface members"
            )
            isValid = false
        }
        if KnownAttributes.FindDllImport(function.Attributes) != nil ||
            KnownAttributes.FindLibraryImport(function.Attributes) != nil {
            diagnostics.ReportDllImportInvalidFunctionShape(
                location,
                "UnsafeAccessor",
                function.Name,
                "cannot be combined with '@DllImport' or '@LibraryImport'"
            )
            isValid = false
        }
        if isValid {
            function.IsUnsafeAccessor = true
        }
        return true
    }
}
