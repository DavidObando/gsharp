// <copyright file="Issue5144EmitLoweringHotpathPerfTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import Xunit

/// Issue #5144 — regression and work-avoidance tests for Emit and Lowering hot paths.
class Issue5144EmitLoweringHotpathPerfTests {
    @Fact
    func NullableFlagsBuilder_Build_FastPathReturnsExpectedBytesWithoutAllocating() {
        let source = `
package FlagsFastPath
class PlainClass {}
struct PlainStruct { public var X int32 }
enum PlainEnum { A = 1 }
class GenericBox[T] { public var Value T? }
func Use(a PlainClass, b PlainClass?, c PlainStruct, d PlainEnum, e GenericBox[string]) string? {
    return nil
}
`
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source, "flags.gs")))
        let program = compilation.BoundProgram
        let plainClass = Assert.Single(program.Structs, (s StructSymbol) -> s.Name == "PlainClass")
        let plainStruct = Assert.Single(program.Structs, (s StructSymbol) -> s.Name == "PlainStruct")
        let plainEnum = Assert.Single(program.Enums, (e EnumSymbol) -> e.Name == "PlainEnum")
        let useFn = Assert.Single(program.Functions.Keys, (f FunctionSymbol) -> f.Name == "Use")
        let nullableClass = useFn.Parameters[1].Type
        let nullableString = useFn.Type
        let constructedBox = useFn.Parameters[4].Type

        // Warm up JIT and static initializers before measuring allocations.
        let _ = NullableFlagsBuilder.Build(TypeSymbol.Int32)
        let _ = NullableFlagsBuilder.Build(TypeSymbol.String)
        let _ = NullableFlagsBuilder.Build(nullableString)
        let _ = NullableFlagsBuilder.Build(plainClass)
        let _ = NullableFlagsBuilder.Build(nullableClass)
        let _ = NullableFlagsBuilder.Build(plainStruct)
        let _ = NullableFlagsBuilder.Build(plainEnum)

        let before = GC.GetAllocatedBytesForCurrentThread()
        let intFlags = NullableFlagsBuilder.Build(TypeSymbol.Int32)
        let stringFlags = NullableFlagsBuilder.Build(TypeSymbol.String)
        let nullableStringFlags = NullableFlagsBuilder.Build(nullableString)
        let classFlags = NullableFlagsBuilder.Build(plainClass)
        let nullableClassFlags = NullableFlagsBuilder.Build(nullableClass)
        let structFlags = NullableFlagsBuilder.Build(plainStruct)
        let enumFlags = NullableFlagsBuilder.Build(plainEnum)
        let allocated = GC.GetAllocatedBytesForCurrentThread() - before

        Assert.Empty(intFlags)
        Assert.Equal([]uint8{NullableFlagsBuilder.NotAnnotated}, stringFlags.ToArray())
        Assert.Equal([]uint8{NullableFlagsBuilder.Annotated}, nullableStringFlags.ToArray())
        Assert.Equal([]uint8{NullableFlagsBuilder.NotAnnotated}, classFlags.ToArray())
        Assert.Equal([]uint8{NullableFlagsBuilder.Annotated}, nullableClassFlags.ToArray())
        Assert.Empty(structFlags)
        Assert.Empty(enumFlags)
        Assert.Equal(0L, allocated)

        let boxFlags = NullableFlagsBuilder.Build(constructedBox)
        Assert.Equal([]uint8{NullableFlagsBuilder.NotAnnotated, NullableFlagsBuilder.NotAnnotated}, boxFlags.ToArray())
    }

    @Fact
    func Emit_NestedGenericOverlay_DetectsGenericEnclosingTypesAccurately() {
        let plainSource = `
package PlainNested
class Outer {
    class Inner {
        public var X int32
    }
    enum Kind { One = 1 }
}
class GenericTop[T] {
    public var Value T?
}
`
        let plainCompilation = Compilation(SyntaxTree.Parse(SourceText.From(plainSource, "plain_nested.gs")))
        Assert.False(ReflectionMetadataEmitter.HasAnyNestedTypeInGenericEnclosingType(plainCompilation.BoundProgram))
        let plainInner = Assert.Single(plainCompilation.BoundProgram.Structs, (s StructSymbol) -> s.Name == "Inner")
        let genericTop = Assert.Single(
            plainCompilation.BoundProgram.Structs,
            (s StructSymbol) -> s.Name == "GenericTop"
        )
        Assert.False(ReflectionMetadataEmitter.IsUserGenericTypeReference(plainInner))
        Assert.True(ReflectionMetadataEmitter.IsUserGenericTypeReference(genericTop))
        Assert.Single(ReflectionMetadataEmitter.GetEffectiveStructTypeParameters(genericTop))

        let nestedGenericSource = `
package GenericNested
class Outer[T] {
    public class Inner {
        public var Value T
    }
    public enum Tag { None = 0 }
}
public func Make() Outer[string].Inner -> Outer[string].Inner()
`
        let nestedCompilation = Compilation(SyntaxTree.Parse(SourceText.From(nestedGenericSource, "gen_nested.gs")))
        Assert.True(ReflectionMetadataEmitter.HasAnyNestedTypeInGenericEnclosingType(nestedCompilation.BoundProgram))
        let first = EmitDeterministicBytes(nestedGenericSource, "gen_nested.gs")
        let second = EmitDeterministicBytes(nestedGenericSource, "gen_nested.gs")
        Assert.Equal(first, second)

        using let pe = PEReader(ImmutableArray.Create(first))
        let md = pe.GetMetadataReader()
        var foundInner = false
        for handle in md.TypeDefinitions {
            let td = md.GetTypeDefinition(handle)
            if md.GetString(td.Name) == "Inner" {
                foundInner = true
                Assert.Equal(1, td.GetGenericParameters().Count)
            }
        }
        Assert.True(foundInner)
    }

    @Fact
    func SessionScratch_Reset_ClearsPooledIlBuffersAndDropsOversizedLocals() {
        let pool = ScratchPool[SessionScratch](
            "test.issue5144",
            () -> SessionScratch(),
            (s SessionScratch) -> s.Reset()
        )
        let first = pool.Rent()
        let il = InstructionEncoder(first.Item.IlBuilder, first.Item.ControlFlow)
        let lbl = il.DefineLabel()
        il.Branch(ILOpCode.Br, lbl)
        il.MarkLabel(lbl)
        il.OpCode(ILOpCode.Ret)
        Assert.True(first.Item.IlBuilder.Count > 0)
        first.Release()

        // Fast-slot reuse returns the same cleared scratch instance.
        Assert.Equal(1, pool.GetFreeCount())
        let reused = pool.Rent()
        Assert.Same(first.Item, reused.Item)
        Assert.Equal(0, reused.Item.IlBuilder.Count)

        // Growing Locals past the fast-clear threshold causes Reset to drop the oversized scratch.
        for var i = 0; i < 600; i++ {
            reused.Item.Locals[LocalVariableSymbol("v$i", false, TypeSymbol.Int32)] = i
        }
        reused.Release()
        Assert.Equal(0, pool.GetFreeCount())
        let fresh = pool.Rent()
        Assert.NotSame(reused.Item, fresh.Item)
        fresh.Release()
    }

    @Fact
    func Lowerer_Flatten_ReturnsAlreadyFlatBlockUnchanged() {
        let local = LocalVariableSymbol("x", false, TypeSymbol.Int32)
        let decl = BoundVariableDeclaration(nil, local, BoundLiteralExpression(nil, 1))
        let ret = BoundReturnStatement(nil, BoundVariableExpression(nil, local))
        let flat = BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](decl, ret))

        let result = Lowerer.Flatten(flat)
        Assert.Same(flat, result)

        let nested = BoundBlockStatement(
            nil,
            ImmutableArray.Create[BoundStatement](
                BoundBlockStatement(nil, ImmutableArray.Create[BoundStatement](decl)),
                ret
            )
        )
        let flattened = Lowerer.Flatten(nested)
        Assert.Equal(2, flattened.Statements.Length)
        Assert.Same(decl, flattened.Statements[0])
        Assert.Same(ret, flattened.Statements[1])
    }

    @Fact
    func Lowering_NoOpPasses_PreserveBoundProgramAndUnchangedLambdaReferences() {
        let source = `
package NoOpLowering
public func Add(a int32, b int32) int32 {
    let f = (x int32) -> x + 1
    return f(a) + b
}
`
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source, "noop.gs")))
        let program = compilation.BoundProgram
        let references = compilation.References ?? ReferenceResolver.Default()

        Assert.Same(program, ConstantConversionFolder.Lower(program))
        Assert.Same(program, InterpolatedStringHandlerLowerer.Lower(program, references))
        Assert.Same(program, SideEffectSpiller.Lower(program))
        Assert.Same(program, ManagedReferenceLowerer.Lower(program, references))
        Assert.Same(program, ExpressionTreeLowerer.Lower(program))

        let addFn = Assert.Single(program.Functions.Keys, (f FunctionSymbol) -> f.Name == "Add")
        let body = program.Functions[addFn]
        Assert.Same(body, ManagedAliasPlanner.Prepare(body))
    }

    @Fact
    func Emit_FusedSlotPlannerAndSymbolicContainerCaches_EmitByteIdenticalOutput() {
        let source = `
package RichHotpaths
import System
import System.Collections.Generic

public struct Point {
    public var X int32
    public var Y int32
}

public open class BaseBox[T] {
    public var Stored T
    public prop Label string {
        get -> "box"
    }
    public func Read() T -> Stored
}

public class DerivedBox : BaseBox[string] {
    public func ReadLabel() string -> this.Label
}

public class Item {
    public var Name string = ""
}

public func Exercise(
    p Point?,
    n int32?,
    m int32?,
    dict map[string, int32],
    items List[Item],
    arr []int32,
    ref x int32
) int32 {
    let pt = Point{X: 1, Y: 2}
    let defPt = default(Point)
    let fromMap = dict["k"]
    let optX = p?.X ?? 0
    let unwrapped = n ?? 0
    let sum = n + m
    let widened int64? = n
    let hasW = widened != nil
    arr[0] = pt.X + defPt.Y + fromMap + optX + unwrapped
    x = arr[0]
    let box = DerivedBox()
    box.Stored = "ok"
    let _ = box.Read()
    let _ = box.ReadLabel()
    items.Add(Item{Name: "a"})
    items.Add(Item{Name: "b"})
    let c1 = items.Count
    let c2 = items.Count
    let first = items[0]
    let second = items[1]
    let _ = first.Name + second.Name
    let fn = (v int32) -> v + c1 + c2
    let sumVal = sum!!
    return fn(sumVal) + (if hasW { 1 } else { 0 })
}
`
        let first = EmitDeterministicBytes(source, "rich_hotpaths.gs")
        let second = EmitDeterministicBytes(source, "rich_hotpaths.gs")
        Assert.NotEmpty(first)
        Assert.Equal(first, second)
    }

    @Fact
    func Emit_NonGenericDerivedClass_ResolvesConstructedGenericBasePropertyAndFieldTokens() {
        let source = `
package DerivedGenericBase
public open class GenericRoot[T] {
    public prop Item T { get; set; }
    public var Stored T
    public init(value T) {
        Item = value
        Stored = value
    }
    public func Read() T -> Item
}

public class Leaf : GenericRoot[string] {
    public init(value string) : base(value) {}
}

public func Exercise(leaf Leaf) string {
    leaf.Item = "updated"
    let fromProp = leaf.Item
    let fromField = leaf.Stored
    let fromMethod = leaf.Read()
    return fromProp + fromField + fromMethod
}
`
        let bytes = EmitDeterministicBytes(source, "derived_generic_base.gs")
        using let pe = PEReader(ImmutableArray.Create(bytes))
        let md = pe.GetMetadataReader()
        var foundGetterMemberRefOnTypeSpec = false
        var foundSetterMemberRefOnTypeSpec = false
        var foundFieldMemberRefOnTypeSpec = false
        for handle in md.MemberReferences {
            let mr = md.GetMemberReference(handle)
            if mr.Parent.Kind != HandleKind.TypeSpecification {
                continue
            }
            let name = md.GetString(mr.Name)
            if name == "get_Item" {
                foundGetterMemberRefOnTypeSpec = true
            } else if name == "set_Item" {
                foundSetterMemberRefOnTypeSpec = true
            } else if name == "Stored" {
                foundFieldMemberRefOnTypeSpec = true
            }
        }
        Assert.True(foundGetterMemberRefOnTypeSpec)
        Assert.True(foundSetterMemberRefOnTypeSpec)
        Assert.True(foundFieldMemberRefOnTypeSpec)
    }

    @Fact
    func CaptureBoxingRewriter_NoOpInitializerWithArguments_PreservesBoundProgram() {
        let source = `
package NoOpInitArgs
public open class Base {
    public var X int32
    public init(x int32) { X = x }
}
public class Derived : Base {
    public init(x int32) : base(x) {}
}
`
        let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source, "noop_init_args.gs")))
        let baseProgram = compilation.BoundProgram
        let derived = Assert.Single(baseProgram.Structs, (s StructSymbol) -> s.Name == "Derived")
        let ctor = Assert.Single(derived.ExplicitConstructors)
        let plan = BoundInitializationPlan(
            ctor.Function,
            ImmutableArray.Create[BoundExpression](BoundLiteralExpression(nil, 42)),
            BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty),
            BoundBlockStatement(nil, ImmutableArray[BoundStatement].Empty)
        )
        let initializers = ImmutableDictionary.CreateBuilder[(Owner Symbol, Static bool), BoundInitializationPlan]()
        initializers[(cast[Symbol](ctor.Function), false)] = plan
        let programWithInit = BoundProgram(
            baseProgram.EntryPointPackage,
            baseProgram.Packages,
            baseProgram.Diagnostics,
            baseProgram.Functions,
            baseProgram.EntryPoint,
            baseProgram.Statement,
            baseProgram.Structs,
            baseProgram.Interfaces,
            baseProgram.Enums,
            baseProgram.Globals,
            baseProgram.Delegates
        ){
            Initializers = initializers.ToImmutable(),
            Imports = baseProgram.Imports,
            FriendAssemblies = baseProgram.FriendAssemblies,
            AssemblyAttributes = baseProgram.AssemblyAttributes,
            ModuleAttributes = baseProgram.ModuleAttributes,
            ConsumerAssemblyName = baseProgram.ConsumerAssemblyName,
            HasExplicitConsumerAssemblyName = baseProgram.HasExplicitConsumerAssemblyName,
            NativeProtocols = baseProgram.NativeProtocols
        }
        Assert.Same(programWithInit, CaptureBoxingRewriter.Lower(programWithInit))
    }

    shared {
        private func EmitDeterministicBytes(source string, path string) []uint8 {
            let compilation = Compilation(SyntaxTree.Parse(SourceText.From(source, path))){
                DebugInformation = DebugInformationOptions{
                    Format: DebugInformationFormat.Portable,
                    Deterministic: true,
                    PdbFilePath: "test.pdb"
                }
            }
            using let pe = MemoryStream()
            using let pdb = MemoryStream()
            let result = compilation.Emit(pe, pdb)
            Assert.True(result.Success, string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> d.ToString())))
            return pe.ToArray()
        }
    }
}
