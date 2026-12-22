// <copyright file="Issue6203NotGenericTypeArgumentsTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Linq
import Xunit

/// Issue #6203: type arguments on a function, method or type that is not generic report GS0643
/// (C# CS0308), not GS0148 with an expected count of 0. GS0148 stays for a generic function,
/// method or type that gets the wrong number of type arguments. A non-generic type that has a
/// same-named generic type gets GS0148 with the arity of the generic type (C# CS0305). A type
/// clause keeps GS0149.
open class Issue6203NotGenericTypeArgumentsTests {
    @Theory
    @InlineData("let k = Use[int32](x)", "[int32]", "Use") // a function
    @InlineData("let k = Use[int32, string](x)", "[int32, string]", "Use")
    @InlineData("let k = c.M[int32](x)", "[int32]", "M") // an instance method
    @InlineData("let k = C.S[int32](x)", "[int32]", "S") // a static method
    @InlineData("let k = c.Ext[int32](x)", "[int32]", "Ext") // an extension function
    @InlineData("let k = f[int32](x)", "[int32]", "f") // a function value
    @InlineData("Console.WriteLine[int32](x)", "[int32]", "WriteLine") // an imported static method
    @InlineData("let s = \"a\".Trim[int32]()", "[int32]", "Trim") // an imported instance method
    @InlineData("let p = Plain[int32]()", "[int32]", "Plain") // a class with an init
    @InlineData("let p = Prim[int32](x)", "[int32]", "Prim") // a class with a primary constructor
    @InlineData("let p = Pt[int32]{X: x}", "[int32]", "Pt") // a struct literal
    @InlineData("let sb = StringBuilder[int32]()", "[int32]", "StringBuilder") // an imported class
    @InlineData("let sb = System.Text.StringBuilder[int32]()", "[int32]", "StringBuilder")
    @InlineData("let ce = System.Text.StringBuilder.ChunkEnumerator[int32]()", "[int32]", "ChunkEnumerator")
    @InlineData("let h = Host.Inner[int32]()", "[int32]", "Inner") // a nested class
    @InlineData("let h = Host.Solo[int32]()", "[int32]", "Solo") // a top-level generic `Solo[T]` is not a sibling
    @InlineData("let k = Host.Kind[int32](x)", "[int32]", "Kind") // a nested enum conversion
    @InlineData("let o = Owner.Leaf[int32, int32]()", "[int32, int32]", "Leaf") // `Owner[T].Leaf[U]` has another owner
    @InlineData("let o = OpAlias[int32, int32]()", "[int32, int32]", "OpAlias") // the alias does not denote `Op[T]`
    @InlineData("let c = ClosedAlias[int32, int32]()", "[int32, int32]", "ClosedAlias") // a closed `GBox[int32]`
    func TypeArgumentsOnANonGenericCalleeOrType_ReportGS0643(statement string, span string, name string) {
        AssertSingleError(
            statement,
            "GS0643",
            span,
            "'" + name + "' is not generic and cannot be used with type arguments."
        )
    }

    @Theory
    @InlineData("let k = Gen[int32, int32](x)", "[int32, int32]", "Gen", int32(1)) // too many
    @InlineData("let k = Gen2[int32](x, x)", "[int32]", "Gen2", int32(2)) // too few
    @InlineData("let k = c.G[int32, int32](x)", "[int32, int32]", "G", int32(1))
    @InlineData("let k = c.G2[int32](x, x)", "[int32]", "G2", int32(2))
    @InlineData("let b = GBox[int32, int32]()", "[int32, int32]", "GBox", int32(1))
    @InlineData("let b = GPair[int32]()", "[int32]", "GPair", int32(2))
    @InlineData("let g = GPt[int32, int32]{X: x}", "[int32, int32]", "GPt", int32(1))
    @InlineData("let ys = List[int32, string]()", "[int32, string]", "List", int32(1))
    @InlineData("let d = Dictionary[int32]()", "[int32]", "Dictionary", int32(2))
    func WrongTypeArgumentCountOnAGenericCalleeOrType_ReportsGS0148(
        statement string,
        span string,
        name string,
        expectedCount int32
    ) {
        AssertSingleError(statement, "GS0148", span, WrongCountMessage(name, expectedCount, span))
    }

