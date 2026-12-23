// <copyright file="Issue6767NullAssertionSpacingTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Formatting.Tests

import GSharp.Core.CodeAnalysis.Text
import GSharp.Formatting
import Xunit

/// Issue #6767: the postfix `!!` must not be spaced like a prefix operator.
class Issue6767NullAssertionSpacingTests {
    @Theory
    @InlineData("let r=a!!==b", "let r = a!! == b")
    @InlineData("let r=a!!!=b", "let r = a!! != b")
    @InlineData("let r=a!! +b", "let r = a!! + b")
    @InlineData("let r=a!! is string", "let r = a!! is string")
    @InlineData("let r=a!!&&b", "let r = a!! && b")
    @InlineData("let r=a!!??b", "let r = a!! ?? b")
    @InlineData("let r=a!!?b:c", "let r = a!! ? b : c")
    @InlineData("if a!!{\n}", "if a!! { }")
    @InlineData("let r=a!!.Length", "let r = a!!.Length")
    @InlineData("let r=a!!?.Length", "let r = a!!?.Length")
    @InlineData("let r=a!!(1)", "let r = a!!(1)")
    @InlineData("let r=a!![0]", "let r = a!![0]")
    @InlineData("let r=a!!?[0]", "let r = a!!?[0]")
    @InlineData("let r=a!!?(1)", "let r = a!!?(1)")
    @InlineData("let r=f(a!!,b!!)", "let r = f(a!!, b!!)")
    @InlineData("let r=a!!!!", "let r = a!!!!")
    @InlineData("let r = !a!!", "let r = !a!!")
    @InlineData("let r = -a!!", "let r = -a!!")
    @InlineData("let r=a!!// c", "let r = a!! // c")
    func SpacesAroundNullAssertionFormatStably(source string, expected string) {
        let result = GSharpFormatter.Format(SourceText.From(source))
        Assert.Empty(result.Diagnostics)
        let text = result.Text!!.ToString()
        Assert.Equal(expected, text.TrimEnd())
        Assert.Equal(text, GSharpFormatter.Format(result.Text!!).Text!!.ToString())
    }
}
