// <copyright file="Issue1989MultiArityOpenGenericTypeOfBindingTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System.Collections.Generic
import Xunit

/// Issue #1989: same-base-name multi-arity BCL generic families broke the
/// #1915 bare-name open-generic `typeof(...)` fallback. `typeof(Func)`
/// stays GS0113 (ambiguous across Func`1..Func`16 — correct, still requires
/// disambiguation) and `typeof(Action)` keeps resolving the non-generic
/// `System.Action` (unchanged, still correct on its own). The NEW
/// explicit-arity form `typeof(Name[_, ...])` (`_` placeholder type
/// arguments, G#'s analogue of C#'s comma-count `Name<>`) lets a
/// caller pick a specific arity out of a same-base-name family, and NEVER
/// falls back to a same-named non-generic type.
open class Issue1989MultiArityOpenGenericTypeOfBindingTests {
    @Fact
    func BareFunc_TypeOf_StillReportsAmbiguousGS0113() {
        let source = `
import System

class C {
    func run() {
        let t = typeof(Func)
    }
}
`
        let result = Evaluate(source)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0113")
    }

    @Fact
    func ExplicitArityOneFunc_TypeOf_BindsToOpenGenericOneArityDefinition() {
        let source = `
import System

class C {
    func run() {
        let t = typeof(Func[_])
    }
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func ExplicitArityTwoFunc_TypeOf_BindsToOpenGenericTwoArityDefinition() {
        let source = `
import System

class C {
    func run() {
        let t = typeof(Func[_, _])
    }
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func ExplicitArityOneAction_TypeOf_BindsToGenericAction_NotNonGenericAction() {
        let source = `
import System

class C {
    func run() {
        let t = typeof(Action[_])
    }
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func QualifiedExplicitArityValueTask_TypeOf_BindsWithoutNamespaceImport() {
        let source = `
class C {
    func run() {
        let t = typeof(System.Threading.Tasks.ValueTask[_])
    }
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func UnboundGenericQualifierNestedType_TypeOf_BindsToOpenNestedDefinition() {
        let source = `
import System.Collections.Generic

class C {
    func run() {
        let t = typeof(Dictionary[_, _].Enumerator)
    }
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func FullyQualifiedUnboundGenericQualifierNestedType_TypeOf_Binds() {
        let source = `
class C {
    func run() {
        let t = typeof(System.Collections.Generic.Dictionary[_, _].Enumerator)
    }
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func NonGenericOuterGenericNestedQualifier_TypeOf_BindsWithNestedSeparators() {
        let source = `
import GSharp.Core.Tests.CodeAnalysis.Binding

class C {
    func run() {
        let t = typeof(Issue3589Outer.Nested[_].Leaf)
    }
}
`
        let result = EmittedOracle.Evaluate(
            []string{source},
            EmittedOracleOptions{References: []string{typeof(Issue3589Outer).Assembly.Location}}
        )
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func BareAction_TypeOf_StillResolvesNonGenericAction() {
        let source = `
import System

class C {
    func run() {
        let t = typeof(Action)
    }
}
`
        let result = Evaluate(source)
        Assert.Empty(result.Diagnostics)
    }

    @Fact
    func ExplicitArityHuge_NoMatch_ReportsUndefinedTypeGS0113() {
        let source = `
import System

class C {
    func run() {
        let t = typeof(Func[_, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _, _])
    }
}
`
        let result = Evaluate(source)
        Assert.Contains(result.Diagnostics, (d Diagnostic) -> d.Id == "GS0113")
    }

    @Fact
    func EscapedTypeNamedUnderscore_DoesNotShadowOpenPlaceholder() {
        let result = Evaluate(`import System
import System.Collections.Generic

class $_ { }

Console.WriteLine(typeof(Func[_]).IsGenericTypeDefinition)
Console.WriteLine(typeof(Func[$_]).IsGenericTypeDefinition)
Console.WriteLine(typeof(Dictionary[_, _].Enumerator).IsGenericTypeDefinition)
Console.WriteLine(nameof(List[_]))
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("True\nFalse\nTrue\nList\n", result.Output.Replace("\r\n", "\n"))
    }

    @Theory
    @InlineData("class _ { }")
    @InlineData("func _() { }")
    @InlineData("class Holder { var _ int32 }")
    @InlineData("class Holder(_ int32) { }")
    @InlineData("data class Holder(_ int32) { }")
    @InlineData("let value = _")
    @InlineData("let value = (_ = 1)")
    func BareUnderscore_IsNotAnIdentifier(source string) {
        let diagnostics = SyntaxTree.Parse(source).Diagnostics
        Assert.Contains(
            diagnostics,
            (d Diagnostic) ->
            d.Id == "GS0703" && d.Location.Span.Start == source.IndexOf('_') && d.Location.Span.Length == 1
        )
    }

    @Fact
    func ReservedUnderscoreFieldHasOneDiagnostic() {
        let result = Evaluate("class C { var _ int32 }")
        let diagnostic = Assert.Single(result.Diagnostics)
        Assert.Equal("GS0703", diagnostic.Id)
        Assert.Equal(14, diagnostic.Location.Span.Start)
        Assert.Contains("is reserved", diagnostic.Message)
    }

    shared {
        private func Evaluate(source string) EmittedOracleResult {
            return EmittedOracle.Evaluate(source)
        }
    }
}

open class Issue3589Outer {
    open class Nested[T] {
        open class Leaf { }
    }
}