    @Theory
    @InlineData("let o = Op[int32, int32]()", "[int32, int32]", "Op", int32(1)) // `Op` and `Op[T]`
    @InlineData("let o = OpPt[int32, int32]{X: x}", "[int32, int32]", "OpPt", int32(1))
    @InlineData(
        "let o = Tri[int32]()",
        "[int32]",
        "Tri",
        int32(2)
    ) // the lowest arity of `Tri[X, Y]` and `Tri[X, Y, Z]`
    @InlineData("let h = Host.Twin[int32, int32]()", "[int32, int32]", "Twin", int32(1))
    // #6289: nested-type lookup filters by arity before hiding, so `DerivedRack.Slot[int32, int32]()` reaches
    // the inherited `BaseRack.Slot[T]` and reports its arity.
    @InlineData("let s = DerivedRack.Slot[int32, int32]()", "[int32, int32]", "Slot", int32(1))
    // #6283: extension methods join the candidate set alongside instance methods, so `c.Hidden[int32, int32](x)`
    // reaches `func (c C) Hidden[T](x T) T` and reports its arity.
    @InlineData("let k = c.Hidden[int32, int32](x)", "[int32, int32]", "Hidden", int32(1))
    @InlineData("let b = Big[int32]()", "[int32]", "Big", int32(17)) // no limit on the number of type parameters
    @InlineData(
        "let i = ItemAlias[int32, int32]()",
        "[int32, int32]",
        "ItemAlias",
        int32(1)
    ) // reaches `Shelf.ItemAlias[T]`
    @InlineData("let t = Task[int32, int32](nil)", "[int32, int32]", "Task", int32(1)) // `Task` and `Task<TResult>`
    // A source generic type with the name of a non-generic imported class (`System.Range`, `System.Random`,
    // `System.Version`, `System.Index`).
    @InlineData("let r = Range[int32, int32, int32]()", "[int32, int32, int32]", "Range", int32(1))
    @InlineData("let r = Random[int32]()", "[int32]", "Random", int32(2))
    @InlineData("let v = Version[int32, int32]()", "[int32, int32]", "Version", int32(1))
    @InlineData("let i = Index[int32, int32](x)", "[int32, int32]", "Index", int32(1)) // a primary constructor
    @InlineData("let t = System.Threading.Tasks.Task[int32, int32](nil)", "[int32, int32]", "Task", int32(1))
    func ANonGenericTypeWithAGenericNamesake_ReportsGS0148WithTheGenericArity(
        statement string,
        span string,
        name string,
        expectedCount int32
    ) {
        AssertSingleError(statement, "GS0148", span, WrongCountMessage(name, expectedCount, span))
    }

    @Theory
    @InlineData("import Q\n\n")
    @InlineData("")
    func AnAliasOfANonGenericTypeOfAnotherPackage_ReportsGS0643(imports string) {
        // In package R, `Op` with type arguments reaches only the alias of `Q.Op`, not `Q.Op[T]`.
        AssertCrossPackageError(
            []string{"package Q\n\nclass Op {\n    init() {}\n}\n\nclass Op[T] {\n    init() {}\n}\n"},
            imports + "type Op = Q.Op\n",
            "let o = Op[int32, int32]()",
            "GS0643",
            "'Op' is not generic and cannot be used with type arguments."
        )
    }

