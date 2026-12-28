// <copyright file="StringConcatenationTranslationTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.CodeModel.Printing
import Cs2Gs.CodeModel.RoundTrip
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import System
import Xunit

/// Translation tests for C# string concatenation (issue #914). C# `a + b`
/// implicitly converts non-`string` operands through its predefined
/// concatenation operators. G# handles `char` natively.
open class StringConcatenationTranslationTests {
    @Fact
    func GenericAndReferenceOperandsTreatNullAsEmpty() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
using ConcatFixture;
public static class Demo {
    static int Calls;
    static T Result<T>(T value) { Calls++; return value; }
    static string Generic<T>(Func<T> f) => "G" + f() + $"I{f()}";
    static string Nullable<T>(T? value) where T : class => value + $"N{value}";
    public static string Run() {
        var generic = Generic<string?>(() => Result<string?>(null));
        var value = Generic(() => 42);
        var platform = "P" + Imported.Missing<object>() + $"J{Imported.Missing<string>()}";
        var boxed = "O" + Result<object?>(null) + $"B{Result<object?>(null)}";
        var native = Nullable<string>(null);
        return $"{generic}|{value}|{platform}|{boxed}|{native}|{Calls}";
    }
}
`, library: `
#nullable disable
namespace ConcatFixture;
public static class Imported {
    public static T Missing<T>() => default;
}
`, strictIl: true, expectedOutput: "GI|G42I42|PJ|OB|N|4")
    }

    @Fact
    func CompoundStringAssignment_PreservesConversionsAndEvaluation() {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
using System;
public static class Demo {
    static int Count;
    static int Next() { Count++; return 7; }
    public static string Run() {
        string trace = "";
        trace += Next();
        trace += null;
        object? missing = null;
        trace += missing;
        int? none = null;
        int? some = 8;
        trace += none;
        trace += some;
        return trace + ":" + Count;
    }
}
`, strictIl: true, expectedOutput: "78:1")
        Assert.Contains("Concat(object?(Next()))", printed, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("object", "string text = \"x\"; text += Missing()!;")
    @InlineData("string", "string text = \"x\"; text += (Missing()!);")
    @InlineData("object", "string text = Missing()! + \"x\";")
    @InlineData("string", "string text = \"x\" + Missing()!;")
    func BuiltInConcatenation_SuppressedNullOperandStaysNull(operandType string, statement string) {
        let printed = Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public static class Demo {
    static int Count;
    static ` + operandType + `? Missing() { Count++; return null; }
    public static string Run() {
        ` + statement + `
        return text + ":" + Count;
    }
}
`, strictIl: true, expectedOutput: "x:1")
        Assert.DoesNotContain("Missing()!!", printed, StringComparison.Ordinal)
    }

    @Fact
    func SuppressedOperandBehindUserDefinedConversion_KeepsAssertion() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Value {
    public string Name = "v";
    public static implicit operator string(Value value) => value.Name;
}
public static class Demo {
    static Value? Find(bool hit) => hit ? new Value() : null;
    public static string Run() {
        bool flag = true;
        string text = "x" + (flag ? Find(true)! : "");
        text += (flag ? (Find(true)!) : "");
        flag = false;
        return text + ("y" + (flag ? Find(false)! : "z"));
    }
}
`, strictIl: true, expectedOutput: "xvvyz")
    }

    @Fact
    func CompoundStringAssignment_UsesSelectedImplicitConversion() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Value {
    public static implicit operator string(Value? value) => value == null ? "nil" : "converted";
    public override string ToString() => "wrong";
}
public static class Demo {
    public static string Run() {
        string result = "";
        result += new Value();
        Value? missing = null;
        result += missing;
        return result;
    }
}
`, strictIl: true, expectedOutput: "convertednil")
    }

    @Fact
    func CompoundStringAssignment_NullableLeftAndSideEffectsMatchCSharp() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Value {
    public override string ToString() { Demo.Text = "changed"; return "rhs"; }
}
public static class Demo {
    public static string? Text;
    public static string Run() {
        Text = null;
        Text += 7;
        Text += new Value();
        return Text;
    }
}
`, strictIl: true, expectedOutput: "7rhs")
    }

    @Fact
    func StringConcatenation_UsesSelectedOperators() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public class Value {
    public static string operator +(string left, Value right) => "operator";
    public override string ToString() => "wrong";
}
public static class Demo {
    public static string Run() { string text = ""; text += new Value(); return text + ":" + ("" + new Value()); }
}
`, strictIl: true, expectedOutput: "operator:operator")
    }

    @Fact
    func CompoundStringAssignment_BoxesStructWithoutMutatingOriginal() {
        Issue5617ByReferenceAccessorNarrowingTests.AssertRunsLikeCSharp(`
