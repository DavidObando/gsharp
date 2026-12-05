package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import GsCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GsSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import System
import System.Collections.Generic
import System.Linq
import Xunit

/// Issue #6395: `List[string]` binds to the closed metadata type and `List[string?]`
/// to a symbolic construction. Runtime equivalence that ignores reference
/// nullability must treat them as one runtime type, at the top level and inside
/// a tuple, and must still separate different runtime types.
class Issue6395ClosedAndSymbolicImportedEquivalenceTests {
    @Fact
    func ClosedAndNullableSymbolicConstructions_AreRuntimeEquivalent() {
        let types = BindGlobals(`var closed List[string] = List[string]()
var annotated List[string?] = List[string?]()
var closedTuple (int32, List[string]) = (1, List[string]())
var annotatedTuple (int32, List[string?]) = (1, List[string?]())
var other List[object?] = List[object?]()
var otherTuple (int64, List[string?]) = (1, List[string?]())
`)
        let closed = types["closed"]
        let annotated = types["annotated"]
        Assert.True(closed is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: true}})
        Assert.True(annotated is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}})
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closed, annotated))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(annotated, closed))
        Assert.True(
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(types["closedTuple"], types["annotatedTuple"])
        )
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closed, types["other"]))
        Assert.False(
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(types["closedTuple"], types["otherTuple"])
        )
    }

    @Fact
    func ClosedConstruction_IsNotEquivalentToASameCompilationArgument() {
        let types = BindGlobals(`class Node {
}

var closed List[object] = List[object]()
var nodes List[Node?] = List[Node?]()
`)
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(types["closed"], types["nodes"]))
    }

    private func BindGlobals(source string) Dictionary[string, TypeSymbol] {
        using let resolver = ReferenceResolver.WithReferences(Array.Empty[string]())
        let compilation = GsCompilation(
            resolver,
            GsSyntaxTree.Parse(SourceText.From("import System.Collections.Generic\n" + source))
        )
        let scope_ = compilation.GlobalScope
        Assert.DoesNotContain(scope_.Diagnostics, (d GSharp.Core.CodeAnalysis.Diagnostic) -> d.IsError)
        let types = Dictionary[string, TypeSymbol](StringComparer.Ordinal)
        for variable in scope_.Variables {
            types[variable.Name] = variable.Type
        }
        return types
    }
}
