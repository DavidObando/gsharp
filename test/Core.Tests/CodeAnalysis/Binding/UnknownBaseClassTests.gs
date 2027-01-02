// <copyright file="UnknownBaseClassTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System.Linq
import Xunit

/// A class whose base clause has an error does not say which members and conversions it inherits, so
/// a check that depends on the base class adds no error of its own.
class UnknownBaseClassTests {
    @Theory
    @InlineData("func Run() { throw Lost() }")
    @InlineData("func Run(text string?) string { return text ?? throw Lost() }")
    @InlineData("func Run() { throw Derived() }")
    @InlineData("func Run[T Lost](error T) { throw error }")
    @InlineData("func Run() { throw Box[int32]() }\nopen class Box[E] : Lost { }")
    @InlineData("func Run(action Action) { try { action() } catch (Lost) { Console.WriteLine() } }")
    @InlineData("class Named : Lost { override func Name() string { return \"\" } }")
    @InlineData("class Named : Lost { override func Equals(other int32) bool { return true } }")
    @InlineData("class Named : Lost { override prop Size int32 -> 1 }")
    @InlineData("class Named : Lost { override event Closed () -> void }")
    func UseOfAClassWithAnUnknownBase_ReportsOnlyTheBase(use string) {
        Assert.Equal([]string{"GS0113"}, ErrorsOf("open class Lost : Missing { }", use))
    }

    /// The unknown base can declare an overload that the known classes lack.
    @Theory
    @InlineData("open func Name(count int32) string { return \"\" }", "override func Name() string { return \"\" }")
    @InlineData("func Name(count int32) string { return \"\" }", "override func Name() string { return \"\" }")
    @InlineData("open prop this[index int32] int32 -> index", "override prop this[key string] int32 -> 1")
    @InlineData("prop this[index int32] int32 -> index", "override prop this[key string] int32 -> 1")
    @InlineData(
        "open func Name(ref count int32) string { return \"\" }",
        "override func Name(count int32) string { return \"\" }"
    )
    @InlineData("open func Name[T]() int32 { return 1 }", "override func Name() string { return \"\" }")
    @InlineData("open prop this[in index int32] int32 -> 1", "override prop this[index int32] int32 -> 1")
    @InlineData("open prop Item int32 -> 1", "override prop this[index int32] int32 -> 1")
    func OverrideOfAnotherOverload_ReportsOnlyTheBase(member string, overriding string) {
        Assert.Equal(
            []string{"GS0113"},
            ErrorsOf("open class Lost : Missing { ${member} }", "class Named : Lost { ${overriding} }")
        )
    }

    /// The known member hides one of the unknown base: it is the same overload, or its kind has no overloads.
    @Theory
    @InlineData("open func Name() string { return \"\" }", "override func Name() int32 { return 1 }", "GS0185")
    @InlineData("func Name() string { return \"\" }", "override func Name() string { return \"\" }", "GS0184")
    @InlineData(
        "open prop this[index int32] int32 -> index",
        "override prop this[index int32] string -> \"\"",
        "GS0185"
    )
    @InlineData("open prop Size int32 -> 1", "override prop Size string -> \"\"", "GS0185")
    @InlineData("open event Closed EventHandler", "override event Closed Action", "GS0185")
    @InlineData(
        "open func Name[T](item T) string { return \"\" }",
        "override func Name[U](item U) int32 { return 1 }",
        "GS0185"
    )
    @InlineData(
        "open func Name(count int32) string { return \"\" }\nopen func Name() string { return \"\" }",
        "override func Name() int32 { return 1 }",
        "GS0185"
    )
    func OverrideOfAKnownMember_KeepsItsError(member string, overriding string, id string) {
        Assert.Equal(
            []string{"GS0113", id},
            ErrorsOf("open class Lost : Missing { ${member} }", "class Named : Lost { ${overriding} }")
        )
    }

