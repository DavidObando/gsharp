// <copyright file="InterfaceAdaptationReviewTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import Xunit

class InterfaceAdaptationReviewTests {
    @Theory
    @InlineData(`interface ILeft { func Read() int32; }
interface IRight { func Read() int32; }
interface IBoth : ILeft, IRight { }`)
    @InlineData(`interface IGeneric[T, Unused] { func Read() T; }
interface IBoth : IGeneric[int32, string], IGeneric[int32, bool] { }`)
    @InlineData(`interface IRoot { func Read() int32; }
interface ILeft : IRoot { func Read() int32; }
interface IRight : IRoot { func Read() int32; }
interface IBoth : ILeft, IRight { }`)
    func IndependentInheritedInterfaceSlotsDiagnoseAmbiguity(interfaces string) {
        let source = "package IndependentSlots\n" + interfaces + `
interface Reader { func Read() int32; }
func Bad(source IBoth) Reader { return adapt[Reader](source) }`
        let tree = SyntaxTree.Parse(source)
        let global = GSharp.Core.CodeAnalysis.Binding.Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(global.Diagnostics)
        let program = GSharp.Core.CodeAnalysis.Binding.Binder.BindProgram(global, references: nil)
        let diagnostic = Assert.Single(program.Diagnostics)
        Assert.Equal("GS0606", diagnostic.Id)
        Assert.Contains("ambiguous", diagnostic.Message)
        Assert.Equal(source.IndexOf("adapt", StringComparison.Ordinal), diagnostic.Location.Span.Start)
        Assert.Equal("adapt[Reader](source)", diagnostic.Location.Text!!.ToString(diagnostic.Location.Span))
    }

    @Theory
    @InlineData("int32", "ref int32")
    @InlineData("ref int32", "ref readonly int32")
    @InlineData("string", "string?")
    func InheritedInterfaceReturnRefKindsAndNullabilityRemainDistinct(firstReturn string, secondReturn string) {
        let tree = SyntaxTree.Parse(`package DistinctReturnShapes
interface IFirst { func Read() ` + firstReturn + `; }
interface ISecond { func Read() ` + secondReturn + `; }
interface IBoth : IFirst, ISecond { }
func First(source IBoth) IFirst { return adapt[IFirst](source) }
func Second(source IBoth) ISecond { return adapt[ISecond](source) }`)
        let global = GSharp.Core.CodeAnalysis.Binding.Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(global.Diagnostics)
        let program = GSharp.Core.CodeAnalysis.Binding.Binder.BindProgram(global, references: nil)
        Assert.Empty(program.Diagnostics)
        let methods = program
            .Structs
            .Where((type StructSymbol) -> type.Name.StartsWith("<>Adapter", StringComparison.Ordinal))
            .SelectMany(
                func (type StructSymbol) IEnumerable[FunctionSymbol] {
                    return type.Methods
                }
            )
            .ToArray()
        Assert.Equal(2, methods.Length)
        Assert.False(methods[0].ReturnRefKind == methods[1].ReturnRefKind && methods[0].Type == methods[1].Type)
    }

    @Fact
    func RichBaseArgumentHeapRetentionRejectsRefAndRefLikeShapes() {
        let refConstructor ConstructorInfo? = typeof(RefConstructorBase).GetConstructor(
            []Type{typeof(int32).MakeByRefType()}
        )
        Assert.NotNull(refConstructor)
        let refInitializer = BaseConstructorInitializer(
            ImmutableArray[BoundExpression].Empty,
            refConstructor!!,
            ImmutableArray.Create(RefKind.Ref)
        )
        Assert.True(
            GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .IsUnsupportedRichBaseArgument(refInitializer, argumentIndex: 0, TypeSymbol.Int32)
        )
        let valueConstructor ConstructorInfo? = typeof(ValueConstructorBase).GetConstructor([]Type{typeof(int32)})
        Assert.NotNull(valueConstructor)
        let valueInitializer = BaseConstructorInitializer(ImmutableArray[BoundExpression].Empty, valueConstructor!!)
        Assert.False(
            GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .IsUnsupportedRichBaseArgument(valueInitializer, argumentIndex: 0, TypeSymbol.Int32)
        )
        Assert.True(
            GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .IsUnsupportedRichBaseArgument(
                    valueInitializer,
                    argumentIndex: 0,
                    TypeSymbol.FromClrType(typeof(ReadOnlySpan[int32]))
                )
        )
    }

