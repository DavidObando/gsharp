// <copyright file="Issue5144HandlesHotpathPerfTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text
import Xunit

/// ADR-0209 (#5144): regression and work-count tests for hot-path Binding/Emit optimizations
/// (body-binding native-protocol memoization, non-interface protocol fast path, O(1) cross-package
/// extension lookup, O(1) built-in ownership fast paths, and narrowing pure-leaf alias skipping).
class Issue5144HandlesHotpathPerfTests {
    @Fact
    func BodyBindingMemo_TypePatternsAndMethodGroups_WalkEachDeclaredTypeOnce() {
        let small = BindWithBodyMemoCounts(BuildPatternAndMethodGroupSource(2))
        let large = BindWithBodyMemoCounts(BuildPatternAndMethodGroupSource(80))
        Assert.True(small.Walks > 0, "expected body memo to perform initial declared-type walks")
        Assert.True(large.Hits > small.Hits, "more type patterns and method groups must hit the body memo")
        Assert.Equal(small.Walks, large.Walks)
    }

    @Fact
    func BodyBindingMemo_RichAnonymousObject_AfterWarmMemo_StillReportsGS0629OnEscape() {
        const Source = `package ProtoWarmMemoEscape
protocol P {
    func Read() int32;
}
struct Impl {
    func Read() int32 -> 1
}
open class BaseNode {
    public let Next BaseNode?
    public init(next BaseNode? = nil) { Next = next }
}
class DerivedNode : BaseNode {
    public let Value int32
    public init(value int32) : base(nil) { Value = value }
}
interface IHelper {
    func Helper() int32;
}
private func WarmMemo(n BaseNode) int32 {
    if n is DerivedNode d {
        return d.Value
    }
    return 0
}
private func Escape() object {
    let p P = Impl{}
    let rich = object {
        func Helper() int32 -> p.Read()
        func Run() IHelper -> adapt[IHelper](this)
    }
    return rich
}
`
        let tree = SyntaxTree.Parse(SourceText.From(Source))
        Assert.Empty(tree.Diagnostics)
        let diagnostics = Compilation(tree){IsLibrary = true}
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.IsError)
            .ToArray()
        let escapeReturnStart = Source.IndexOf("return rich", StringComparison.Ordinal)
        Assert.True(escapeReturnStart >= 0)
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0629" && d.Location.Span.Start >= escapeReturnStart)
    }

    @Fact
    func NativeProtocolSafety_IsProtocol_HandleBackedAndNonInterfaceFastPathParity() {
        let source = `package ProtoQueryParity
protocol IProto {
    func Ping() int32;
}
interface IRegular {
    func Pong() int32;
}
class Box {
    public let Value int32 = 1
}
`
        using let resolver = ReferenceResolver.Default()
        let tree = SyntaxTree.Parse(SourceText.From(source))
        Assert.Empty(tree.Diagnostics)
        let globalScope = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
        Assert.Empty(globalScope.Diagnostics)
        let proto = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IProto")
        let regular = globalScope.Interfaces.Single((i InterfaceSymbol) -> i.Name == "IRegular")
        let box = globalScope.Structs.Single((s StructSymbol) -> s.Name == "Box")

        Assert.True(NativeProtocolSafety.IsProtocol(proto))
        Assert.Equal(proto, NativeProtocolOperations.GetProtocol(proto))
        Assert.Equal(proto, NativeProtocolOperations.GetProtocol(NullableTypeSymbol.Get(proto)))
        Assert.False(NativeProtocolSafety.IsProtocol(NullableTypeSymbol.Get(proto)))
        Assert.False(NativeProtocolSafety.IsProtocol(ByRefTypeSymbol.Get(proto)))
        Assert.False(NativeProtocolSafety.IsProtocol(regular))
        Assert.Null(NativeProtocolOperations.GetProtocol(regular))
        Assert.False(NativeProtocolSafety.IsProtocol(box))
        Assert.Null(NativeProtocolOperations.GetProtocol(box))
        Assert.False(NativeProtocolSafety.IsProtocol(TypeSymbol.Int32))
        Assert.False(NativeProtocolSafety.IsProtocol(TypeSymbol.String))
        Assert.False(NativeProtocolSafety.IsProtocol(TypeSymbol.Object))

        let set = BuildCoreImageSet()
        let stringMeta = RequireWellKnown(set, "System.String")
        let iDisposableMeta = RequireWellKnown(set, "System.IDisposable")
        let iEnumerableDef = RequireWellKnown(set, "System.Collections.Generic.IEnumerable`1")
        let iEnumerableInt = set.GetConstructed(iEnumerableDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))

        Assert.False(NativeProtocolSafety.IsProtocol(stringMeta))
        Assert.False(NativeProtocolSafety.IsProtocol(iDisposableMeta))
        Assert.False(NativeProtocolSafety.IsProtocol(iEnumerableDef))
        Assert.False(NativeProtocolSafety.IsProtocol(iEnumerableInt))
        Assert.False(NativeProtocolSafety.ContainsSavedProtocol(stringMeta))
        Assert.False(NativeProtocolSafety.ContainsSavedProtocol(iEnumerableInt))
        Assert.False(NativeProtocolSafety.ContainsSavedProtocol(SliceTypeSymbol.Get(TypeSymbol.Int32)))
        Assert.True(NativeProtocolSafety.ContainsSavedProtocol(SliceTypeSymbol.Get(proto)))
    }

    @Fact
    func BoundScope_CrossPackageQualifiedExtensions_ResolveAccuratelyViaSimpleNameIndex() {
        let treeA = SyntaxTree.Parse(SourceText.From(`package ExtPkgA
public func (self int32) Tag(x int32) int32 -> self + x
`))
        let treeB = SyntaxTree.Parse(SourceText.From(`package ExtPkgB
public func (self string) Tag(x string) int32 -> self.Length + x.Length
`))
        let treeC = SyntaxTree.Parse(SourceText.From(`package ExtPkgC
public func UseAll() int32 {
    let a = (5).Tag(1)
    let b = "hi".Tag("abc")
    return a + b
}
`))
        Assert.Empty(treeA.Diagnostics)
        Assert.Empty(treeB.Diagnostics)
        Assert.Empty(treeC.Diagnostics)
        let compilation = Compilation(treeA, treeB, treeC){IsLibrary = true}
        let errors = compilation.GetDiagnostics().Where((d Diagnostic) -> d.IsError).ToArray()
        Assert.Empty(errors)
    }

    @Fact
    func OwnerImageSetFastPaths_BuiltInAndHandleBacked_ReturnExpectedResults() {
        let set = BuildCoreImageSet()
        let stringMeta = RequireWellKnown(set, "System.String")
        let listDef = RequireWellKnown(set, "System.Collections.Generic.List`1")
        let listInt = set.GetConstructed(listDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
        let sliceBuiltIn = SliceTypeSymbol.Get(TypeSymbol.Int32)
        let sliceMeta = SliceTypeSymbol.Get(stringMeta)
        let tupleBuiltIn = TupleTypeSymbol.Get(ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.Bool))

        Assert.False(ConversionMetadataHelpers.TryGetOwnerImageSet(TypeSymbol.Int32, out _))
        Assert.False(ConversionMetadataHelpers.TryGetOwnerImageSet(sliceBuiltIn, out _))
        Assert.False(ConversionMetadataHelpers.TryGetOwnerImageSet(tupleBuiltIn, out _))
        Assert.True(ConversionMetadataHelpers.TryGetOwnerImageSet(stringMeta, out var foundStringSet))
        Assert.Same(set, foundStringSet)
        Assert.True(ConversionMetadataHelpers.TryGetOwnerImageSet(listInt, out var foundListSet))
        Assert.Same(set, foundListSet)
        Assert.True(ConversionMetadataHelpers.TryGetOwnerImageSet(sliceMeta, out var foundSliceSet))
        Assert.Same(set, foundSliceSet)

        Assert.False(MethodBodyHandleQueries.TryFindAnyOwnerImageSet(TypeSymbol.Int32, out _))
        Assert.False(MethodBodyHandleQueries.TryFindAnyOwnerImageSet(sliceBuiltIn, out _))
        Assert.True(MethodBodyHandleQueries.TryFindAnyOwnerImageSet(sliceMeta, out var mbSet))
        Assert.Same(set, mbSet)

        Assert.Null(MetadataSymbolEmitter.TryGetOwnerImageSet(TypeSymbol.Int32))
        Assert.Null(MetadataSymbolEmitter.TryGetOwnerImageSet(sliceBuiltIn))
        Assert.Same(set, MetadataSymbolEmitter.TryGetOwnerImageSet(stringMeta))

        Assert.False(MemberLookupHandleQueries.ContainsHandleBackedSymbol(TypeSymbol.Int32))
        Assert.False(MemberLookupHandleQueries.ContainsHandleBackedSymbol(sliceBuiltIn))
        Assert.True(MemberLookupHandleQueries.ContainsHandleBackedSymbol(sliceMeta))
    }

    @Fact
    func StatementBinder_PureLeafEntryAliasesAndConditionScan_PreserveCallableAliasAndNarrowingSoundness() {
        const Source = `package NarrowingLeafPerf
class Holder {
    public var Text string?
    public init(text string?) { Text = text }
}
private func Run(h Holder, ext () -> void) int32 {
    let a = 1
    let b = "ok"
    var cb () -> void = () -> {}
    if h.Text != nil {
        cb = ext
        cb()
        // Calling external callable must invalidate member narrowing on h.Text (GS0158).
        return h.Text.Length + a + b.Length
    }
    return 0
}
`
        let tree = SyntaxTree.Parse(SourceText.From(Source))
        Assert.Empty(tree.Diagnostics)
        let diagnostics = Compilation(tree){IsLibrary = true}
            .GetDiagnostics()
            .Where((d Diagnostic) -> d.IsError)
            .ToArray()
        Assert.Contains(diagnostics, (d Diagnostic) -> d.Id == "GS0158")
    }

    private data struct BodyMemoCounts(Walks int64, Hits int64)

    shared {
        private func BuildPatternAndMethodGroupSource(repetitions int32) string {
            let sb = StringBuilder()
            sb.AppendLine("package BodyMemoScale")
            sb.AppendLine("import System")
            sb.AppendLine("open class Node {")
            sb.AppendLine("    public let Child Node?")
            sb.AppendLine("    public init(child Node? = nil) { Child = child }")
            sb.AppendLine("}")
            sb.AppendLine("class Leaf : Node {")
            sb.AppendLine("    public let Value int32")
            sb.AppendLine("    public init(value int32) : base(nil) { Value = value }")
            sb.AppendLine("    private func Helper(x int32) int32 -> x + Value")
            sb.AppendLine("    public func Evaluate(n Node) int32 {")
            sb.AppendLine("        var sum int32 = 0")
            for var i = 0; i < repetitions; i++ {
                sb.AppendLine("        if n is Leaf l${i} {")
                sb.AppendLine("            let fn (int32) -> int32 = this.Helper")
                sb.AppendLine("            sum = sum + fn(l${i}.Value)")
                sb.AppendLine("        }")
            }
            sb.AppendLine("        return sum")
            sb.AppendLine("    }")
            sb.AppendLine("}")
            return sb.ToString()
        }

        private func BindWithBodyMemoCounts(source string) BodyMemoCounts {
            using let measurements = CompilationMeasurements.Start("issue5144-body-memo")
            let tree = SyntaxTree.Parse(SourceText.From(source))
            Assert.Empty(tree.Diagnostics)
            let globalScope = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            Assert.Empty(globalScope.Diagnostics)
            let program = Binder.BindProgram(globalScope)
            Assert.Empty(program.Diagnostics)
            return BodyMemoCounts(
                measurements.GetCounter("nativeprotocol.body-memo-walks"),
                measurements.GetCounter("nativeprotocol.body-memo-hits")
            )
        }

        private func BuildCoreImageSet() ReferenceImageSet {
            let builder = ImmutableArray.CreateBuilder[ReferenceImage]()
            let coreAsm = typeof(object).Assembly
            let coreBytes = File.ReadAllBytes(coreAsm.Location)
            builder.Add(ReferenceImage(coreBytes, coreAsm.Location, isSearched: true))
            let runtimeAsm = System.Reflection.Assembly.Load("System.Runtime")
            if !string.IsNullOrEmpty(runtimeAsm.Location) && File.Exists(runtimeAsm.Location) && !string.Equals(
                runtimeAsm.Location,
                coreAsm.Location,
                StringComparison.OrdinalIgnoreCase
            ) {
                builder.Add(
                    ReferenceImage(File.ReadAllBytes(runtimeAsm.Location), runtimeAsm.Location, isSearched: true)
                )
            }
            return ReferenceImageSet(builder.ToImmutable())
        }

        private func RequireWellKnown(set ReferenceImageSet, fullName string) MetadataTypeSymbol {
            let resolved = set.WellKnown.TryGet(fullName) ?? set.TryResolveName(fullName)
            Assert.NotNull(resolved)
            let symbol = set.GetTypeSymbol(resolved!!)
            Assert.NotNull(symbol)
            return symbol!!
        }
    }
}
