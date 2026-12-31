// <copyright file="Issue3749NestedTypeConversionCallTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import Xunit

/// Issue #3749 — the conversion-call form `T(expr)` over a DOTTED type name.
///
/// The simple-name form (`SomeEnum(2)`) is bound by
/// `OverloadResolver.BindCallExpression`, which applies the ADR-0047 §6
/// rule directly: a one-argument call on a non-constructible type IS the
/// explicit conversion. The dotted form parses as an accessor chain and is
/// bound instead by `ExpressionBinder.TryBindQualifiedClrConstructorCall`,
/// which only ever tried CONSTRUCTORS: it called
/// `FinishClrConstructorBindingFailure` without the
/// `conversionTarget` argument that all four sibling call sites supply, so
/// the conversion fallback was unreachable and the call reported
/// `GS0159 Cannot find function DebuggingModes`.
///
/// Nesting is what makes the gap visible rather than what causes it — the
/// dotted spelling is the only route a nested type can take, but a
/// namespace-qualified enum takes it too (see
/// (cref:NamespaceQualifiedEnum_ConversionCall_AlsoBinds), which also
/// fails on `main`). Adjacent to but distinct from #3660 / PR #3662, which
/// was nested-type bodies calling an enclosing type's `shared` members; it
/// is NOT a regression of that work.
open class Issue3749NestedTypeConversionCallTests {
    /// The issue's own repro: a nested imported enum, executed.
    @Fact
    func NestedImportedEnum_ConversionCall_Binds() {
        let result = EmittedOracle.Evaluate(`
import System
import System.Diagnostics

let flags = DebuggableAttribute.DebuggingModes(2)
flags.ToString()
`)
        Assert.Empty(result.Diagnostics)
        // DebuggingModes.IgnoreSymbolStoreSequencePoints == 2.
        Assert.Equal("IgnoreSymbolStoreSequencePoints", result.Value)
    }

    /// The same defect without any nesting: a namespace-qualified enum. Proves
    /// the gap belongs to the DOTTED binding path, not to nested-type
    /// resolution — nested-type resolution (issue #569) already worked.
    @Fact
    func NamespaceQualifiedEnum_ConversionCall_AlsoBinds() {
        let result = EmittedOracle.Evaluate(`
let d = System.DayOfWeek(2)
d.ToString()
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("Tuesday", result.Value)
    }

    /// The differential the fix is really about: the unnested spelling of the
    /// very same conversion already bound on `main`. Both spellings must
    /// now agree.
    @Fact
    func UnnestedEnum_ConversionCall_StillBinds() {
        let result = EmittedOracle.Evaluate(`
import System

let d = DayOfWeek(2)
d.ToString()
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("Tuesday", result.Value)
    }

    /// Guard rail: the conversion arm is gated on a conversion that actually
    /// exists, so a dotted call over a type with no applicable constructor AND
    /// no conversion from the argument still reports an error rather than
    /// silently binding.
    @Fact
    func DottedCall_WithNoConversion_StillErrors() {
        let result = EmittedOracle.Evaluate(`
import System
import System.Diagnostics

let flags = DebuggableAttribute.DebuggingModes("not-a-number")
flags
`)
        Assert.NotEmpty(result.Diagnostics)
    }

    /// A `default` without a type converts to a type that no constructor makes from an argument, by the qualified
    /// and the nested name as by the simple one.
    /// @param call The conversion call.
    /// @param expected The text of its value.
    @Theory
    @InlineData("System.DayOfWeek(default)", "Sunday")
    @InlineData("System.DayOfWeek((default))", "Sunday")
    @InlineData("System.Int32(default)", "0")
    @InlineData("System.Double(default)", "0")
    @InlineData("Environment.SpecialFolder(default)", "Desktop")
    @InlineData("(System.Object(default) == nil)", "True")
    func BareDefault_ConversionCall_Binds(call string, expected string) {
        let result = EmittedOracle.Evaluate("import System\nlet value = ${call}\nvalue.ToString()\n")
        Assert.Empty(result.Diagnostics)
        Assert.Equal(expected, result.Value)
    }

    /// A type with a constructor for two arguments is not converted to, so too few arguments stay an error.
    @Fact
    func BareDefault_ForConstructorWithTwoParameters_HasOneError() {
        let result = EmittedOracle.Evaluate("let value = System.Range(default)\n")
        let diagnostic = Assert.Single(result.Diagnostics)
        let text = Assert.IsType[SourceText](diagnostic.Location.Text)
        Assert.Equal("GS0267 Range", diagnostic.Id + " " + text.ToString(diagnostic.Location.Span))
    }

    /// `System.Void` has no values, so a bare `default` does not convert to it. The call ended in GS9998.
    @Fact
    func BareDefault_ForVoid_HasOneError() {
        let diagnostic = Assert.Single(EmittedOracle.Evaluate("System.Void(default)\n").Diagnostics)
        let text = Assert.IsType[SourceText](diagnostic.Location.Text)
        Assert.Equal("GS0267 Void", diagnostic.Id + " " + text.ToString(diagnostic.Location.Span))
    }

    /// A nested source type goes before the imported type with the same dotted name.
    @Fact
    func BareDefault_ForNestedSourceEnum_KeepsTheSourceType() {
        let result = EmittedOracle.Evaluate(`
import System

class Environment {
    enum SpecialFolder { First, Second }
}

Environment.SpecialFolder(default) == Environment.SpecialFolder.First
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal(true, result.Value)
    }

    /// A function of a source type goes before the imported type `System.IO.FileMode`, which `import System` also lets
    /// the call name.
    /// @param argument The argument of the call.
    @Theory
    @InlineData("default")
    @InlineData("\"x\"")
    func SourceFunction_WithTheDottedNameOfAnImportedEnum_IsCalled(argument string) {
        let result = EmittedOracle.Evaluate(
            "import System\nclass IO { shared { func FileMode(name string?) string -> \"function\" } }\n" +
                "IO.FileMode(${argument})\n"
        )
        Assert.Empty(result.Diagnostics)
        Assert.Equal("function", result.Value)
    }

    /// Anti-regression for the path the fix touches: a dotted CONSTRUCTOR call
    /// must keep resolving as construction, not be hijacked into a conversion.
    @Fact
    func DottedConstructorCall_StillConstructs() {
        let result = EmittedOracle.Evaluate(`
let sb = System.Text.StringBuilder(16)
sb.Append("ok").ToString()
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("ok", result.Value)
    }
}