    @Fact
    func BodiesWithRichOrAdapterSynthesisBypassIncrementalBodyReuse() {
        let tree = SyntaxTree.Parse(`package AdapterCache
interface Reader { func Read() int32; }
class Source(Value int32) { func Read() int32 -> Value }
func Build(value int32) Reader {
    let rich = object : Reader {
        func Read() int32 -> value
    }
    return adapt[Reader](Source(rich.Read()))
}`)
        let global = GSharp.Core.CodeAnalysis.Binding.Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        let cache = BoundBodyCache()
        let first = GSharp.Core.CodeAnalysis.Binding.Binder.BindProgram(global, references: nil, cache)
        let second = GSharp.Core.CodeAnalysis.Binding.Binder.BindProgram(global, references: nil, cache)
        let build = global.Functions.Single((function FunctionSymbol) -> function.Name == "Build")
        Assert.NotSame(first.Functions[build], second.Functions[build])
        Assert.True(cache.Hits > int64(0))
        AssertSyntheticBodiesRegistered(first)
        AssertSyntheticBodiesRegistered(second)
        Assert.NotEmpty(global.LatestRichAnonymousObjectPlans)
        for plan in global.LatestRichAnonymousObjectPlans.Values {
            Assert.NotNull(plan.MethodBodies)
            let fields = plan
                .GetType()
                .GetProperties(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
                .Select((prop PropertyInfo) -> prop.PropertyType)
                .ToArray()
            Assert.DoesNotContain(typeof(ImmutableArray[BoundExpression]), fields)
        }
    }

    @Fact
    func SourceInitOnlyMismatchIsPartOfTheStructuralPropertyContract() {
        let tree = SyntaxTree.Parse(`package InitContract
interface Target { prop Value int32 { get; set; } }
class Source { prop Value int32 { get; init; } }
func Bad() { let value = adapt[Target](Source()) }`)
        let compilation = Compilation(tree){IsLibrary = true}
        using let pe = MemoryStream()
        let result = compilation.Emit(pe)
        let target = Assert.Single(
            compilation.GlobalScope.Interfaces,
            (symbol InterfaceSymbol) -> symbol.Name == "Target"
        )
        let source = Assert.Single(compilation.GlobalScope.Structs, (symbol StructSymbol) -> symbol.Name == "Source")
        Assert.False(Assert.Single(target.Properties).IsInitOnly)
        Assert.True(Assert.Single(source.Properties).IsInitOnly)
        Assert.Contains(result.Diagnostics, (diagnostic Diagnostic) -> diagnostic.Id == "GS0606")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func RichMethodDiagnosticsSurviveRepeatedBinding(useBodyCache bool) {
        let tree = SyntaxTree.Parse(`package RichDiagnostics
interface Reader { func Read() int32; }
func Build() Reader {
    return object : Reader {
        func Read() int32 { let ignored = 0 }
        func Other() int32 { let ignored = 1 }
    }
}`)
        let global = GSharp.Core.CodeAnalysis.Binding.Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(global.Diagnostics)
        let cache = if useBodyCache {
            BoundBodyCache()
        } else {
            default(BoundBodyCache?)
        }
        for var i = 0; i < 3; i++ {
            let program = GSharp.Core.CodeAnalysis.Binding.Binder.BindProgram(global, references: nil, cache)
            Assert.Equal(2, program.Diagnostics.Length)
            Assert.Equal(
                []string{"Read", "Other"},
                program
                    .Diagnostics
                    .Select(
                        func (diagnostic Diagnostic) string {
                            Assert.Equal("GS0100", diagnostic.Id)
                            return diagnostic.Location.Text!!.ToString(diagnostic.Location.Span)
                        }
                    )
                    .ToArray()
            )
        }
    }

    @Fact
    func UserPropertyContractRequiresMatchingUnscopedRefMetadata() {
        let target = CreateRefProperty(unscoped: true)
        let source = CreateRefProperty(unscoped: false)
        Assert.False(GSharp.Core.CodeAnalysis.Binding.Binder.PropertyContractsMatch(target, source))
        source.GetterSymbol?.MarkUnscopedRef()
        Assert.True(GSharp.Core.CodeAnalysis.Binding.Binder.PropertyContractsMatch(target, source))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func RichMethodAdapterSynthesisSurvivesRepeatedBindingAndEmission(useBodyCache bool) {
        let tree = SyntaxTree.Parse(`package RichAdapterRetention
interface Reader { func Read() int32; }
class Source(Value int32) { public func Read() int32 -> Value }
func Build(value int32) Reader {
    return object : Reader {
        func Read() int32 -> adapt[Reader](Source(value)).Read()
    }
}
public func Run() int32 {
    let plain = adapt[Reader](Source(7))
    return Build(6).Read() + plain.Read()
}`)
        let global = GSharp.Core.CodeAnalysis.Binding.Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(global.Diagnostics)
        let cache = if useBodyCache {
            BoundBodyCache()
        } else {
            default(BoundBodyCache?)
        }
        var previousBytes = Array.Empty[uint8]()
        for var i = 0; i < 3; i++ {
            let program = GSharp.Core.CodeAnalysis.Binding.Binder.BindProgram(global, references: nil, cache)
            Assert.Empty(program.Diagnostics)
            let adapters = program
                .Structs
                .Where((type StructSymbol) -> type.Name.StartsWith("<>Adapter", StringComparison.Ordinal))
                .ToArray()
            Assert.Equal(2, adapters.Length)
            let methods = adapters.SelectMany(
                func (type StructSymbol) IEnumerable[FunctionSymbol] {
                    return type.Methods
                }
            )
                .ToArray()
            Assert.Equal(2, methods.Length)
            for method in methods {
                Assert.True(program.Functions.ContainsKey(method), method.Name)
            }
            using let pe = MemoryStream()
            ReflectionMetadataEmitter.Emit(program, pe)
            let bytes = pe.ToArray()
            if i > 0 {
                Assert.Equal(previousBytes, bytes)
            }
            previousBytes = bytes
            pe.Position = 0
            let context = AssemblyLoadContext("RichAdapterRetention-" + i.ToString(), isCollectible: true)
            try {
                let assembly = context.LoadFromStream(pe)
                let programType = Assert.Single(assembly.GetTypes(), (type Type) -> type.Name == "<Program>")
                Assert.Equal(13, programType.GetMethod("Run")!!.Invoke(nil, nil))
            } finally {
                context.Unload()
            }
        }
    }

    @Fact
    func AdapterNamesRemainUniqueAcrossBindingPhasesFilesPackagesAndRepeatedEmit() {
        let trees = []SyntaxTree{SyntaxTree.Parse(SourceText.From(`package AdapterNames
public interface Reader { func Read() int32; }
public class Source(Value int32) { public func Read() int32 -> Value }
let top = adapt[Reader](Source(1))`, "top.gs")), SyntaxTree
                .Parse(
                    SourceText.From(
                        "package AdapterNames\npublic func Build() Reader { return adapt[Reader](Source(2)) }",
                        "body.gs"
                    )
                ), SyntaxTree.Parse(SourceText.From(`package AdapterNames.Consumer
import AdapterNames
public func BuildOther() Reader { return adapt[Reader](Source(3)) }`, "other.gs"))}
        let compilation = Compilation(trees)
        using let first = MemoryStream()
        using let second = MemoryStream()
        let firstResult = compilation.Emit(first)
        let secondResult = compilation.Emit(second)
        Assert.True(
            firstResult.Success,
            string.Join("; ", firstResult.Diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Message))
        )
        Assert.True(
            secondResult.Success,
            string.Join("; ", secondResult.Diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Message))
        )
        Assert.Equal(first.ToArray(), second.ToArray())
        first.Position = 0
        let context = AssemblyLoadContext(
            "AdapterNamesRemainUniqueAcrossBindingPhasesFilesPackagesAndRepeatedEmit",
            isCollectible: true
        )
        try {
            let assembly = context.LoadFromStream(first)
            let adapters = assembly
                .GetTypes()
                .Where((type Type) -> type.Name.StartsWith("<>Adapter", StringComparison.Ordinal))
                .ToArray()
            Assert.Equal(3, adapters.Length)
            Assert.Equal(
                adapters.Length,
                adapters.Select((type Type) -> type.FullName!!).Distinct(StringComparer.Ordinal).Count()
            )
            Assert.Equal(
                []string{"<>Adapter0", "<>Adapter1", "<>Adapter2"},
                adapters
                    .Select((type Type) -> type.Name)
                    .OrderBy((name string) -> name, StringComparer.Ordinal)
                    .ToArray()
            )
        } finally {
            context.Unload()
        }
    }

    private class RefConstructorBase {
        init(ref value int32) { }
    }

    private class ValueConstructorBase {
        init(value int32) { }
    }

    shared {
        private func AssertSyntheticBodiesRegistered(program BoundProgram) {
            let syntheticTypes = program
                .Structs
                .Where(
                    (type StructSymbol) -> type.Name.StartsWith("<>AnonClass", StringComparison.Ordinal) ||
                        type.Name.StartsWith("<>Adapter", StringComparison.Ordinal)
                )
                .ToArray()
            Assert.Equal(2, syntheticTypes.Length)
            for method in syntheticTypes.SelectMany(
                func (type StructSymbol) IEnumerable[FunctionSymbol] {
                    return type.Methods
                }
            ) {
                Assert.True(program.Functions.ContainsKey(method), method.Name)
            }
        }

        private func CreateRefProperty(unscoped bool) PropertySymbol {
            let property = PropertySymbol(
                "Value",
                TypeSymbol.Int32,
                Accessibility.Public,
                hasGetter: true,
                hasSetter: false,
                isAutoProperty: false,
                isVirtual: false,
                isOverride: false
            ){ReturnRefKind = RefKind.Ref}
            let getter = FunctionSymbol(
                "get_Value",
                ImmutableArray[ParameterSymbol].Empty,
                TypeSymbol.Int32,
                declaration: nil,
                $package: nil,
                Accessibility.Public
            ){IsSpecialName = true, ReturnRefKind = RefKind.Ref}
            if unscoped {
                getter.MarkUnscopedRef()
            }
            property.GetterSymbol = getter
            return property
        }
    }
}
