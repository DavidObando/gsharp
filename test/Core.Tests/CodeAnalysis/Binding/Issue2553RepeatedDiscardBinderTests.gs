// <copyright file="Issue2553RepeatedDiscardBinderTests.cs" company="GSharp">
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

open class Issue2553RepeatedDiscardBinderTests {
    @Fact
    func RepeatedDiscards_BindInTupleLetAssignmentAndLoop() {
        const source = `var value = 0
let (kept, _, _) = (1, 2, 3)
value, _, _ = 4, 5, 6
for (item, _, _) in [1](int32, int32, int32){(7, 8, 9)} {
    value = value + item
}`
        Assert.Empty(Evaluate(source).Diagnostics)
    }

    @Theory
    @InlineData("let (name, name, _) = (1, 2, 3)")
    @InlineData("for (name, name, _) in [1](int32, int32, int32){(1, 2, 3)} { /* The loop header is under test. */ }")
    func RepeatedRealNames_StillReportGS0102(statement string) {
        let result = Evaluate(statement)
        Assert.Contains(result.Diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "GS0102")
    }

    @Fact
    func TupleDiscard_DoesNotEnterLookupScope() {
        let result = Evaluate("let (value, _, _) = (1, 2, 3)\n_")
        Assert.Contains(
            result.Diagnostics,
            (diagnostic Diagnostic) ->
            diagnostic.Id == "GS0703" && diagnostic.Location.Span.Start == 30
        )
    }

    @Fact
    func DiscardAssignment_EvaluatesOnceAndDoesNotAssignEscapedField() {
        let result = Evaluate(`import System
class Holder {
    var $_ int32 = 5

    func Run() {
        _ = Next()
        _ = nil
        Console.WriteLine(this.$_)
    }
}
func Next() int32 {
    Console.WriteLine("once")
    return 7
}
Holder{}.Run()
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("once\n5\n", result.Output.Replace("\r\n", "\n"))
    }

    @Fact
    func DiscardSpellingsDoNotShadowAnEscapedField() {
        let result = Evaluate(`import System
class Probe {
    var $_ int32 = 2
    prop P int32 {
        get { return $_ }
        set(_) {
            if $_ != 2 { throw InvalidOperationException("Discarded setter parameter hid the field.") }
        }
    }
    func Run(_ int32) int32 {
        let _ = Int32.TryParse("12", out var _)
        let _ = Int32.TryParse("13", out let _)
        let value string? = "ready"
        if let _ = value { /* The check does not write the field. */ }
        guard let _ = value else { return 0 }
        while let _ = value { break }
        try { throw InvalidOperationException() }
        catch (_ InvalidOperationException) when $_ == 2 { /* The filter already checked the field. */ }
        return $_
    }
}
func (_ Probe) Skip() int32 -> 40
let probe = Probe{}
probe.P = 9
Console.WriteLine(probe.Run(99) + probe.Skip())
_, _ = nil, nil
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("42\n", result.Output.Replace("\r\n", "\n"))
    }

    @Fact
    func NamedEscapedArgumentSkipsBareDiscard() {
        let result = Evaluate(`import System
func Echo(_ int32, $_ int32) int32 -> $_
Console.WriteLine(Echo(12, $_: 42))
`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("42\n", result.Output.Replace("\r\n", "\n"))
    }

    @Fact
    func RepeatedDiscardDeclarations_BindAndDispose() {
        let result = Evaluate(`import System

class Resource : IDisposable {
    func Dispose() { }
}

func Run() {
    let _ = 1
    let _ = 2
    using let _ = Resource{}
    using let _ = Resource{}
}

Run()`)
        Assert.Empty(result.Diagnostics)
        Assert.Null(result.UnhandledException)
    }

    shared {
        private func Evaluate(source string) EmittedOracleResult {
            return EmittedOracle.Evaluate(source)
        }
    }
}
