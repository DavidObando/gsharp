// <copyright file="Issue4055QualifiedGenericConstructorTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.IO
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

    /// A failed call of a nested type, or of a type whose simple name the program declares too, reports its mistake once.
    /// @param expression The expression with one mistake.
    /// @param id The ID of the only error.
    /// @param place The source text that the error names.
    @Theory
    @InlineData(`System.Environment.SpecialFolder(nope)`, "GS0125", "nope")
    @InlineData(`System.Environment.SpecialFolder(nope)[0]`, "GS0125", "nope")
    @InlineData(`System.Environment.SpecialFolder(nope)?.ToString()`, "GS0125", "nope")
    @InlineData(`System.Environment.SpecialFolder("x")`, "GS0267", "SpecialFolder")
    @InlineData(`System.IO.StringReader(nope)`, "GS0125", "nope")
    @InlineData(`System.IO.StringReader(nope)[0]`, "GS0125", "nope")
    @InlineData(`System.IO.StringReader(5)`, "GS0267", "StringReader")
    @InlineData(`System.IO.StringReader(5)[0]`, "GS0267", "StringReader")
    @InlineData(`System.IO.StringReader(true ? "a" : 1)`, "GS0155", "1")
    func FailedQualifiedCall_ReportsTheMistakeOnce(expression string, id string, place string) {
        let diagnostic = Assert.Single(
            Errors("package P\n\nclass StringReader { var Z int32 }\n\nlet value = $expression")
        )
        Assert.Equal(id, diagnostic.Id)
        Assert.Equal(place, diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    /// A member of a program type takes the call that the nested type of an imported type of the same name rejects.
    /// @param homonym A further declaration of the program.
    /// @param member The member of the program's type.
    /// @param argument The argument of the call.
    @Theory
    @InlineData("", `func SpecialFolder(value string) string { return "own" }`, `"x"`)
    @InlineData(
        "class SpecialFolder { var Z int32 }",
        `func SpecialFolder(value string) string { return "own" }`,
        `"x"`
    )
    @InlineData("", `var SpecialFolder (string) -> string = (value string) -> "own"`, `"x"`)
    @InlineData("", `prop SpecialFolder (string) -> string { get { return (value string) -> "own" } }`, `"x"`)
    @InlineData("", `func SpecialFolder(value string) string { return "own" }`, `value: "x"`)
    @InlineData("", `func SpecialFolder(value string?) string { return "own" }`, `true ? "x" : default`)
    @InlineData(
        "",
        "func SpecialFolder(value string, out length int32) string { length = 1\n return \"own\" }",
        `"x", out var found`
    )
    func MemberOfProgramType_TakesTheCallThatTheImportRejects(homonym string, member string, argument string) {
        let call = "Console.WriteLine(Environment.SpecialFolder($argument))"
        let result = EmittedOracle.Evaluate(
            "package P\nimport System\n\n$homonym\nclass Environment { shared { $member } }\n\n$call"
        )
        Assert.Empty(result.Diagnostics.Where((diagnostic Diagnostic) -> diagnostic.IsError))
        Assert.Equal("own${Environment.NewLine}", result.Output)
    }

    /// A type of the program with the first name of the call does not take a call that the imported type accepts.
    /// @param declaration The type of the program.
    /// @param expression The expression to print.
    /// @param expected The printed text.
    @Theory
    @InlineData("class Text { var Z int32 }", `Text.StringBuilder("ab").Length`, "2")
    @InlineData("class Outer { class Text { var Z int32 } }", `Text.StringBuilder("ab").Length`, "2")
    @InlineData("class Environment { var Z int32 }", "Environment.SpecialFolder(5)", "MyDocuments")
    @InlineData("enum Environment { A, B }", "Environment.SpecialFolder(5)", "MyDocuments")
    @InlineData("enum Environment { SpecialFolder, B }", "Environment.SpecialFolder(5)", "MyDocuments")
    @InlineData(
        "class Environment { shared { var SpecialFolder int32 } }",
        "Environment.SpecialFolder(5)",
        "MyDocuments"
    )
    @InlineData(
        "class Environment[T any] { class SpecialFolder(N int32) { } }",
        "Environment.SpecialFolder(5)",
        "MyDocuments"
    )
    @InlineData(
        "class Environment { shared { func SpecialFolder(value int32) string { return \"own\" } } }",
        "Environment.SpecialFolder(5)",
        "MyDocuments"
    )
    func ProgramTypeWithFirstName_LeavesAValidCallToTheImport(declaration string, expression string, expected string) {
        let result = EmittedOracle.Evaluate(
            "package P\nimport System\n\n$declaration\n\nConsole.WriteLine($expression)"
        )
        Assert.Empty(result.Diagnostics.Where((diagnostic Diagnostic) -> diagnostic.IsError))
        Assert.Equal("$expected${Environment.NewLine}", result.Output)
    }

    /// The program's function gets the arguments as they are before the import has bound them: an assignment in a later
    /// argument does not end the narrowing of an earlier one.
    @Fact
    func ProgramCallAfterTheImport_StartsWithTheNarrowingOfTheCall() {
        let result = EmittedOracle.Evaluate(`package P
import System

class Environment { shared { func SpecialFolder(length int32, text string) int32 { return length } } }

func Measure(text string?) int32 {
    var current = text
    if current != nil {
        return Environment.SpecialFolder(current.Length, (current = nil) ?? "z")
    }
    return 0
}

Console.WriteLine(Measure("abc"))`)
        Assert.Empty(result.Diagnostics.Where((diagnostic Diagnostic) -> diagnostic.IsError))
        Assert.Equal("3${Environment.NewLine}", result.Output)
    }

    /// An ambiguous name in an argument stays an error, although the program's function takes the call.
    @Fact
    func AmbiguousArgument_StaysAnErrorOfTheCall() {
        let ids = Errors(`package P
import System
import System.Threading
import System.Timers

class Environment { shared { func SpecialFolder(text string, order int32) string { return text } } }

Console.WriteLine(Environment.SpecialFolder("x", Timer.ActiveCount.CompareTo(0L)))`)
            .Select((diagnostic Diagnostic) -> diagnostic.Id)
            .Order()
        Assert.Equal("GS0267 GS0547", string.Join(" ", ids))
    }

    /// The program declares only the first name of the call: a field of that type leads to the function that takes the
    /// call. A call that the import accepts stays with the import.
    /// @param argument The argument of the call.
    /// @param expected The printed text.
    @Theory
    @InlineData("5", "own")
    @InlineData("\"ab\"", "System.IO.StringReader")
    func FieldOfProgramTypeWithFirstName_TakesTheCallThatTheImportRejects(argument string, expected string) {
        let result = EmittedOracle.Evaluate(`package P
import System

class Factory { func StringReader(value int32) string { return "own" } }
class System { shared { var IO Factory = Factory() } }

Console.WriteLine(System.IO.StringReader(` + argument + "))")
        Assert.Empty(result.Diagnostics.Where((diagnostic Diagnostic) -> diagnostic.IsError))
        Assert.Equal("$expected${Environment.NewLine}", result.Output)
    }

    /// The second try of a rejected call leaves nothing behind: a mistake after the call is reported as it is after a
    /// call without a second try, such as the one of `StringBuilder`.
    /// @param call The rejected call.
    /// @param postfix What follows the call, with one mistake.
    /// @param id The ID of the error of the postfix.
    @Theory
    @InlineData("Environment.SpecialFolder", "[Timer.ActiveCount.CompareTo(0L)]", "GS0547")
    @InlineData("Text.StringBuilder", "[Timer.ActiveCount.CompareTo(0L)]", "GS0547")
    @InlineData("Environment.SpecialFolder", `[found][int32.TryParse("1", out var found)]`, "GS0125")
    @InlineData("Text.StringBuilder", `[found][int32.TryParse("1", out var found)]`, "GS0125")
    @InlineData("Environment.SpecialFolder", "[found][(item is string found) ? 1 : 2]", "GS0125")
    @InlineData("Text.StringBuilder", "[found][(item is string found) ? 1 : 2]", "GS0125")
    func MistakeBehindARejectedCall_IsReportedBesideTheError(call string, postfix string, id string) {
        let ids = Errors(`package P
import System
import System.Threading
import System.Timers

let item object = "x"
let value = System.` + call + "(true, true, true)" + postfix).Select((diagnostic Diagnostic) -> diagnostic.Id).Order()
        Assert.Equal(string.Join(" ", []string{"GS0267", id}.Order()), string.Join(" ", ids))
    }

    /// A call that the constructor of a referenced type rejects goes to the member of the same qualified name.
    /// @param name The name of the case, for its folder.
    /// @param libraries The sources of the referenced libraries, separated by a line with a dash.
    /// @param program The program, which prints `own`.
    @Theory
    @InlineData(
        "PackageTail",
        "package A.Tokens\nclass Tokens(X int32) { }",
        "package B.Tokens\nimport System\nimport A\nclass Tokens(S string) { }\nConsole.WriteLine(Tokens.Tokens(\"own\").S)"
    )
    @InlineData(
        "TypeAndPackage",
        "package A\nclass Foo { shared { func Bar(s string) string { return s } } }\n-\npackage A.Foo\nclass Bar(X int32) { }",
        "package P\nimport System\nConsole.WriteLine(A.Foo.Bar(\"own\"))"
    )
    @InlineData(
        "TypeAndEnumPackage",
        "package A\nclass Foo { shared { func Bar(s string?) string { return s ?? \"own\" } } }\n-\npackage A.Foo\nenum Bar { Zero, One }",
        "package P\nimport System\nConsole.WriteLine(A.Foo.Bar(default))"
    )
    @InlineData(
        "InheritedAndEnumPackage",
        "package A\nopen class Base { shared { func Bar(s string?) string { return s ?? \"own\" } } }\nclass Foo : Base { }\n-\npackage A.Foo\nenum Bar { Zero, One }",
        "package P\nimport System\nConsole.WriteLine(A.Foo.Bar(default))"
    )
    func RejectedConstructorOfAReference_LeavesTheCall(name string, libraries string, program string) {
        let references = libraries
            .Split("\n-\n")
            .Select((source string, index int32) -> EmitLibrary(source, name, "QualifiedCall$name$index"))
            .ToArray()
        let result = EmittedOracle.Evaluate(program, references)
        Assert.Empty(result.Diagnostics.Where((diagnostic Diagnostic) -> diagnostic.IsError))
        Assert.Equal("own${Environment.NewLine}", result.Output)
    }

    /// A call that goes to the program's function does not use the obsolete type of a reference that has rejected it.
    /// A call that the type keeps does. The type has no constructor to call, so its use is queued for each argument.
    /// @param argument The argument of the call.
    /// @param ids The IDs of all diagnostics, in order.
    @Theory
    @InlineData("\"own\"", "")
    @InlineData("nope", "GS0125 GS0204")
    func ObsoleteTypeThatRejectsTheCall_IsUsedOnlyWhenItKeepsTheCall(argument string, ids string) {
        let library = EmitLibrary(
            "package Lib.Ui\nimport System\n@Obsolete(\"old\")\nopen class Refresh { open func F(); }",
            "ObsoleteReference",
            "ObsoleteUi"
        )
        let result = EmittedOracle.Evaluate(
            "package P\nimport System\nimport Lib\nclass Ui { shared { func Refresh(s string) string { return s } } }\nConsole.WriteLine(Ui.Refresh(${argument}))",
            []string{library}
        )
        Assert.Equal(ids, string.Join(" ", result.Diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Id).Order()))
    }

    /// An error behind a call that the program's function takes is the only error.
    @Fact
    func MistakeBehindAProgramCall_IsTheOnlyError() {
        let diagnostic = Assert.Single(Errors(`package P
import System

class Environment { shared { func SpecialFolder(name string) string { return name } } }

let value = Environment.SpecialFolder("x").Missing`))
        Assert.Equal("GS0158", diagnostic.Id)
        Assert.Equal("Missing", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    /// A mistake is the only error also when the program declares a type with the first name of the call.
    /// @param declaration The type of the program.
    /// @param expression The expression with one mistake.
    /// @param id The ID of the only error.
    /// @param place The source text that the error names.
    @Theory
    @InlineData("class System { var Z int32 }", "System.IO.StringReader(5)", "GS0267", "StringReader")
    @InlineData("class System { var Z int32 }", "System.Text.StringBuilder(nope)[0]", "GS0125", "nope")
    @InlineData(
        "class Environment { shared { func SpecialFolder(name string) string { return name } } }",
        "Environment.SpecialFolder(nope)",
        "GS0125",
        "nope"
    )
    func ProgramTypeWithFirstName_LeavesOneError(declaration string, expression string, id string, place string) {
        let diagnostic = Assert.Single(Errors("package P\nimport System\n\n$declaration\n\nlet value = $expression"))
        Assert.Equal(id, diagnostic.Id)
        Assert.Equal(place, diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    /// The code behind a rejected call sees the variables and the narrowing that the arguments leave, so it reports only
    /// mistakes of its own.
    /// @param arguments The arguments of the rejected call.
    /// @param use The value that the code behind the call returns.
    /// @param ids The IDs of all errors, in order.
    @Theory
    @InlineData(`int32.TryParse("1", out var found), 2, 3, 4, 5`, "found", "GS0267")
    @InlineData(`int32.TryParse("1", out var found), nope`, "found", "GS0125")
    @InlineData("out var found", "found", "GS0236")
    @InlineData(`(current = nil) ?? "a", nope`, "current.Length", "GS0125 GS0158")
    func RejectedCall_LeavesTheStateOfItsArguments(arguments string, use string, ids string) {
        let body = "let builder = System.Text.StringBuilder($arguments)\nreturn $use"
        let found = Errors(
            "package P\nimport System\n\nclass StringBuilder { var Z int32 }\n\nfunc Measure(text string?) int32 {\nvar current = text\nif current != nil {\n$body\n}\nreturn 0\n}"
        )
            .Select((diagnostic Diagnostic) -> diagnostic.Id)
            .Order()
        Assert.Equal(ids, string.Join(" ", found))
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

        private func EmitLibrary(source string, caseName string, assemblyName string) string {
            let folder = Path.Combine(AppContext.BaseDirectory, "Issue4055", caseName)
            Directory.CreateDirectory(folder)
            let path = Path.Combine(folder, assemblyName + ".dll")
            let library = Compilation(SyntaxTree.Parse(SourceText.From(source))){IsLibrary = true}
            using let stream = File.Create(path)
            let result = library.Emit(stream, pdbStream: nil, refStream: nil, assemblyName: assemblyName)
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
            return path
        }
    }
}