    /// The known member is compared with the type arguments of its class.
    @Theory
    @InlineData("open func Name(item E) string { return \"\" }", "override func Name(item int32) int32 { return 1 }")
    @InlineData("open prop this[index E] int32 -> 1", "override prop this[index int32] string -> \"\"")
    func OverrideOfAKnownMemberOfAGenericClass_KeepsItsError(member string, overriding string) {
        Assert.Equal(
            []string{"GS0113", "GS0185"},
            ErrorsOf(
                "open class Lost { }\nopen class Box[E] : Missing { ${member} }",
                "class Named : Box[int32] { ${overriding} }"
            )
        )
    }

    /// The known member is compared with the type arguments of the class around its class, too.
    @Theory
    @InlineData("override func Name(item int32) int32 { return 1 }", "GS0113,GS0185")
    @InlineData("override func Name(item string) string { return item }", "GS0113")
    func OverrideInAClassNestedInAGenericClass_ComparesWithItsTypeArguments(overriding string, ids string) {
        Assert.Equal(
            ids.Split(','),
            ErrorsOf(
                "open class Lost { }\nclass Outer[E] {\nopen class Box : Missing {\n" +
                    "open func Name(item E) string { return \"\" }\n}\n}",
                "class Named : Outer[int32].Box { ${overriding} }"
            )
        )
    }

    /// The base clause of a struct names only interfaces, so no correction of it makes the struct an exception.
    @Theory
    @InlineData("struct Value : Missing { }", "func Run() { throw Value{} }", "GS0155")
    @InlineData("struct Value[E] : Missing { }", "func Run() { throw Value[int32]{} }", "GS0155")
    @InlineData("data struct Value(Size int32) : Missing { }", "func Run() { throw Value(1) }", "GS0155")
    @InlineData(
        "struct Value : Missing { }",
        "func Run(action Action) { try { action() } catch (Value) { Console.WriteLine() } }",
        "GS0706"
    )
    func UseOfAStructWithAnUnknownBase_KeepsItsError(declaration string, use string, id string) {
        Assert.Equal([]string{"GS0113", id}, ErrorsOf("open class Lost { }\n${declaration}", use))
    }

    /// Only the first entry of a base clause can name the base class, so an error in a later one leaves the base known.
    @Theory
    @InlineData("func Run() { throw Lost() }", "GS0155")
    @InlineData("func Run(action Action) { try { action() } catch (Lost) { Console.WriteLine() } }", "GS0706")
    @InlineData("class Named : Lost { override func Name() string { return \"\" } }", "GS0183")
    func UseOfAClassWithAnUnknownInterface_KeepsItsError(use string, id string) {
        Assert.Equal([]string{"GS0113", id}, ErrorsOf("interface Known { }\nopen class Lost : Known, Missing { }", use))
    }

    /// The base clause names a type that exists and cannot be the base class.
    @Theory
    @InlineData("open class Lost : Lost { }", "GS0378")
    @InlineData("open class Lost : Loop { }\nopen class Loop : Lost { }", "GS0381")
    @InlineData("open class Lost : Generic { }\nopen class Generic[E] { }", "GS0148")
    @InlineData("open class Lost : Closed { }\nclass Closed { }", "GS0181")
    func ThrowOfAClassWithARejectedBase_ReportsOnlyTheBase(declaration string, id string) {
        Assert.Equal([]string{id}, ErrorsOf(declaration, "func Run() { throw Lost() }"))
    }

    /// The base clause is right, so the class is known not to be an exception and to have no such member.
    @Theory
    @InlineData("open class Lost { }", "func Run() { throw Lost() }", "GS0155")
    @InlineData("open class Lost : Known { }\nopen class Known { }", "func Run() { throw Lost() }", "GS0155")
    @InlineData("open class Lost { }", "class Named : Lost { override func Name() string { return \"\" } }", "GS0183")
    func UseOfAClassWithAKnownBase_KeepsItsError(declaration string, use string, id string) {
        Assert.Equal([]string{id}, ErrorsOf(declaration, use))
    }

    shared {
        private func ErrorsOf(declaration string, use string) []string {
            let source = "package P\nimport System\n${declaration}\nopen class Derived : Lost { }\n${use}\n"
            return Compilation(SyntaxTree.Parse(SourceText.From(source)))
                .GetDiagnostics()
                .Select((diagnostic GSharp.Core.CodeAnalysis.Diagnostic) -> diagnostic.Id)
                .ToArray()
        }
    }
}
