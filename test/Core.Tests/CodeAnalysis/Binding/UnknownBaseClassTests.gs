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