#nullable enable
public struct Counter {
    public int Count;
    public override string ToString() { Count++; return Count.ToString(); }
}
public static class Demo {
    public static string Run() {
        Counter counter = default;
        counter.Count = 3;
        string text = "";
        text += counter;
        return text + ":" + counter.Count;
    }
}
`, strictIl: true, expectedOutput: "4:3")
    }

    @Fact
    func UserObjectConcatenatedWithString_UsesStringConcat() {
        let printed = TranslateUnit(`
namespace Demo
{
    public class Indent { public override string ToString() => "i"; }
    public class C
    {
        public string F(Indent ind, string s) => ind + s;
    }
}`)
        Assert.Contains("Concat(object?(ind)) + s", printed)
    }

    @Fact
    func StringConcatenatedWithUserObject_UsesStringConcat() {
        let printed = TranslateUnit(`
namespace Demo
{
    public class Indent { public override string ToString() => "i"; }
    public class C
    {
        public string F(Indent ind, string s) => s + ind;
    }
}`)
        Assert.Contains("s + string.Concat(object?(ind))", printed)
    }

    @Fact
    func PrimitiveConcatenatedWithString_GetsToStringCall() {
        let printed = TranslateUnit(`
namespace Demo
{
    public class C
    {
        public string F(int n) => "n=" + n;
    }
}`)
        Assert.Contains("\"n=\" + n.ToString()", printed)
    }

    @Fact
    func CharConcatenation_UsesNativeGSharpOperator() {
        let printed = TranslateUnit(`
namespace Demo
{
    public class C
    {
        public string F(char ch)
        {
            string value = "root";
            value += ch;
            return ch + value;
        }
    }
}`)
        Assert.Contains("value += ch", printed)
        Assert.Contains("return ch + value", printed)
        Assert.DoesNotContain("ch.ToString()", printed)
    }

    @Fact
    func ChainedConcatenation_ConvertsOnlyNonStringOperands() {
        let printed = TranslateUnit(`
namespace Demo
{
    public class Indent { public override string ToString() => "i"; }
    public class C
    {
        public string F(Indent ind, string m, string d) => ind + m + d;
    }
}`)
        // Left-associative: only the leading non-string `ind` needs conversion;
        // the remaining `+ m + d` are string-to-string.
        Assert.Contains("Concat(object?(ind)) + m + d", printed)
    }

    @Fact
    func NilableReferenceOperand_UsesStringConcat() {
        let printed = TranslateUnit(`
#nullable enable
namespace Demo
{
    public class Indent { public override string ToString() => "i"; }
    public class C
    {
        public string F(object? o, Indent? ind, Indent plain)
            => "o=" + o + ind + plain;
    }
}`)
        Assert.Contains(
            "\"o=\" + string.Concat(object?(o)) + string.Concat(object?(ind)) + string.Concat(object?(plain))",
            printed
        )
    }

    @Fact
    func NilableReferenceOperand_InAnExpressionTree_UsesStringConcat() {
        // Issue #4287 (review): `?.` is not representable in an expression
        // tree (GS0473), so there the nilable operand converts through the
        // static `string.Concat(object?)`, which is null-as-empty like C# and
        // evaluates the operand once. `TranslateUnit` binds the output.
        let printed = TranslateUnit(`
#nullable enable
using System;
using System.Linq.Expressions;
namespace Demo
{
    public class C
    {
        public Expression<Func<object?, string>> F() => o => "p:" + o;
    }
}`)
        Assert.Contains("Concat(object?(o))", printed)
        Assert.DoesNotContain("o?.ToString()", printed)
    }

    @Fact
    func PureStringConcatenation_IsUnchanged() {
        let printed = TranslateUnit(`
namespace Demo
{
    public class C
    {
        public string F(string a, string b) => a + b;
    }
}`)
        Assert.Contains("a + b", printed)
        Assert.DoesNotContain("ToString", printed)
    }

    @Fact
    func NumericAddition_IsNotTreatedAsConcatenation() {
        let printed = TranslateUnit(`
namespace Demo
{
    public class C
    {
        public int F(int a, int b) => a + b;
    }
}`)
        Assert.Contains("a + b", printed)
        Assert.DoesNotContain("ToString", printed)
    }

    shared {
        private func TranslateUnit(source string) string {
            let project = CSharpProjectLoader.LoadInMemory([](string, source string){("Snippet.cs", source)})
            Assert.True(
                project.BoundWithoutErrors,
                "Snippet should bind with no C# errors: " + string.Join(Environment.NewLine, project.ErrorDiagnostics)
            )
            let document = Assert.Single(project.Documents)
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let unit = CSharpToGSharpTranslator().TranslateDocument(document, context)
            let printed = GSharpPrinter.Print(unit)
            let result RoundTripResult? = TranslationTestValidation.AssertBinds(printed)
            Assert.True(
                result!!.Success,
                "Translated G# must round-trip. Errors:\n" + string.Join("\n", result!!.Errors) + `

Printed:
` + printed
            )
            return printed
        }
    }
}
