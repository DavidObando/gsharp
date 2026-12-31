// <copyright file="Issue4055QualifiedGenericConstructorTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Tests
import System
import System.Linq
import Xunit

/// Issue #4055: a fully-qualified generic CLR type followed by a constructor
/// argument list must use the same qualified type walk and constructor binding
/// as its static-member and unqualified-constructor spellings.
class Issue4055QualifiedGenericConstructorTests {
    @Fact
    func FullyQualifiedNullableDefaultConstruction_Executes() {
        let result = EmittedOracle.Evaluate(`package P
import System

Console.WriteLine(System.Nullable[int32]().HasValue)`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("False${Environment.NewLine}", result.Output)
    }

    @Fact
    func MultiSegmentGenericReferenceTypeConstruction_Executes() {
        let result = EmittedOracle.Evaluate(`package P
import System

let values = System.Collections.Generic.List[int32]()
values.Add(7)
Console.WriteLine(values[0])`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("7${Environment.NewLine}", result.Output)
    }

    @Fact
    func NestedGenericTypeArguments_Executes() {
        let result = EmittedOracle.Evaluate(`package P
import System

let values = System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[int32]]()
values["x"] = System.Collections.Generic.List[int32]()
values["x"].Add(9)
Console.WriteLine(values["x"][0])`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("9${Environment.NewLine}", result.Output)
    }

    @Fact
    func NonGenericQualifiedConstructor_StillExecutes() {
        let result = EmittedOracle.Evaluate(`package P
import System

let value = System.Text.StringBuilder("ok")
Console.WriteLine(value.ToString())`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("ok${Environment.NewLine}", result.Output)
    }

    @Fact
    func QualifiedGenericObjectInitializerReceiver_Executes() {
        let result = EmittedOracle.Evaluate(`package P
import System

Console.WriteLine(System.Collections.Generic.KeyValuePair[int32, string](){}.Key)`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("0${Environment.NewLine}", result.Output)
    }

    @Fact
    func MissingGenericType_ReportsTerminalTypeNotNamespace() {
        let diagnostic = Assert.Single(Errors(`package P

let value = System.Collections.Generic.Missing[int32]().Count`))
        Assert.Equal("GS0157", diagnostic.Id)
        Assert.Equal(
            "Cannot find type 'Missing' in namespace 'System.Collections.Generic'. Are you missing an import?",
            diagnostic.Message
        )
        Assert.Equal("Missing", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Fact
    func InapplicableGenericConstructor_ReportsOverloadNotNamespace() {
        let diagnostics = Errors(`package P

let value = System.Collections.Generic.List[int32]("not-capacity").Count`)
        Assert.Equal([]string{"GS0267"}, diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Id))
    }

    @Fact
    func MissingMemberOnQualifiedGenericType_StillReportsMember() {
        let diagnostic = Assert.Single(Errors(`package P

System.Collections.Generic.List[int32].Missing()`))
        Assert.Equal("GS0159", diagnostic.Id)
        Assert.Equal("Cannot find function Missing.", diagnostic.Message)
    }

    @Fact
    func NamespaceAndSourceTypeCollision_StillBindsClrConstruction() {
        let result = EmittedOracle.Evaluate(`package P
import System

class System {
}

Console.WriteLine(System.Nullable[int32]().HasValue)`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("False${Environment.NewLine}", result.Output)
    }

    @Fact
    func QualifiedGenericStaticMember_StillExecutes() {
        let result = EmittedOracle.Evaluate(`package P
import System

Console.WriteLine(System.Collections.Generic.Comparer[int32].Default.Compare(1, 2))`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("-1${Environment.NewLine}", result.Output)
    }

    @Fact
    func QualifiedGenericTypeClause_StillBinds() {
        Assert.Empty(Errors(`package P

var value System.Nullable[int32]`))
    }

    @Fact
    func QualifiedSourceConstructor_StillExecutes() {
        let result = EmittedOracle.Evaluate(`package P
import System

class Box {
    prop Value int32 -> 13
}

let box = P.Box()
Console.WriteLine(box.Value)`)
        Assert.Empty(result.Diagnostics)
        Assert.Equal("13${Environment.NewLine}", result.Output)
    }

    /// What follows a qualified construction applies to the constructed value, as it does after the simple name.
    /// @param expression The expression to print.
    /// @param expected The printed text.
    @Theory
    @InlineData(`System.Text.StringBuilder("ab")[1]`, "b")
    @InlineData(`System.Text.StringBuilder("ab")[1].ToString()`, "b")
    @InlineData(`System.Text.StringBuilder("ab")?[1]`, "b")
    @InlineData(`System.Text.StringBuilder("ab")?.Length`, "2")
    @InlineData(`System.Collections.Generic.List[int32]([]int32{7, 8})[1]`, "8")
    @InlineData(`System.Collections.Generic.List[int32]([]int32{7, 8})[^1]`, "8")
    @InlineData(`System.Collections.Generic.List[int32](){7, 8}[1]`, "8")
    @InlineData(`System.Collections.Generic.List[int32]{7, 8}[1]`, "8")
    @InlineData(`System.Collections.Generic.List[string]{"ab", "cd"}[1][0]`, "c")
    @InlineData(`System.Collections.Generic.List[string]{"ab", "cd"}[1].Length`, "2")
    @InlineData(`System.Collections.Generic.List[string?]{"ab"}[0]!!`, "ab")
    @InlineData(`System.Collections.Generic.List[(int32) -> int32]{(x int32) -> x + 1}[0](4)`, "5")
    @InlineData(`System.Collections.Generic.List[((int32) -> int32)?]{(x int32) -> x + 1}[0]?(4)`, "5")
    @InlineData(`System.ReadOnlySpan[int32]([]int32{1, 2, 3})[1..3].Length`, "2")
    @InlineData(`System.UriBuilder(){Host = "a.b"}.Host[2]`, "b")
    @InlineData(`System.Linq.Enumerable.ToArray[int32]([]int32{7, 8})[1]`, "8")
    func PostfixOfQualifiedConstruction_AppliesToTheValue(expression string, expected string) {
        let result = EmittedOracle.Evaluate("package P\nimport System\n\nConsole.WriteLine($expression)")
        Assert.Empty(result.Diagnostics.Where((diagnostic Diagnostic) -> diagnostic.IsError))
        Assert.Equal("$expected${Environment.NewLine}", result.Output)
    }

    /// A mistake after or in a qualified construction is the only error, and it is not blamed on the namespace.
    /// @param expression The expression with one mistake.
    /// @param id The ID of the only error.
    /// @param place The source text that the error names.
    @Theory
    @InlineData(`System.Text.StringBuilder("ab")["x"]`, "GS0267", `"x"`)
    @InlineData(`System.Text.StringBuilder("ab")[nope]`, "GS0125", "nope")
    @InlineData(`System.Text.StringBuilder(nope)`, "GS0125", "nope")
    @InlineData(`System.Text.StringBuilder(nope)[0]`, "GS0125", "nope")
    @InlineData(`System.Object()[0]`, "GS0116", "Object()")
    @InlineData(`System.Collections.Generic.List[int32]("no")[0]`, "GS0267", "List")
    @InlineData(`System.Collections.Generic.List[int32, int32]{7}[0]`, "GS0148", "[int32, int32]")
    @InlineData(`System.Text.Missing[0]`, "GS0157", "Missing")
    func MistakeWithQualifiedConstruction_ReportsOnlyTheMistake(expression string, id string, place string) {
        let diagnostic = Assert.Single(Errors("package P\n\nlet value = $expression"))
        Assert.Equal(id, diagnostic.Id)
        Assert.Equal(place, diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    /// A type that cannot be constructed does not hide the mistakes in what follows it.
    /// @param expression The expression with a failed type and undefined names.
    /// @param ids The IDs of all errors, in order.
    @Theory
    @InlineData(`System.Collections.Generic.List[int32, int32]{7}[nope]`, "GS0125 GS0148")
    @InlineData(`System.Collections.Generic.List[Nope](){nope1}[nope2]`, "GS0113 GS0125 GS0125")
    @InlineData(`System.Nullable[string]()[nope]`, "GS0125 GS0152")
    @InlineData(`System.Nullable[string](nope1)[nope2]`, "GS0125 GS0125 GS0152")
    @InlineData(`System.Collections.Generic.List[int32]("no")[nope]`, "GS0125 GS0267")
    @InlineData(`System.Collections.Generic.List[string]{"ab"}[nope1][nope2]`, "GS0125 GS0125")
    @InlineData(`System.Text.StringBuilder(1, 2, 3, 4, 5).Append(nope)`, "GS0125 GS0267")
    @InlineData(`System.Collections.Generic.KeyValuePair[Nope, int32]{Key: nope1}[nope2]`, "GS0113 GS0125 GS0125")
    func FailedQualifiedType_ReportsTheMistakesBehindIt(expression string, ids string) {
        let found = Errors("package P\n\nlet value = $expression")
            .Select((diagnostic Diagnostic) -> diagnostic.Id)
            .Order()
        Assert.Equal(ids, string.Join(" ", found))
    }

    shared {
        private func Errors(source string) []Diagnostic -> EmittedOracle
            .Evaluate(source)
            .Diagnostics
            .Where((diagnostic Diagnostic) -> diagnostic.IsError)
            .ToArray()
    }
}