    @Theory
    @InlineData("ItemAlias")
    @InlineData("Item") // an alias with the name of its target
    func AnAliasOfANestedTypeOfAnotherPackage_ReportsGS0643(alias string) {
        // In package R, the alias with type arguments reaches only the alias of `Shelf.Item`, not the
        // nested `Shelf.ItemAlias[T]` or `Shelf.Item[T]` of package Q.
        AssertCrossPackageError(
            []string{ShelfLibrary},
            "import Q\n\ntype " + alias + " = Shelf.Item\n",
            "let i = " + alias + "[int32, int32]()",
            "GS0643",
            "'" + alias + "' is not generic and cannot be used with type arguments."
        )
    }

    @Fact
    func ANestedTypeOfAnotherPackageAfterItsContainer_ReportsGS0148WithTheGenericArity() {
        // `Shelf.Item` with type arguments reaches the nested `Shelf.Item[T]`, also next to an alias.
        AssertCrossPackageError(
            []string{ShelfLibrary},
            "import Q\n\ntype Item = Shelf.Item\n",
            "let i = Shelf.Item[int32, int32]()",
            "GS0148",
            "Generic function 'Item' requires 1 type arguments but was given 2."
        )
    }

    @Fact
    func ASourceGenericTypeNamedLikeAnImportedClass_ReportsGS0148WithItsArity() {
        // `import System.Text` brings the non-generic `StringBuilder`; the name still denotes the source
        // `StringBuilder[A, B]`.
        let statement = "let b = StringBuilder[int32]()"
        AssertSingleErrorIn(
            "package P\n\nimport System.Text\n\nclass StringBuilder[A, B] {\n    init() {}\n}\n\nfunc F() {\n    " +
                statement +
                "\n}\n",
            statement,
            "GS0148",
            "[int32]",
            "Generic function 'StringBuilder' requires 2 type arguments but was given 1."
        )
    }

    @Theory
    @InlineData("let o = Op[int32, int32]()", "Op")
    @InlineData("let o = OpPt[int32, int32]{X: 1}", "OpPt")
    func AGenericNameThatIsAmbiguousAcrossImports_ReportsGS0148WithTheGenericArity(statement string, name string) {
        // `Q1` and `Q2` both declare `Op[T]` and `OpPt[T]`, so the name is ambiguous at arity 1, but it still
        // denotes a generic type.
        AssertCrossPackageError(
            []string{
                "package Q1\n\nclass Op {\n    init() {}\n}\n\nclass Op[T] {\n    init() {}\n}\n\nstruct OpPt {\n    var X int32\n}\n\nstruct OpPt[T] {\n    var X T\n}\n",
                "package Q2\n\nclass Op[T] {\n    init() {}\n}\n\nstruct OpPt[T] {\n    var X T\n}\n"
            },
            "import Q1\nimport Q2\n",
            statement,
            "GS0148",
            "Generic function '" + name + "' requires 1 type arguments but was given 2."
        )
    }

    @Theory
    @InlineData("var p Plain[int32]? = nil", "Plain")
    @InlineData("let t = typeof(Plain[int32])", "Plain")
    @InlineData("var s StringBuilder[int32]? = nil", "StringBuilder")
    func TypeClausesOnANonGenericType_KeepGS0149(statement string, span string) {
        AssertSingleError(statement, "GS0149", span, "Type '" + span + "' is not generic.")
    }

