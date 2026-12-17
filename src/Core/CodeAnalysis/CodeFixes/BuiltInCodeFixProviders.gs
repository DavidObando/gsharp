// <copyright file="BuiltInCodeFixProviders.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.CodeFixes

import GSharp.Core.CodeAnalysis.CodeFixes.BuiltIn
import System.Collections.Immutable

/// The built-in providers for compiler diagnostics, in registry order (ADR-0227 D2, D8).
internal shared class BuiltInCodeFixProviders {
    /// Creates the built-in providers.
    /// @returns The providers, in source order.
    func Create() ImmutableArray[GSharpCodeFixProvider] -> ImmutableArray.Create[GSharpCodeFixProvider](
        DropNewCodeFixProvider(),
        LetToVarCodeFixProvider(),
        LogicalWordCodeFixProvider(),
        NullConditionalAccessCodeFixProvider(),
        NullableValueCodeFixProvider(),
        ParameterNullabilityInvarianceCodeFixProvider(),
        ContainerNullabilityCopyCodeFixProvider(),
        NumericConversionCodeFixProvider()
    )
}
