package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import GsCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GsSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import System
import System.Collections.Generic
import System.Collections.Immutable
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

    /// A value-type `T?` in the symbolic construction must match `Nullable<T>` in the closed
    /// CLR arguments. It does not block the comparison, and it is not erased to `T`.
    @Fact
    func ValueNullableArguments_MatchTheClosedNullableArgument() {
        let types = BindGlobals(
            `var closed List[KeyValuePair[int32?, List[string]]] = List[KeyValuePair[int32?, List[string]]]()
var annotated List[KeyValuePair[int32?, List[string?]]] = List[KeyValuePair[int32?, List[string?]]]()
var plainKey List[KeyValuePair[int32, List[string?]]] = List[KeyValuePair[int32, List[string?]]]()
var closedTuple List[(int32?, string)] = List[(int32?, string)]()
var annotatedTuple List[(int32?, string?)] = List[(int32?, string?)]()
var plainTuple List[(int32, string?)] = List[(int32, string?)]()
`
        )
        let closed = types["closed"]
        Assert.True(closed is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: true}})
        Assert.True(types["annotated"] is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}})
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closed, types["annotated"]))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(types["annotated"], closed))
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closed, types["plainKey"]))
        Assert.True(
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(types["closedTuple"], types["annotatedTuple"])
        )
        Assert.False(
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(types["closedTuple"], types["plainTuple"])
        )
    }

    /// Arrays match by shape and element, so a value-type `T?` element is matched
    /// against `Nullable<T>`. A tuple longer than seven elements matches through its
    /// `TRest` chain. The closed side comes from metadata, as a member signature
    /// imports it; source binds these annotated shapes symbolically on both sides.
    @Fact
    func MetadataArrayAndLongTupleArguments_MatchTheClosedArguments() {
        let types = BindGlobals(
            `var annotatedArray List[KeyValuePair[[]int32?, List[string?]]] = List[KeyValuePair[[]int32?, List[string?]]]()
var plainArray List[KeyValuePair[[]int32, List[string?]]] = List[KeyValuePair[[]int32, List[string?]]]()
var annotatedLong List[KeyValuePair[int32, (int32, int32, int32, int32, int32, int32, int32, int32, List[string?])]] = List[KeyValuePair[int32, (int32, int32, int32, int32, int32, int32, int32, int32, List[string?])]]()
var otherLong List[KeyValuePair[int32, (int32, int32, int32, int32, int32, int32, int32, int64, List[string?])]] = List[KeyValuePair[int32, (int32, int32, int32, int32, int32, int32, int32, int64, List[string?])]]()
`
        )
        let closedArray = TypeSymbol.FromClrType(typeof(List[KeyValuePair[[]int32?, List[string]]]))
        let closedLong = TypeSymbol.FromClrType(
            typeof(List[KeyValuePair[int32, (int32, int32, int32, int32, int32, int32, int32, int32, List[string])]])
        )
        Assert.True(closedArray is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: true}})
        Assert.True(closedLong is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: true}})
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedArray, types["annotatedArray"]))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(types["annotatedArray"], closedArray))
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedArray, types["plainArray"]))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedLong, types["annotatedLong"]))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(types["annotatedLong"], closedLong))
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedLong, types["otherLong"]))
    }

    /// Sequence, map and function shapes match their CLR generic definition and
    /// arguments, so a value-type `T?` component matches `Nullable<T>`. A function that
    /// returns `void` matches `System.Action`. The closed side comes from metadata.
    @Fact
    func MetadataSequenceMapAndFunctionArguments_MatchTheClosedArguments() {
        let types = BindGlobals(
            `var sequenceKey List[KeyValuePair[sequence[int32?], List[string?]]] = List[KeyValuePair[sequence[int32?], List[string?]]]()
var plainSequenceKey List[KeyValuePair[sequence[int32], List[string?]]] = List[KeyValuePair[sequence[int32], List[string?]]]()
var mapKey List[KeyValuePair[map[string, int32?], List[string?]]] = List[KeyValuePair[map[string, int32?], List[string?]]]()
var functionKey List[KeyValuePair[(int32?) -> bool, List[string?]]] = List[KeyValuePair[(int32?) -> bool, List[string?]]]()
var actionKey List[KeyValuePair[(int32?) -> void, List[string?]]] = List[KeyValuePair[(int32?) -> void, List[string?]]]()
`
        )
        let closedSequence = TypeSymbol.FromClrType(typeof(List[KeyValuePair[IEnumerable[int32?], List[string]]]))
        let closedMap = TypeSymbol.FromClrType(typeof(List[KeyValuePair[Dictionary[string, int32?], List[string]]]))
        let closedFunction = TypeSymbol.FromClrType(typeof(List[KeyValuePair[Func[int32?, bool], List[string]]]))
        let closedAction = TypeSymbol.FromClrType(typeof(List[KeyValuePair[Action[int32?], List[string]]]))
        Assert.True(closedSequence is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: true}})
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedSequence, types["sequenceKey"]))
        Assert.False(
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedSequence, types["plainSequenceKey"])
        )
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedMap, types["mapKey"]))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedFunction, types["functionKey"]))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedAction, types["actionKey"]))
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closedFunction, types["actionKey"]))
    }

    /// An imported signature can wrap an argument as a platform type (`T!`). The wrapper
    /// erases, so a platform-wrapped `[,]int32?` matches `Nullable<int>[,]`, while the
    /// value-type `int32?` inside it is still distinct from `int32`.
    @Fact
    func PlatformWrappedArrayArgument_MatchesTheClosedArgument() {
        let types = BindGlobals("var annotatedList List[string?] = List[string?]()\n")
        let nullableInt = NullableTypeSymbol.Get(TypeSymbol.Int32)
        let closedClr = typeof(KeyValuePair[_, _]).MakeGenericType(
            typeof(int32?).MakeArrayType(2),
            typeof(List[string])
        )
        let closed = TypeSymbol.FromClrType(closedClr)
        Assert.True(closed is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: true}})
        let wrapped = ImportedTypeSymbol.GetConstructed(
            closedClr,
            typeof(KeyValuePair[_, _]),
            ImmutableArray.Create[TypeSymbol](
                PlatformTypeSymbol.Get(RectangularArrayTypeSymbol.Get(nullableInt, 2)),
                types["annotatedList"]
            )
        )
        let wrappedPlain = ImportedTypeSymbol.GetConstructed(
            closedClr,
            typeof(KeyValuePair[_, _]),
            ImmutableArray.Create[TypeSymbol](
                PlatformTypeSymbol.Get(RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2)),
                types["annotatedList"]
            )
        )
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closed, wrapped))
        Assert.True(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(wrapped, closed))
        Assert.False(TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(closed, wrappedPlain))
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