    shared {
        private func WrongCountMessage(name string, expectedCount int32, span string) string {
            let givenCount = span.Split(',').Length
            return "Generic function '" +
                name +
                "' requires " +
                expectedCount.ToString() +
                " type arguments but was given " +
                givenCount.ToString() +
                "."
        }

        private let ShelfLibrary string = `package Q

class Shelf {
    class Item {
        init() {}
    }
    class Item[T] {
        init() {}
    }
    class ItemAlias[T] {
        init() {}
    }
}
`

        private func AssertCrossPackageError(
            libraries []string,
            declarations string,
            statement string,
            id string,
            message string
        ) {
            let source = "package R\n\n" + declarations + "\nfunc F() {\n    " + statement + "\n}\n"
            let tree = SyntaxTree.Parse(SourceText.From(source, "r.gs"))
            let error = Assert.Single(
                Compilation(
                    libraries
                        .Select((library string, i int32) -> SyntaxTree.Parse(SourceText.From(library, "q${i}.gs")))
                        .Append(tree)
                        .ToArray()
                )
                    .GetDiagnostics()
                    .Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            )
            Assert.Equal(id, error.Id)
            Assert.Equal("r.gs", error.Location.FileName)
            Assert.Equal(
                source.IndexOf(statement, StringComparison.Ordinal) + statement.IndexOf("[", StringComparison.Ordinal),
                error.Location.Span.Start
            )
            Assert.Equal("[int32, int32]", source.Substring(error.Location.Span.Start, error.Location.Span.Length))
            Assert.Equal(message, error.Message)
        }

        private func AssertSingleError(statement string, id string, span string, message string) -> AssertSingleErrorIn(
            Declarations + "\nfunc F(c C, f (int32) -> int32) {\n    let x = 1\n    " + statement + "\n}\n",
            statement,
            id,
            span,
            message
        )

        private func AssertSingleErrorIn(source string, statement string, id string, span string, message string) {
            let tree = SyntaxTree.Parse(SourceText.From(source, "issue6203.gs"))
            let error = Assert.Single(
                Compilation(tree).GetDiagnostics().Where((d Diagnostic) -> d.Severity == DiagnosticSeverity.Error)
            )
            Assert.Equal(id, error.Id)
            Assert.Equal(
                source.IndexOf(statement, StringComparison.Ordinal) + statement.IndexOf(span, StringComparison.Ordinal),
                error.Location.Span.Start
            )
            Assert.Equal(span, source.Substring(error.Location.Span.Start, error.Location.Span.Length))
            Assert.Equal(message, error.Message)
        }

        private let Declarations string = `package P

import System
import System.Collections.Generic
import System.Text
import System.Threading.Tasks

func Use(x int32) int32 -> x
func Gen[T](x T) T -> x
func Gen2[A, B](a A, b B) A -> a

class C {
    func M(x int32) int32 -> x
    func Hidden(x int32) int32 -> x
    func G[T](x T) T -> x
    func G2[A, B](a A, b B) A -> a
    shared {
        func S(x int32) int32 -> x
    }
}

func (c C) Ext(x int32) int32 -> x
func (c C) Hidden[T](x T) T -> x

open class BaseRack {
    class Slot[T] {
        init() {}
    }
}

class DerivedRack : BaseRack {
    class Slot {
        init() {}
    }
}

class Range[T] {
    init() {}
}

class Range[A, B] {
    init() {}
}

class Random[A, B] {
    init() {}
}

class Version[T] {
    init() {}
}

class Index[T](x int32) {}

class Plain {
    init() {}
}

class Prim(x int32) {}

struct Pt {
    var X int32
}

struct GPt[T] {
    var X T
}

class GBox[T] {
    init() {}
}

class GPair[A, B] {
    init() {}
}

class Op {
    init() {}
}

class Op[T] {
    init() {}
}

type OpAlias = Op

type ClosedAlias = GBox[int32]

class Shelf {
    class Item {
        init() {}
    }
    class ItemAlias[T] {
        init() {}
    }
}

type ItemAlias = Shelf.Item

class Big {
    init() {}
}

class Big[T1, T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12, T13, T14, T15, T16, T17] {
    init() {}
}

struct OpPt {
    var X int32
}

struct OpPt[T] {
    var X T
}

class Tri {
    init() {}
}

class Tri[X, Y] {
    init() {}
}

class Tri[X, Y, Z] {
    init() {}
}

class Host {
    enum Kind { First }
    class Inner {
        init() {}
    }
    class Solo {
        init() {}
    }
    class Twin {
        init() {}
    }
    class Twin[T] {
        init() {}
    }
}

class Solo[T] {
    init() {}
}

class Owner {
    class Leaf {
        init() {}
    }
}

class Owner[T] {
    class Leaf[U] {
        init() {}
    }
}
`
    }
}
