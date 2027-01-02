// <copyright file="FormatterAssertions.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import GSharp.Core.CodeAnalysis.Text
import GSharp.Formatting
import Xunit

/// FormatterAssertions holds the assertions that the layout tests share.
internal shared class FormatterAssertions {
    // Formats asserts that input is formatted to expected without a diagnostic, and that formatting expected
    // again changes nothing and reports no diagnostic.
    internal func Formats(input string, expected string) {
        let result = GSharpFormatter.Format(SourceText.From(input))
        Assert.Empty(result.Diagnostics)
        let text = result.Text!!.ToString()
        Assert.Equal(expected, text)
        let again = GSharpFormatter.Format(result.Text!!)
        Assert.Empty(again.Diagnostics)
        Assert.Equal(text, again.Text!!.ToString())
    }
}
