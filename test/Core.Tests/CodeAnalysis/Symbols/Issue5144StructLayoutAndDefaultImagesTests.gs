// <copyright file="Issue5144StructLayoutAndDefaultImagesTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import GSharpBinder = GSharp.Core.CodeAnalysis.Binding.Binder
import GSharpCompilation = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharpSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import MetadataReference = Microsoft.CodeAnalysis.MetadataReference
import SpecialType = GSharp.Core.CodeAnalysis.Symbols.SpecialType
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Runtime.Loader
import Xunit

/// ADR-0209 PR 6a (#5144): symbolic struct layout calculation (Q30) and image-backed `Default()` /
/// `WithRuntimeReferences(...)` `ReferenceImageSet` support (ADR-0209 sections 5, 7, 8, 11, and 20 Q2).
open class Issue5144StructLayoutAndDefaultImagesTests {
    @Fact
    func PrimitivesAndPointers_ComputeExactSizesAndAlignments_For32BitAnd64BitTargets() {
        let cases = [](TypeSymbol, int32, int32, int32, int32){
            (TypeSymbol.Bool, 1, 1, 1, 1),
            (TypeSymbol.Int8, 1, 1, 1, 1),
            (TypeSymbol.UInt8, 1, 1, 1, 1),
            (TypeSymbol.Int16, 2, 2, 2, 2),
            (TypeSymbol.UInt16, 2, 2, 2, 2),
            (TypeSymbol.Char, 2, 2, 2, 2),
            (TypeSymbol.Int32, 4, 4, 4, 4),
            (TypeSymbol.UInt32, 4, 4, 4, 4),
            (TypeSymbol.Float32, 4, 4, 4, 4),
            (TypeSymbol.Int64, 8, 8, 8, 8),
            (TypeSymbol.UInt64, 8, 8, 8, 8),
            (TypeSymbol.Float64, 8, 8, 8, 8),
            (TypeSymbol.Decimal, 16, 8, 16, 8),
            (TypeSymbol.NInt, 4, 4, 8, 8),
            (TypeSymbol.NUInt, 4, 4, 8, 8),
            (PointerTypeSymbol.Get(TypeSymbol.Int32), 4, 4, 8, 8),
            (PointerTypeSymbol.Get(TypeSymbol.Void), 4, 4, 8, 8),
            (FunctionPointerTypeSymbol.GetManaged(ImmutableArray.Create(TypeSymbol.Int32), TypeSymbol.Void), 4, 4, 8, 8)
        }
        Assert.NotEmpty(cases)
        for (symbol, size32, align32, size64, align64) in cases {
            Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(symbol, out var layout32, pointerSize: 4))
            Assert.Equal(size32, layout32.Size)
            Assert.Equal(align32, layout32.Alignment)
            Assert.False(layout32.ContainsReferences)

            Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(symbol, out var layout64, pointerSize: 8))
            Assert.Equal(size64, layout64.Size)
            Assert.Equal(align64, layout64.Alignment)
            Assert.False(layout64.ContainsReferences)
        }

        // Invalid pointer sizes and non-value built-ins fail closed.
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(TypeSymbol.Int32, out _, pointerSize: 2))
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(TypeSymbol.Int32, out _, pointerSize: 16))
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(TypeSymbol.Void, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(TypeSymbol.String, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(TypeSymbol.Object, out _, pointerSize: 8))

        // Core-library MetadataTypeSymbol definitions for primitives agree with built-ins.
        using let handles = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.Default()
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let metaInt32 = TypeOf(coreLib, "System.Int32")
        let metaDecimal = TypeOf(coreLib, "System.Decimal")
        let metaIntPtr = TypeOf(coreLib, "System.IntPtr")
        let metaBool = TypeOf(coreLib, "System.Boolean")
        let metaVoid = TypeOf(coreLib, "System.Void")

        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(metaInt32, out var intLayout, pointerSize: 8))
        Assert.Equal(4, intLayout.Size)
        Assert.True(MetadataStructLayout.IsBlittable(metaInt32))
        Assert.True(MetadataStructLayout.IsUnmanaged(metaInt32))

        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(metaDecimal, out var decLayout, pointerSize: 8))
        Assert.Equal(16, decLayout.Size)
        Assert.Equal(8, decLayout.Alignment)
        Assert.False(MetadataStructLayout.IsBlittable(metaDecimal))
        Assert.True(MetadataStructLayout.IsUnmanaged(metaDecimal))

        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(metaIntPtr, out var ptr32, pointerSize: 4))
        Assert.Equal(4, ptr32.Size)
        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(metaIntPtr, out var ptr64, pointerSize: 8))
        Assert.Equal(8, ptr64.Size)

        Assert.False(MetadataStructLayout.IsBlittable(metaBool))
        Assert.True(MetadataStructLayout.IsUnmanaged(metaBool))
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(metaVoid, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.IsBlittable(metaVoid))
        Assert.False(MetadataStructLayout.IsUnmanaged(metaVoid))
        Assert.False(MetadataStructLayout.IsValueStruct(metaVoid))
    }

    @Fact
    func SequentialExplicitInlineArrayFixedBufferAndGenericStructs_MatchLiveCoreClrOracle() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System;",
                "using System.Runtime.CompilerServices;",
                "using System.Runtime.InteropServices;",
                "namespace N5144Q30 {",
                "    public enum ByteEnum : byte { A = 1, B = 2 }",
                "    public enum ShortEnum : short { A = 1 }",
                "    public enum LongEnum : long { Big = 99 }",
                "    public class Outer<T> { public enum NestedByteEnum : byte { X = 1 } }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct SeqNatural { public byte A; public int B; public byte C; }",
                "    [StructLayout(LayoutKind.Sequential, Pack = 1)]",
                "    public struct SeqPack1 { public byte A; public int B; public long C; }",
                "    [StructLayout(LayoutKind.Sequential, Pack = 2)]",
                "    public struct SeqPack2 { public byte A; public int B; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct SeqPack2Wrap { public byte A; public SeqPack2 Inner; }",
                "    [StructLayout(LayoutKind.Sequential, Pack = 4)]",
                "    public struct SeqPack4 { public byte A; public long B; }",
                "    [StructLayout(LayoutKind.Sequential, Pack = 8)]",
                "    public struct SeqPack8 { public byte A; public long B; }",
                "    [StructLayout(LayoutKind.Sequential, Size = 12)]",
                "    public struct SeqSize12 { public long A; public byte B; }",
                "    [StructLayout(LayoutKind.Sequential, Size = 18)]",
                "    public struct SeqSize18 { public long A; public byte B; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct SeqSize18Wrap { public byte A; public SeqSize18 S; }",
                "    [StructLayout(LayoutKind.Sequential, Size = 4)]",
                "    public struct SeqSizeSmallerThanFields { public long A; public byte B; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct EmptySeq { }",
                "    [StructLayout(LayoutKind.Sequential, Size = 10)]",
                "    public struct EmptySeqSize10 { }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct PtrTagged { public byte Tag; public nint Ptr; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct DecimalHolder { public byte B; public decimal D; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct BoolAndChar { public bool Flag; public char Ch; public int Value; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct ExplicitUnion { [FieldOffset(0)] public int I; [FieldOffset(0)] public float F; [FieldOffset(0)] public long L; }",
                "    [StructLayout(LayoutKind.Explicit, Size = 18)]",
                "    public struct ExplicitSize18 { [FieldOffset(0)] public long A; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct ExplicitMisaligned { [FieldOffset(1)] public int X; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct ExplicitMisalignedWrap { public byte B; public ExplicitMisaligned E; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct PairLB { public long A; public byte B; }",
                "    [InlineArray(3)]",
                "    public struct InlineByte3 { private byte _e; }",
                "    [InlineArray(5)]",
                "    public struct InlinePair5 { private PairLB _e; }",
                "    [InlineArray(4)]",
                "    public struct InlineGeneric4<T> { private T _e; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public unsafe struct WithFixedBuffer { public byte Header; public fixed int Data[3]; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct GenericPair<T1, T2> { public T1 First; public T2 Second; }",
                "    [StructLayout(LayoutKind.Auto)]",
                "    public struct AutoStruct { public byte A; public long B; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct WithRefField { public int A; public string S; }",
                "    public ref struct RefOnlyStruct { public int A; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "LayoutQ30Fixture5144", allowUnsafe: true)
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("LayoutQ30Fixture5144")!!

        // Load the exact same compiled PE into a collectible ALC to query CoreCLR Unsafe.SizeOf / Marshal.SizeOf.
        let alc = AssemblyLoadContext("LayoutQ30Oracle", isCollectible: true)
        try {
            let runtimeAsm = alc.LoadFromStream(MemoryStream(File.ReadAllBytes(fixture.AssemblyPath), writable: false))

            let concreteStructs = []string{
                "N5144Q30.SeqNatural",
                "N5144Q30.SeqPack1",
                "N5144Q30.SeqPack2",
                "N5144Q30.SeqPack2Wrap",
                "N5144Q30.SeqPack4",
                "N5144Q30.SeqPack8",
                "N5144Q30.SeqSize12",
                "N5144Q30.SeqSize18",
                "N5144Q30.SeqSize18Wrap",
                "N5144Q30.SeqSizeSmallerThanFields",
                "N5144Q30.EmptySeq",
                "N5144Q30.EmptySeqSize10",
                "N5144Q30.PtrTagged",
                "N5144Q30.DecimalHolder",
                "N5144Q30.BoolAndChar",
                "N5144Q30.ExplicitUnion",
                "N5144Q30.ExplicitSize18",
                "N5144Q30.ExplicitMisaligned",
                "N5144Q30.ExplicitMisalignedWrap",
                "N5144Q30.PairLB",
                "N5144Q30.InlineByte3",
                "N5144Q30.InlinePair5",
                "N5144Q30.WithFixedBuffer"
            }
            Assert.NotEmpty(concreteStructs)
            let detector = BlittableDetector()
            for name in concreteStructs {
                let symbol = TypeOf(module, name)
                let runtimeType = runtimeAsm.GetType(name)!!
                Assert.True(
                    MetadataStructLayout.TryComputeUnmanagedLayout(symbol, out var computed, pointerSize: nint.Size),
                    name
                )
                let expectedUnsafe = RuntimeUnsafeSizeOf(runtimeType)
                Assert.Equal(expectedUnsafe, computed.Size)

                // Blittability and unmanaged parity against MLC BlittableDetector.
                let mlcType = resolver.FindTypeForComparison("LayoutQ30Fixture5144", name)!!
                let mlcSym = TypeSymbol.FromClrTypeWithoutNullability(mlcType, NullabilityFreeReason.TypeStructure)
                Assert.Equal(detector.IsBlittable(mlcSym), MetadataStructLayout.IsBlittable(symbol))
                Assert.Equal(detector.IsUnmanaged(mlcSym), MetadataStructLayout.IsUnmanaged(symbol))
                Assert.Equal(detector.IsBlittable(mlcSym), detector.IsBlittable(symbol))
                Assert.Equal(detector.IsUnmanaged(mlcSym), detector.IsUnmanaged(symbol))

                if MetadataStructLayout.IsBlittable(symbol) && !computed.IsInlineArray {
                    Assert.Equal(Marshal.SizeOf(runtimeType), computed.Size)
                    for field in computed.Fields {
                        Assert.Equal(Marshal.OffsetOf(runtimeType, field.Name).ToInt32(), field.Offset)
                    }
                }
            }

            // Verify exact expected sizes/alignments/offsets for key packing, explicit, and pointer cases.
            Assert.True(
                MetadataStructLayout.TryComputeUnmanagedLayout(
                    TypeOf(module, "N5144Q30.PtrTagged"),
                    out var ptrTagged32,
                    pointerSize: 4
                )
            )
            Assert.Equal(8, ptrTagged32.Size)
            Assert.Equal(4, ptrTagged32.Alignment)
            Assert.Equal(4, ptrTagged32.Fields[1].Offset)

            Assert.True(
                MetadataStructLayout.TryComputeUnmanagedLayout(
                    TypeOf(module, "N5144Q30.PtrTagged"),
                    out var ptrTagged64,
                    pointerSize: 8
                )
            )
            Assert.Equal(16, ptrTagged64.Size)
            Assert.Equal(8, ptrTagged64.Alignment)
            Assert.Equal(8, ptrTagged64.Fields[1].Offset)

            // InlineArray metadata fields.
            Assert.True(
                MetadataStructLayout.TryComputeUnmanagedLayout(
                    TypeOf(module, "N5144Q30.InlinePair5"),
                    out var inlinePair5,
                    pointerSize: 8
                )
            )
            Assert.True(inlinePair5.IsInlineArray)
            Assert.Equal(5, inlinePair5.InlineArrayLength)
            Assert.Equal(80, inlinePair5.Size)
            Assert.Equal(8, inlinePair5.Alignment)

            // Constructed generic sequential struct & constructed generic InlineArray & constructed nested enum.
            let genPairDef = TypeOf(module, "N5144Q30.GenericPair`2")
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    genPairDef,
                    ImmutableArray.Create(TypeSymbol.UInt8, TypeSymbol.Int32),
                    out var pairByteInt
                )
            )
            Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(pairByteInt, out var pairLayout, pointerSize: 8))
            Assert.Equal(8, pairLayout.Size)
            Assert.Equal(4, pairLayout.Alignment)
            Assert.Equal(0, pairLayout.Fields[0].Offset)
            Assert.Equal(4, pairLayout.Fields[1].Offset)
            Assert.True(MetadataStructLayout.IsBlittable(pairByteInt))
            Assert.True(MetadataStructLayout.IsUnmanaged(pairByteInt))

            let inlineGenDef = TypeOf(module, "N5144Q30.InlineGeneric4`1")
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    inlineGenDef,
                    ImmutableArray.Create(TypeSymbol.Int32),
                    out var inlineGenInt
                )
            )
            Assert.True(
                MetadataStructLayout.TryComputeUnmanagedLayout(inlineGenInt, out var inlineGenLayout, pointerSize: 8)
            )
            Assert.True(inlineGenLayout.IsInlineArray)
            Assert.Equal(4, inlineGenLayout.InlineArrayLength)
            Assert.Equal(16, inlineGenLayout.Size)
            Assert.Equal(4, inlineGenLayout.Alignment)

            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    inlineGenDef,
                    ImmutableArray.Create(TypeSymbol.String),
                    out var inlineGenString
                )
            )
            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(inlineGenString, out _, pointerSize: 8))
            Assert.True(
                MetadataStructLayout.TryComputeLayout(
                    inlineGenString,
                    out var inlineGenRefLayout,
                    pointerSize: 8,
                    allowManagedReferences: true
                )
            )
            Assert.Equal(32, inlineGenRefLayout.Size)
            Assert.True(inlineGenRefLayout.ContainsReferences)

            let nestedEnumDef = TypeOf(module, "N5144Q30.Outer`1+NestedByteEnum")
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    nestedEnumDef,
                    ImmutableArray.Create(TypeSymbol.String),
                    out var closedNestedEnum
                )
            )
            Assert.True(
                MetadataStructLayout.TryComputeUnmanagedLayout(
                    closedNestedEnum,
                    out var nestedEnumLayout,
                    pointerSize: 8
                )
            )
            Assert.Equal(1, nestedEnumLayout.Size)
            Assert.Equal(1, nestedEnumLayout.Alignment)
            Assert.True(MetadataStructLayout.IsBlittable(closedNestedEnum))
            Assert.True(MetadataStructLayout.IsUnmanaged(closedNestedEnum))

            // Negative fail-closed cases: AutoLayout, reference field, ref struct, open generic definition.
            let autoStruct = TypeOf(module, "N5144Q30.AutoStruct")
            let withRef = TypeOf(module, "N5144Q30.WithRefField")
            let refOnly = TypeOf(module, "N5144Q30.RefOnlyStruct")

            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(autoStruct, out _, pointerSize: 8))
            Assert.False(MetadataStructLayout.IsBlittable(autoStruct))
            Assert.True(MetadataStructLayout.IsUnmanaged(autoStruct))

            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(withRef, out _, pointerSize: 8))
            Assert.False(MetadataStructLayout.IsBlittable(withRef))
            Assert.False(MetadataStructLayout.IsUnmanaged(withRef))

            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(refOnly, out _, pointerSize: 8))
            Assert.False(MetadataStructLayout.IsBlittable(refOnly))
            Assert.False(MetadataStructLayout.IsUnmanaged(refOnly))

            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(genPairDef, out _, pointerSize: 8))
            Assert.False(MetadataStructLayout.IsBlittable(genPairDef))
            Assert.False(MetadataStructLayout.IsUnmanaged(genPairDef))

            // Compare mode over the fixture has zero disagreements.
            let disagreements = MetadataModelComparison.CompareFixture(resolver, set)
            Assert.True(disagreements.Count == 0, MetadataModelComparison.FormatReport(disagreements))
        } finally {
            alc.Unload()
        }
    }

    @Fact
    func NullableTupleAndSourceStructs_ComputeExactSymbolicLayouts() {
        // Nullable<T> sequential layouts match CoreCLR Unsafe.SizeOf<Nullable<T>>().
        let nullableCases = [](TypeSymbol, int32, int32){
            (NullableTypeSymbol.Get(TypeSymbol.UInt8), 2, 1),
            (NullableTypeSymbol.Get(TypeSymbol.Int16), 4, 2),
            (NullableTypeSymbol.Get(TypeSymbol.Int32), 8, 4),
            (NullableTypeSymbol.Get(TypeSymbol.Int64), 16, 8),
            (NullableTypeSymbol.Get(TypeSymbol.Decimal), 24, 8)
        }
        Assert.NotEmpty(nullableCases)
        for (sym, expectedSize, expectedAlign) in nullableCases {
            Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(sym, out var layout, pointerSize: 8))
            Assert.Equal(expectedSize, layout.Size)
            Assert.Equal(expectedAlign, layout.Alignment)
            Assert.False(MetadataStructLayout.IsBlittable(sym))
            Assert.False(MetadataStructLayout.IsUnmanaged(sym))
        }
        Assert.False(
            MetadataStructLayout.TryComputeUnmanagedLayout(
                NullableTypeSymbol.Get(TypeSymbol.String),
                out _,
                pointerSize: 8
            )
        )

        // TupleTypeSymbol backs System.ValueTuple which uses LayoutKind.Auto (CoreCLR reorders fields,
        // e.g. (byte, long, byte) occupies 16 bytes on x64 rather than 24). Layout calculation fails
        // closed consistently with AutoLayout structs while IsUnmanaged/IsBlittable preserve BlittableDetector parity.
        let mixedTuple = TupleTypeSymbol.Get(
            ImmutableArray.Create(TypeSymbol.UInt8, TypeSymbol.Int64, TypeSymbol.UInt8)
        )
        Assert.Equal(16, Unsafe.SizeOf[ValueTuple[uint8, int64, uint8]]())
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(mixedTuple, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(mixedTuple, out _, pointerSize: 8, allowManagedReferences: true)
        )
        Assert.False(MetadataStructLayout.IsBlittable(mixedTuple))
        Assert.True(MetadataStructLayout.IsUnmanaged(mixedTuple))

        let pairIntLong = TupleTypeSymbol.Get(ImmutableArray.Create(TypeSymbol.Int32, TypeSymbol.Int64))
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(pairIntLong, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.IsBlittable(pairIntLong))
        Assert.True(MetadataStructLayout.IsUnmanaged(pairIntLong))

        let nullablePair = NullableTypeSymbol.Get(pairIntLong)
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(nullablePair, out _, pointerSize: 8))

        let refTuple = TupleTypeSymbol.Get(ImmutableArray.Create(TypeSymbol.Int32, TypeSymbol.String))
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(refTuple, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.IsUnmanaged(refTuple))

        // Source StructSymbol with @StructLayout, nested enum, Pack, and Explicit union.
        const source = `
package P5144Q30
import System.Runtime.InteropServices

enum SmallKind {
    Zero,
    One
}

@StructLayout(LayoutKind.Sequential, Pack: 1)
struct PackedInner {
    var Flag uint8
    var Tag SmallKind
}

@StructLayout(LayoutKind.Explicit)
struct SourceUnion {
    @FieldOffset(0)
    var A int32
    @FieldOffset(0)
    var B int64
}

@StructLayout(LayoutKind.Sequential)
struct SourceOuter {
    var Inner PackedInner
    var Data SourceUnion
}
`
        let tree = GSharpSyntaxTree.Parse(SourceText.From(source))
        let scope_ = GSharpBinder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(scope_.Diagnostics)
        let inner = scope_.Structs.Single((s StructSymbol) -> s.Name == "PackedInner")
        let unionSym = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceUnion")
        let outer = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceOuter")

        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(inner, out var innerLayout, pointerSize: 8))
        Assert.Equal(5, innerLayout.Size)
        Assert.Equal(1, innerLayout.Alignment)

        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(unionSym, out var unionLayout, pointerSize: 8))
        Assert.Equal(8, unionLayout.Size)
        Assert.Equal(8, unionLayout.Alignment)

        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(outer, out var outerLayout, pointerSize: 8))
        Assert.Equal(16, outerLayout.Size)
        Assert.Equal(8, outerLayout.Alignment)
        Assert.Equal(0, outerLayout.Fields[0].Offset)
        Assert.Equal(8, outerLayout.Fields[1].Offset)
    }

    @Fact
    func PackedInlineArray_RespectsPackOnElementStrideAndAggregateAlignment_MatchingLiveCoreClr() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.CompilerServices;",
                "using System.Runtime.InteropServices;",
                "namespace N5144PackedIA {",
                "    [StructLayout(LayoutKind.Sequential, Pack = 1)]",
                "    [InlineArray(3)]",
                "    public struct InlineLong3Pack1 { private long _e; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct InlineLong3Pack1AfterByte { public byte Tag; public InlineLong3Pack1 Buf; }",
                "    [StructLayout(LayoutKind.Sequential, Size = 9)]",
                "    public struct Size9Align8 { public long A; public byte B; }",
                "    [InlineArray(3)]",
                "    public struct InlineSize9NoPack { private Size9Align8 _e; }",
                "    [StructLayout(LayoutKind.Sequential, Pack = 4)]",
                "    [InlineArray(3)]",
                "    public struct InlineSize9Pack4 { private Size9Align8 _e; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct InlineSize9Pack4AfterByte { public byte Tag; public InlineSize9Pack4 Buf; }",
                "    [StructLayout(LayoutKind.Sequential, Pack = 1)]",
                "    [InlineArray(3)]",
                "    public struct InlineSize9Pack1 { private Size9Align8 _e; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "PackedInlineArray5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("PackedInlineArray5144")!!
        let alc = AssemblyLoadContext("PackedInlineArrayOracle5144", isCollectible: true)
        try {
            let runtimeAsm = alc.LoadFromStream(MemoryStream(File.ReadAllBytes(fixture.AssemblyPath), writable: false))
            let cases = [](string, int32, int32){
                ("N5144PackedIA.InlineLong3Pack1", 24, 1),
                ("N5144PackedIA.InlineLong3Pack1AfterByte", 25, 1),
                ("N5144PackedIA.InlineSize9NoPack", 48, 8),
                ("N5144PackedIA.InlineSize9Pack4", 36, 4),
                ("N5144PackedIA.InlineSize9Pack4AfterByte", 40, 4),
                ("N5144PackedIA.InlineSize9Pack1", 27, 1)
            }
            Assert.NotEmpty(cases)
            for (name, expectedSize, expectedAlign) in cases {
                let sym = TypeOf(module, name)
                let rtType = runtimeAsm.GetType(name)!!
                Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(sym, out var layout, pointerSize: 8), name)
                Assert.Equal(RuntimeUnsafeSizeOf(rtType), layout.Size)
                Assert.Equal(expectedSize, layout.Size)
                Assert.Equal(expectedAlign, layout.Alignment)
            }
            Assert.True(
                MetadataStructLayout.TryComputeUnmanagedLayout(
                    TypeOf(module, "N5144PackedIA.InlineLong3Pack1AfterByte"),
                    out var afterByte,
                    pointerSize: 8
                )
            )
            Assert.Equal(1, afterByte.Fields[1].Offset)
        } finally {
            alc.Unload()
        }
    }

    @Fact
    func SequentialStructWithManagedReferences_FailsClosedEvenWithAllowManagedReferences() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.InteropServices;",
                "namespace N5144RefLayout {",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct SeqRefReordered { public byte A; public object B; public byte C; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct ExplicitWithRef { [FieldOffset(0)] public object B; [FieldOffset(8)] public byte C; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "RefLayout5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("RefLayout5144")!!
        let alc = AssemblyLoadContext("RefLayoutOracle5144", isCollectible: true)
        try {
            let runtimeAsm = alc.LoadFromStream(MemoryStream(File.ReadAllBytes(fixture.AssemblyPath), writable: false))
            let rtSeqRef = runtimeAsm.GetType("N5144RefLayout.SeqRefReordered")!!
            // CoreCLR promotes Sequential + GC reference to AutoLayout (16 bytes on x64, not 24).
            if nint.Size == 8 {
                Assert.Equal(16, RuntimeUnsafeSizeOf(rtSeqRef))
            }
            let seqRefSym = TypeOf(module, "N5144RefLayout.SeqRefReordered")
            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(seqRefSym, out _, pointerSize: 8))
            Assert.False(
                MetadataStructLayout.TryComputeLayout(seqRefSym, out _, pointerSize: 8, allowManagedReferences: true)
            )

            // Explicit layout with references preserves exact offsets and still succeeds when allowManagedReferences: true.
            let expRefSym = TypeOf(module, "N5144RefLayout.ExplicitWithRef")
            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(expRefSym, out _, pointerSize: 8))
            Assert.True(
                MetadataStructLayout.TryComputeLayout(
                    expRefSym,
                    out var expLayout,
                    pointerSize: 8,
                    allowManagedReferences: true
                )
            )
            Assert.Equal(16, expLayout.Size)
            Assert.True(expLayout.ContainsReferences)
            if nint.Size == 8 {
                Assert.Equal(
                    RuntimeUnsafeSizeOf(runtimeAsm.GetType("N5144RefLayout.ExplicitWithRef")!!),
                    expLayout.Size
                )
            }
        } finally {
            alc.Unload()
        }

        // Source StructSymbol with sequential reference fields also fails closed.
        const gsharpSource = `
package P5144SourceRef
import System.Runtime.InteropServices

@StructLayout(LayoutKind.Sequential)
struct SourceSeqRef {
    var A uint8
    var B object
    var C uint8
}
`
        let tree = GSharpSyntaxTree.Parse(SourceText.From(gsharpSource))
        let scope_ = GSharpBinder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(scope_.Diagnostics)
        let sourceSeqRef = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceSeqRef")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(sourceSeqRef, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(sourceSeqRef, out _, pointerSize: 8, allowManagedReferences: true)
        )
    }

    @Fact
    func SourceRefStruct_FailsClosedInUnmanagedLayout_MatchingImportedRefStruct() {
        const gsharpSource = `
package P5144SourceRefStruct

ref struct SourceRefOnly {
    var Value int32
}
`
        let tree = GSharpSyntaxTree.Parse(SourceText.From(gsharpSource))
        let scope_ = GSharpBinder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(scope_.Diagnostics)
        let sourceRefStruct = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceRefOnly")
        Assert.True(sourceRefStruct.IsRefStruct)
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(sourceRefStruct, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.IsBlittable(sourceRefStruct))
        Assert.False(MetadataStructLayout.IsUnmanaged(sourceRefStruct))
    }

    @Fact
    func DiamondStructDag_25Levels_CompletesInLinearTimeForLayoutAndBlittability() {
        // Build a 25-level diamond DAG (S_i has two fields of S_{i-1}). Unmemoized traversal visits
        // 2^25 (~33.5M) nodes; per-query memoization visits 26 nodes.
        let lines = List[string]()
        lines.Add("using System.Runtime.InteropServices;")
        lines.Add("namespace N5144Diamond {")
        lines.Add("    [StructLayout(LayoutKind.Sequential, Pack = 1)]")
        lines.Add("    public struct S0 { public byte A; }")
        for var i = 1; i <= 25; i++ {
            lines.Add("    [StructLayout(LayoutKind.Sequential, Pack = 1)]")
            lines.Add("    public struct S${i} { public S${i - 1} Left; public S${i - 1} Right; }")
        }
        lines.Add("}")
        using let fixture = CSharpFixture(string.Join("\n", lines), assemblyName: "DiamondDag5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("DiamondDag5144")!!
        let top = TypeOf(module, "N5144Diamond.S25")

        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(top, out var layout, pointerSize: 8))
        Assert.Equal(1 << 25, layout.Size)
        Assert.Equal(1, layout.Alignment)
        Assert.True(MetadataStructLayout.IsBlittable(top))
        Assert.True(MetadataStructLayout.IsUnmanaged(top))
    }

    @Fact
    func WithRuntimeReferences_CollectsTransitiveAdjacentNonFrameworkDependencies_AsNonSearchedModules() {
        using let leaf = CSharpFixture(
            "using System.Runtime.InteropServices; namespace N5144Adj { [StructLayout(LayoutKind.Sequential)] public struct LeafVal { public long X; } }",
            assemblyName: "AdjLeaf5144"
        )
        using let dep = CSharpFixture(
            "using System.Runtime.InteropServices; namespace N5144Adj { [StructLayout(LayoutKind.Sequential)] public struct DepVal { public byte Tag; public LeafVal Leaf; } }",
            []MetadataReference{MetadataReference.CreateFromFile(leaf.AssemblyPath)},
            assemblyName: "AdjDep5144"
        )
        using let consumer = CSharpFixture(
            "using System.Runtime.InteropServices; namespace N5144Adj { [StructLayout(LayoutKind.Sequential)] public struct ConsumerVal { public int Id; public DepVal Dep; } }",
            []MetadataReference{
                MetadataReference.CreateFromFile(leaf.AssemblyPath),
                MetadataReference.CreateFromFile(dep.AssemblyPath)
            },
            assemblyName: "AdjConsumer5144"
        )

        // Place Consumer.dll, AdjDep5144.dll, and AdjLeaf5144.dll in one directory, and pass ONLY Consumer.dll
        // to WithRuntimeReferences so DriverReferenceLoadContext probes the adjacent dependencies.
        let sharedDir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(sharedDir)
        let leafCopy = Path.Combine(sharedDir, "AdjLeaf5144.dll")
        let depCopy = Path.Combine(sharedDir, "AdjDep5144.dll")
        let consumerCopy = Path.Combine(sharedDir, "AdjConsumer5144.dll")
        File.Copy(leaf.AssemblyPath, leafCopy)
        File.Copy(dep.AssemblyPath, depCopy)
        File.Copy(consumer.AssemblyPath, consumerCopy)
        try {
            using let handles = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{consumerCopy})
            let set = resolver.ImageSet!!

            let consumerMod = set.FindModule("AdjConsumer5144")!!
            let depMod = set.FindModule("AdjDep5144")!!
            let leafMod = set.FindModule("AdjLeaf5144")!!
            Assert.True(consumerMod.IsSearched)
            Assert.False(depMod.IsSearched)
            Assert.False(leafMod.IsSearched)

            // Field type from adjacent Dependency.dll resolves to a real MetadataTypeSymbol (not MissingTypeSymbol),
            // and layout calculation traverses Consumer -> Dependency -> Leaf cleanly.
            let consumerVal = TypeOf(consumerMod, "N5144Adj.ConsumerVal")
            let depField = consumerVal.Fields.Single((f MetadataFieldSymbol) -> f.Name == "Dep")
            Assert.IsType[MetadataTypeSymbol](depField.FieldType)
            Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(consumerVal, out var layout, pointerSize: 8))
            Assert.Equal(24, layout.Size)
            Assert.Equal(8, layout.Alignment)
            Assert.Equal(0, layout.Fields[0].Offset)
            Assert.Equal(8, layout.Fields[1].Offset)
            Assert.True(MetadataStructLayout.IsBlittable(consumerVal))
        } finally {
            try {
                if Directory.Exists(sharedDir) {
                    Directory.Delete(sharedDir, recursive: true)
                }
            } catch (IOException) {
                /* The test result does not depend on removing the fixture files. */
            }
        }
    }

    @Fact
    func SourceInlineArrayStruct_MatchesEmittedPeAndLiveCoreClrLayout() {
        const gsharpSource = `
package P5144SourceIA
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@InlineArray(3)
struct SourceInlineInt3 {
    var Element int32
}

@StructLayout(LayoutKind.Sequential, Pack: 1)
@InlineArray(3)
struct SourceInlineLong3Pack1 {
    var Element int64
}

@StructLayout(LayoutKind.Sequential)
struct SourceInlineLong3Pack1AfterByte {
    var Tag uint8
    var Buf SourceInlineLong3Pack1
}

@InlineArray(0)
struct SourceInlineZero {
    var Element int32
}

@InlineArray(3)
struct SourceInlineTwoFields {
    var A int32
    var B int32
}
`
        let tree = GSharpSyntaxTree.Parse(SourceText.From(gsharpSource))
        using let compilation = GSharpCompilation(tree)
        compilation.IsLibrary = true
        let scope_ = compilation.GlobalScope
        Assert.Empty(scope_.Diagnostics)

        let srcInt3 = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceInlineInt3")
        let srcLong3Pack1 = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceInlineLong3Pack1")
        let srcAfterByte = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceInlineLong3Pack1AfterByte")
        let srcZero = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceInlineZero")
        let srcTwoFields = scope_.Structs.Single((s StructSymbol) -> s.Name == "SourceInlineTwoFields")

        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(srcInt3, out var srcInt3Layout, pointerSize: 8))
        Assert.Equal(12, srcInt3Layout.Size)
        Assert.Equal(4, srcInt3Layout.Alignment)
        Assert.True(srcInt3Layout.IsInlineArray)
        Assert.Equal(3, srcInt3Layout.InlineArrayLength)

        Assert.True(
            MetadataStructLayout.TryComputeUnmanagedLayout(srcLong3Pack1, out var srcLong3Layout, pointerSize: 8)
        )
        Assert.Equal(24, srcLong3Layout.Size)
        Assert.Equal(1, srcLong3Layout.Alignment)

        Assert.True(
            MetadataStructLayout.TryComputeUnmanagedLayout(srcAfterByte, out var srcAfterLayout, pointerSize: 8)
        )
        Assert.Equal(25, srcAfterLayout.Size)
        Assert.Equal(1, srcAfterLayout.Alignment)
        Assert.Equal(1, srcAfterLayout.Fields[1].Offset)

        // Malformed source @InlineArray(0) and 2-field @InlineArray(3) fail closed.
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(srcZero, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(srcTwoFields, out _, pointerSize: 8))

        // Emit valid source @InlineArray structs to PE and verify source == emitted metadata == live CoreCLR.
        const validSource = `
package P5144SourceIAEmit
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

@InlineArray(3)
public struct SourceInlineInt3 {
    public var Element int32
}

@StructLayout(LayoutKind.Sequential, Pack: 1)
@InlineArray(3)
public struct SourceInlineLong3Pack1 {
    public var Element int64
}

@StructLayout(LayoutKind.Sequential)
public struct SourceInlineLong3Pack1AfterByte {
    public var Tag uint8
    public var Buf SourceInlineLong3Pack1
}
`
        let validTree = GSharpSyntaxTree.Parse(SourceText.From(validSource))
        using let emitCompilation = GSharpCompilation(validTree)
        emitCompilation.IsLibrary = true
        using let peStream = MemoryStream()
        let emitResult = emitCompilation.Emit(peStream, nil, nil, "SourceIAEmit5144")
        Assert.True(emitResult.Success)
        let peBytes = peStream.ToArray()

        using let handles = MetadataModel.Override(MetadataModelMode.Handles)
        using let baseResolver = ReferenceResolver.Default()
        let imgs = ImmutableArray.CreateBuilder[ReferenceImage]()
        imgs.Add(ReferenceImage(peBytes, nil, true))
        for m in baseResolver.ImageSet!!.Modules {
            imgs.Add(ReferenceImage(m.Image, m.Path, false))
        }
        let emittedSet = ReferenceImageSet(imgs.ToImmutable())
        let emittedMod = emittedSet.FindModule("SourceIAEmit5144")!!

        let alc = AssemblyLoadContext("SourceIAEmitOracle5144", isCollectible: true)
        try {
            let rtAsm = alc.LoadFromStream(MemoryStream(peBytes, writable: false))
            for name in[]string{
                "P5144SourceIAEmit.SourceInlineInt3",
                "P5144SourceIAEmit.SourceInlineLong3Pack1",
                "P5144SourceIAEmit.SourceInlineLong3Pack1AfterByte"
            } {
                let shortName = name.Substring(name.LastIndexOf('.') + 1)
                let srcSym = emitCompilation.GlobalScope.Structs.Single((s StructSymbol) -> s.Name == shortName)
                let metaSym = TypeOf(emittedMod, name)
                let rtType = rtAsm.GetType(name)!!
                Assert.True(
                    MetadataStructLayout.TryComputeUnmanagedLayout(srcSym, out var srcL, pointerSize: nint.Size)
                )
                Assert.True(
                    MetadataStructLayout.TryComputeUnmanagedLayout(metaSym, out var metaL, pointerSize: nint.Size)
                )
                let liveSize = RuntimeUnsafeSizeOf(rtType)
                Assert.Equal(liveSize, srcL.Size)
                Assert.Equal(liveSize, metaL.Size)
                Assert.Equal(srcL.Alignment, metaL.Alignment)
            }
        } finally {
            alc.Unload()
        }
    }

    @Fact
    func ExplicitLayoutWithManagedReferences_RejectsMisalignedGcSlotsAndReferenceNonReferenceOverlaps() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.InteropServices;",
                "namespace N5144ExpGc {",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct MisalignedObj { [FieldOffset(1)] public object Ref; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct OverlapObjAndInt { [FieldOffset(0)] public object Ref; [FieldOffset(0)] public int Num; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct OverlapObjAndTailByte { [FieldOffset(0)] public object Ref; [FieldOffset(4)] public byte Tail; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct NestedGcInner { [FieldOffset(0)] public int Tag; [FieldOffset(8)] public object Ref; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct NestedGcMisaligned { [FieldOffset(4)] public NestedGcInner Inner; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct NestedGcOverlapsInt { [FieldOffset(0)] public NestedGcInner Inner; [FieldOffset(8)] public int Clash; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct NestedNonRefOverlapsOuterObj { [FieldOffset(0)] public NestedGcInner Inner; [FieldOffset(0)] public object Clash; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct ValidTwoOverlappingRefs { [FieldOffset(0)] public object A; [FieldOffset(0)] public string B; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct ValidNestedDisjointInt { [FieldOffset(0)] public NestedGcInner Inner; [FieldOffset(0)] public int AliasTag; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "ExplicitGcCheck5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("ExplicitGcCheck5144")!!

        // Invalid CLR explicit GC layouts must fail closed even when allowManagedReferences: true.
        let invalidCases = []string{
            "N5144ExpGc.MisalignedObj",
            "N5144ExpGc.OverlapObjAndInt",
            "N5144ExpGc.OverlapObjAndTailByte",
            "N5144ExpGc.NestedGcMisaligned",
            "N5144ExpGc.NestedGcOverlapsInt",
            "N5144ExpGc.NestedNonRefOverlapsOuterObj"
        }
        Assert.NotEmpty(invalidCases)
        for name in invalidCases {
            let sym = TypeOf(module, name)
            Assert.False(
                MetadataStructLayout.TryComputeLayout(sym, out _, pointerSize: 8, allowManagedReferences: true),
                name
            )
        }

        // On 32-bit targets (pointerSize: 4), offset 4 IS pointer-aligned for a single object, while offset 1 is not.
        Assert.False(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144ExpGc.MisalignedObj"),
                out _,
                pointerSize: 4,
                allowManagedReferences: true
            )
        )
        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144ExpGc.NestedGcMisaligned"),
                out var nested32,
                pointerSize: 4,
                allowManagedReferences: true
            )
        )
        Assert.Equal(16, nested32.Size)

        // Valid overlapping references at aligned offset 0 and disjoint non-ref alias still succeed.
        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144ExpGc.ValidTwoOverlappingRefs"),
                out var twoRefs,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(8, twoRefs.Size)
        Assert.True(twoRefs.ContainsReferences)

        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144ExpGc.ValidNestedDisjointInt"),
                out var disjointInt,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(16, disjointInt.Size)
        Assert.True(disjointInt.ContainsReferences)
    }

    @Fact
    func BlittableDetector_Deep67LevelChain_DoesNotPoisonPersistentCacheForDescendants() {
        // 67-level single-field struct chain (S0 .. S66): querying S66 first hits MaxLayoutRecursionDepth (64),
        // but must NOT poison BlittableDetector's persistent cache for valid descendants like S10 or S2.
        let lines = List[string]()
        lines.Add("using System.Runtime.InteropServices;")
        lines.Add("namespace N5144Deep67 {")
        lines.Add("    [StructLayout(LayoutKind.Sequential)]")
        lines.Add("    public struct S0 { public int Value; }")
        for var i = 1; i <= 66; i++ {
            lines.Add("    [StructLayout(LayoutKind.Sequential)]")
            lines.Add("    public struct S${i} { public S${i - 1} Inner; }")
        }
        lines.Add("}")
        using let fixture = CSharpFixture(string.Join("\n", lines), assemblyName: "DeepChain67_5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("DeepChain67_5144")!!

        let top = TypeOf(module, "N5144Deep67.S66")
        let mid = TypeOf(module, "N5144Deep67.S10")
        let low = TypeOf(module, "N5144Deep67.S2")

        let sharedDetector = BlittableDetector()
        let freshDetector = BlittableDetector()

        // Query deep top first, then descendants on the SAME detector.
        Assert.False(sharedDetector.IsBlittable(top))
        Assert.Equal(freshDetector.IsBlittable(mid), sharedDetector.IsBlittable(mid))
        Assert.Equal(freshDetector.IsBlittable(low), sharedDetector.IsBlittable(low))
        Assert.True(sharedDetector.IsBlittable(mid))
        Assert.True(sharedDetector.IsBlittable(low))

        Assert.False(sharedDetector.IsUnmanaged(top))
        Assert.Equal(freshDetector.IsUnmanaged(mid), sharedDetector.IsUnmanaged(mid))
        Assert.Equal(freshDetector.IsUnmanaged(low), sharedDetector.IsUnmanaged(low))
        Assert.True(sharedDetector.IsUnmanaged(mid))
        Assert.True(sharedDetector.IsUnmanaged(low))
    }

    @Fact
    func MalformedInlineArrayAttributeBlobs_TruncatedTrailingOrNonZeroNamedArgs_AreRejected() {
        let peBytes = BuildMalformedInlineArrayBlobsPe("MalformedIABlobs5144")
        using let handles = MetadataModel.Override(MetadataModelMode.Handles)
        using let baseResolver = ReferenceResolver.Default()
        let combined = ImmutableArray.CreateBuilder[ReferenceImage]()
        combined.Add(ReferenceImage(peBytes, nil, true))
        for m in baseResolver.ImageSet!!.Modules {
            combined.Add(ReferenceImage(m.Image, m.Path, false))
        }
        let set = ReferenceImageSet(combined.ToImmutable())
        let mod = set.FindModule("MalformedIABlobs5144")!!

        // Truncated 6-byte blob (missing uint16 NumNamed), trailing garbage byte, and NumNamed == 1 must all fail closed.
        for badName in[]string{"InlineTruncated6", "InlineTrailingBytes", "InlineNonZeroNamed"} {
            let sym = TypeOf(mod, badName)
            Assert.False(sym.TryGetInlineArrayLength(out _), badName)
            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(sym, out _, pointerSize: 8), badName)
        }

        // Exact 8-byte valid blob (prolog=1, length=3, NumNamed=0) still succeeds with size 12.
        let validSym = TypeOf(mod, "InlineValid8")
        Assert.True(validSym.TryGetInlineArrayLength(out var validLen))
        Assert.Equal(3, validLen)
        Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(validSym, out var validLayout, pointerSize: 8))
        Assert.Equal(12, validLayout.Size)
    }

    @Fact
    func WithRuntimeReferences_UnreadableAdjacentDependency_DoesNotSkipReadableSiblingDependencies() {
        using let badDep = CSharpFixture(
            "namespace N5144Sib { public struct BadVal { public int X; } }",
            assemblyName: "SibBad5144"
        )
        using let goodDep = CSharpFixture(
            "using System.Runtime.InteropServices; namespace N5144Sib { [StructLayout(LayoutKind.Sequential)] public struct GoodVal { public long Value; } }",
            assemblyName: "SibGood5144"
        )
        using let consumer = CSharpFixture(
            "namespace N5144Sib { public struct ConsumerSib { public BadVal First; public GoodVal Second; } }",
            []MetadataReference{
                MetadataReference.CreateFromFile(badDep.AssemblyPath),
                MetadataReference.CreateFromFile(goodDep.AssemblyPath)
            },
            assemblyName: "SibConsumer5144"
        )

        let sharedDir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(sharedDir)
        let badCopy = Path.Combine(sharedDir, "SibBad5144.dll")
        let goodCopy = Path.Combine(sharedDir, "SibGood5144.dll")
        let consumerCopy = Path.Combine(sharedDir, "SibConsumer5144.dll")
        File.Copy(badDep.AssemblyPath, badCopy)
        File.Copy(goodDep.AssemblyPath, goodCopy)
        File.Copy(consumer.AssemblyPath, consumerCopy)

        var lockedBadStream FileStream? = nil
        var chmodApplied = false
        try {
            if OperatingSystem.IsWindows() {
                lockedBadStream = FileStream(badCopy, FileMode.Open, FileAccess.ReadWrite, FileShare.None)
            } else {
                File.SetUnixFileMode(badCopy, UnixFileMode.None)
                chmodApplied = true
            }
            using let handles = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithRuntimeReferences([]string{consumerCopy})
            let set = resolver.ImageSet!!

            Assert.NotNull(set.FindModule("SibConsumer5144"))
            // SibBad5144 threw on read, yet later sibling SibGood5144 MUST still be probed and present!
            let goodMod = set.FindModule("SibGood5144")
            Assert.NotNull(goodMod)
            Assert.False(goodMod!!.IsSearched)
            let consumerSym = TypeOf(set.FindModule("SibConsumer5144")!!, "N5144Sib.ConsumerSib")
            let secondField = consumerSym.Fields.Single((f MetadataFieldSymbol) -> f.Name == "Second")
            Assert.IsType[MetadataTypeSymbol](secondField.FieldType)
        } finally {
            lockedBadStream?.Dispose()
            if chmodApplied {
                try {
                    File.SetUnixFileMode(badCopy, UnixFileMode.UserRead | UnixFileMode.UserWrite)
                } catch (IOException) {
                    /* Failure to restore the fixture permissions must not replace the test result. */
                } catch (UnauthorizedAccessException) {
                    /* Failure to restore the fixture permissions must not replace the test result. */
                }
            }
            try {
                if Directory.Exists(sharedDir) {
                    Directory.Delete(sharedDir, recursive: true)
                }
            } catch (IOException) {
                /* The test result does not depend on removing the fixture files. */
            }
        }
    }

    @Fact
    func VariableWidthVectorStruct_AndEnclosingStruct_FailClosed() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Numerics;",
                "using System.Runtime.InteropServices;",
                "namespace N5144Vec {",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct WithVector { public byte Tag; public Vector<int> Vec; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "VariableWidthVec5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let vecResolved = set.TryResolveVisibleName("System.Numerics.Vector`1", requireCoreLibrary: false)
        Assert.NotNull(vecResolved)
        let vecDef = set.GetTypeSymbol(vecResolved!!)!!
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(set, vecDef, ImmutableArray.Create(TypeSymbol.Int32), out var vecInt)
        )
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(vecInt, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.TryComputeLayout(vecInt, out _, pointerSize: 8, allowManagedReferences: true))

        let withVec = TypeOf(set.FindModule("VariableWidthVec5144")!!, "N5144Vec.WithVector")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(withVec, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(withVec, out _, pointerSize: 8, allowManagedReferences: true)
        )
    }

    @Fact
    func ReferenceContainingExplicitDiamondDag_25Levels_DeduplicatesRangesInLinearTime() {
        // S0 has one object field at offset 0; each Si overlays two S_{i-1} fields at offset 0.
        // Without range deduplication/coalescing, S25 materializes 2^25 (~33.5M) identical GC ranges.
        let lines = List[string]()
        lines.Add("using System.Runtime.InteropServices;")
        lines.Add("namespace N5144RefDiamond {")
        lines.Add("    [StructLayout(LayoutKind.Explicit)]")
        lines.Add("    public struct S0 { [FieldOffset(0)] public object Ref; }")
        for var i = 1; i <= 25; i++ {
            lines.Add("    [StructLayout(LayoutKind.Explicit)]")
            lines.Add(
                "    public struct S${i} { [FieldOffset(0)] public S${i - 1} A; [FieldOffset(0)] public S${i - 1} B; }"
            )
        }
        lines.Add("}")
        using let fixture = CSharpFixture(string.Join("\n", lines), assemblyName: "RefDiamondDag5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("RefDiamondDag5144")!!
        let top = TypeOf(module, "N5144RefDiamond.S25")

        Assert.True(
            MetadataStructLayout.TryComputeLayout(top, out var layout, pointerSize: 8, allowManagedReferences: true)
        )
        Assert.Equal(8, layout.Size)
        Assert.Equal(8, layout.Alignment)
        Assert.True(layout.ContainsReferences)
        Assert.Single(layout.GcSlotRanges)
    }

    @Fact
    func ReferenceContainingExplicitAndInlineArrayLayouts_FloorAlignmentAndRoundSizeToPointerSize() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.CompilerServices;",
                "using System.Runtime.InteropServices;",
                "namespace N5144RefRound {",
                "    [StructLayout(LayoutKind.Explicit, Size = 9)]",
                "    public struct ExpRefSize9 { [FieldOffset(0)] public object R; [FieldOffset(8)] public byte B; }",
                "    [StructLayout(LayoutKind.Explicit, Pack = 1)]",
                "    public struct ExpRefPack1 { [FieldOffset(0)] public object R; [FieldOffset(8)] public byte B; }",
                "    [StructLayout(LayoutKind.Sequential, Pack = 1)]",
                "    [InlineArray(3)]",
                "    public struct InlineRefPack1 { private object _e; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "RefRound5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("RefRound5144")!!
        let alc = AssemblyLoadContext("RefRoundOracle5144", isCollectible: true)
        try {
            let rtAsm = alc.LoadFromStream(MemoryStream(File.ReadAllBytes(fixture.AssemblyPath), writable: false))

            let expSize9 = TypeOf(module, "N5144RefRound.ExpRefSize9")
            Assert.True(
                MetadataStructLayout.TryComputeLayout(
                    expSize9,
                    out var size9Layout64,
                    pointerSize: 8,
                    allowManagedReferences: true
                )
            )
            Assert.Equal(16, size9Layout64.Size)
            Assert.Equal(8, size9Layout64.Alignment)
            if nint.Size == 8 {
                Assert.Equal(RuntimeUnsafeSizeOf(rtAsm.GetType("N5144RefRound.ExpRefSize9")!!), size9Layout64.Size)
            }
            Assert.True(
                MetadataStructLayout.TryComputeLayout(
                    expSize9,
                    out var size9Layout32,
                    pointerSize: 4,
                    allowManagedReferences: true
                )
            )
            Assert.Equal(12, size9Layout32.Size)
            Assert.Equal(4, size9Layout32.Alignment)

            let expPack1 = TypeOf(module, "N5144RefRound.ExpRefPack1")
            Assert.True(
                MetadataStructLayout.TryComputeLayout(
                    expPack1,
                    out var pack1Layout64,
                    pointerSize: 8,
                    allowManagedReferences: true
                )
            )
            Assert.Equal(16, pack1Layout64.Size)
            Assert.Equal(8, pack1Layout64.Alignment)
            if nint.Size == 8 {
                Assert.Equal(RuntimeUnsafeSizeOf(rtAsm.GetType("N5144RefRound.ExpRefPack1")!!), pack1Layout64.Size)
            }

            let inlineRefPack1 = TypeOf(module, "N5144RefRound.InlineRefPack1")
            Assert.True(
                MetadataStructLayout.TryComputeLayout(
                    inlineRefPack1,
                    out var inlineRefLayout64,
                    pointerSize: 8,
                    allowManagedReferences: true
                )
            )
            Assert.Equal(24, inlineRefLayout64.Size)
            Assert.Equal(8, inlineRefLayout64.Alignment)
            if nint.Size == 8 {
                Assert.Equal(
                    RuntimeUnsafeSizeOf(rtAsm.GetType("N5144RefRound.InlineRefPack1")!!),
                    inlineRefLayout64.Size
                )
            }
        } finally {
            alc.Unload()
        }
    }

    @Fact
    func ExplicitLayoutNestedPadding_IsTreatedAsNonReferenceStorage_RejectingOuterReferenceOverlap() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.InteropServices;",
                "namespace N5144NestedPad {",
                "    [StructLayout(LayoutKind.Explicit, Size = 16)]",
                "    public struct InnerRefPad { [FieldOffset(0)] public object R; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct OuterRefOverlapsInnerPadding { [FieldOffset(0)] public InnerRefPad Inner; [FieldOffset(8)] public object Other; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct OuterIntOverlapsInnerPadding { [FieldOffset(0)] public InnerRefPad Inner; [FieldOffset(8)] public int Num; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct OuterRefAliasesInnerRef { [FieldOffset(0)] public InnerRefPad Inner; [FieldOffset(0)] public string Alias; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "NestedPad5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("NestedPad5144")!!

        // Outer reference at offset 8 overlaps InnerRefPad's [8, 16) padding -> CoreCLR throws TypeLoadException -> fail closed.
        Assert.False(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144NestedPad.OuterRefOverlapsInnerPadding"),
                out _,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )

        // Outer non-reference at offset 8 and outer reference aliasing InnerRefPad's GC slot at offset 0 remain valid.
        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144NestedPad.OuterIntOverlapsInnerPadding"),
                out var intPadLayout,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(16, intPadLayout.Size)
        Assert.Equal(8, intPadLayout.Alignment)

        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144NestedPad.OuterRefAliasesInnerRef"),
                out var aliasLayout,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(16, aliasLayout.Size)
        Assert.Equal(8, aliasLayout.Alignment)
    }

    @Fact
    func InlineArrayWithMultipleSeparatedReferenceSlots_InExplicitWrapper_HasExactComplement() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.CompilerServices;",
                "using System.Runtime.InteropServices;",
                "namespace N5144MultiRefIA {",
                "    [StructLayout(LayoutKind.Explicit, Size = 32)]",
                "    public struct TwoRefElem { [FieldOffset(0)] public object A; [FieldOffset(16)] public object B; }",
                "    [InlineArray(2)]",
                "    public struct TwoRefArray2 { private TwoRefElem _e; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapOnly { [FieldOffset(0)] public TwoRefArray2 Arr; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapWithAlignedRefAliasAt16 { [FieldOffset(0)] public TwoRefArray2 Arr; [FieldOffset(16)] public object Alias; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapWithAlignedRefAliasAt32 { [FieldOffset(0)] public TwoRefArray2 Arr; [FieldOffset(32)] public object Alias; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapWithIntInGapAt8 { [FieldOffset(0)] public TwoRefArray2 Arr; [FieldOffset(8)] public int Gap; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapWithBadRefInGapAt8 { [FieldOffset(0)] public TwoRefArray2 Arr; [FieldOffset(8)] public object Bad; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapWithBadRefInGapAt24 { [FieldOffset(0)] public TwoRefArray2 Arr; [FieldOffset(24)] public object Bad; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapWithBadIntOnRefAt16 { [FieldOffset(0)] public TwoRefArray2 Arr; [FieldOffset(16)] public int Bad; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "MultiRefIA5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("MultiRefIA5144")!!

        // Valid: array alone, explicit wrapper alone, valid ref aliases at 16/32, and int in non-ref gap at 8.
        for validName in[]string{
            "N5144MultiRefIA.TwoRefArray2",
            "N5144MultiRefIA.WrapOnly",
            "N5144MultiRefIA.WrapWithAlignedRefAliasAt16",
            "N5144MultiRefIA.WrapWithAlignedRefAliasAt32",
            "N5144MultiRefIA.WrapWithIntInGapAt8"
        } {
            let sym = TypeOf(module, validName)
            Assert.True(
                MetadataStructLayout.TryComputeLayout(
                    sym,
                    out var layout,
                    pointerSize: 8,
                    allowManagedReferences: true
                ),
                validName
            )
            Assert.Equal(64, layout.Size)
            Assert.Equal(8, layout.Alignment)
            Assert.True(layout.ContainsReferences)
        }

        // Invalid: outer ref in padding gap (8 or 24) and outer int overlapping ref slot (16).
        for invalidName in[]string{
            "N5144MultiRefIA.WrapWithBadRefInGapAt8",
            "N5144MultiRefIA.WrapWithBadRefInGapAt24",
            "N5144MultiRefIA.WrapWithBadIntOnRefAt16"
        } {
            let sym = TypeOf(module, invalidName)
            Assert.False(
                MetadataStructLayout.TryComputeLayout(sym, out _, pointerSize: 8, allowManagedReferences: true),
                invalidName
            )
        }
    }

    @Fact
    func FixedWidthSimdIntrinsicVectors_AndEnclosingStruct_FailClosed() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.InteropServices;",
                "using System.Runtime.Intrinsics;",
                "namespace N5144SimdVec {",
                "    [StructLayout(LayoutKind.Sequential, Pack = 16)]",
                "    public struct WithVector128 { public byte Tag; public Vector128<int> Vec; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "SimdVec5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!

        let vectorNames = []string{
            "System.Runtime.Intrinsics.Vector64`1",
            "System.Runtime.Intrinsics.Vector128`1",
            "System.Runtime.Intrinsics.Vector256`1",
            "System.Runtime.Intrinsics.Vector512`1"
        }
        Assert.NotEmpty(vectorNames)
        for vecName in vectorNames {
            let resolved = set.TryResolveVisibleName(vecName, requireCoreLibrary: false)
            Assert.NotNull(resolved)
            let def = set.GetTypeSymbol(resolved!!)!!
            Assert.True(
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    def,
                    ImmutableArray.Create(TypeSymbol.Int32),
                    out var closed
                ),
                vecName
            )
            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(closed, out _, pointerSize: 8), vecName)
            Assert.False(
                MetadataStructLayout.TryComputeLayout(closed, out _, pointerSize: 8, allowManagedReferences: true),
                vecName
            )
        }

        let withVec128 = TypeOf(set.FindModule("SimdVec5144")!!, "N5144SimdVec.WithVector128")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(withVec128, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(withVec128, out _, pointerSize: 8, allowManagedReferences: true)
        )
    }

    @Fact
    func Int128AndUInt128_AndEnclosingDiyFp128Shape_FailClosed() {
        // Reproduces System.Number+DiyFp128TrigReduceArg: System.Int128 / System.UInt128 have OS/ABI-dependent
        // alignment (16-byte aligned on 64-bit Unix -> size 64 vs 8-byte aligned on Windows x64 -> size 56).
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System;",
                "using System.Runtime.InteropServices;",
                "namespace N5144Int128 {",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct DiyFp128Shape { public uint Sign; public int Exponent; public ulong Hi; public ulong Lo; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct DiyFp128TrigReduceArgShape { public DiyFp128Shape Value; public UInt128 Coefficient; public int Exponent; public uint Sign; public bool UseDecimal; }",
                "    [StructLayout(LayoutKind.Sequential)]",
                "    public struct BytePlusInt128 { public byte Tag; public Int128 Value; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "Int128Shape5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!

        for name in[]string{"System.Int128", "System.UInt128"} {
            let resolved = set.TryResolveVisibleName(name, requireCoreLibrary: true)
            Assert.NotNull(resolved)
            let sym = set.GetTypeSymbol(resolved!!)!!
            Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(sym, out _, pointerSize: 8), name)
            Assert.False(
                MetadataStructLayout.TryComputeLayout(sym, out _, pointerSize: 8, allowManagedReferences: true),
                name
            )
            // Blittability and unmanaged classification remain true (only ABI-dependent layout fails closed).
            Assert.True(MetadataStructLayout.IsBlittable(sym), name)
            Assert.True(MetadataStructLayout.IsUnmanaged(sym), name)
        }

        let mod = set.FindModule("Int128Shape5144")!!
        let trigArg = TypeOf(mod, "N5144Int128.DiyFp128TrigReduceArgShape")
        let byteInt128 = TypeOf(mod, "N5144Int128.BytePlusInt128")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(trigArg, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(trigArg, out _, pointerSize: 8, allowManagedReferences: true)
        )
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(byteInt128, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(byteInt128, out _, pointerSize: 8, allowManagedReferences: true)
        )
        Assert.True(MetadataStructLayout.IsBlittable(byteInt128))
        Assert.True(MetadataStructLayout.IsUnmanaged(trigArg))
    }

    @Fact
    func LargeInlineArray_4097ElementsWithLeadingNonRefBytes_InExplicitWrapper_SucceedsViaCommonPeriod() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.CompilerServices;",
                "using System.Runtime.InteropServices;",
                "namespace N5144PeriodIA {",
                "    [StructLayout(LayoutKind.Explicit, Size = 32)]",
                "    public struct LeadingGapElem { [FieldOffset(0)] public int Head; [FieldOffset(8)] public object Ref; }",
                "    [InlineArray(4097)]",
                "    public struct LeadingGapArray4097 { private LeadingGapElem _e; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct Wrap4097 { [FieldOffset(0)] public LeadingGapArray4097 Arr; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct Wrap4097ValidAlias { [FieldOffset(0)] public LeadingGapArray4097 Arr; [FieldOffset(40)] public object Alias; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct Wrap4097BadRefAt0 { [FieldOffset(0)] public LeadingGapArray4097 Arr; [FieldOffset(0)] public object Bad; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct Wrap4097BadRefAt16 { [FieldOffset(0)] public LeadingGapArray4097 Arr; [FieldOffset(16)] public object Bad; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "PeriodIA4097_5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("PeriodIA4097_5144")!!

        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144PeriodIA.Wrap4097"),
                out var wrapLayout,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(4097 * 32, wrapLayout.Size)
        Assert.Equal(8, wrapLayout.Alignment)
        Assert.True(wrapLayout.ContainsReferences)

        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144PeriodIA.Wrap4097ValidAlias"),
                out var aliasLayout,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(4097 * 32, aliasLayout.Size)

        Assert.False(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144PeriodIA.Wrap4097BadRefAt0"),
                out _,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.False(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144PeriodIA.Wrap4097BadRefAt16"),
                out _,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
    }

    @Fact
    func LargeInlineArray_OneMillionRefElements_InExplicitWrapper_ChecksOverlapInConstantTime() {
        let csharpSource = string.Join(
            "\n",
            []string{
                "using System.Runtime.CompilerServices;",
                "using System.Runtime.InteropServices;",
                "namespace N5144MillionIA {",
                "    [StructLayout(LayoutKind.Explicit, Size = 16)]",
                "    public struct RefAndTag { [FieldOffset(0)] public object R; [FieldOffset(8)] public int Tag; }",
                "    [InlineArray(1000000)]",
                "    public struct MillionArr { private RefAndTag _e; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapMillion { [FieldOffset(0)] public MillionArr Arr; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapMillionValidAlias { [FieldOffset(0)] public MillionArr Arr; [FieldOffset(0)] public object Alias; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapMillionBadRef { [FieldOffset(0)] public MillionArr Arr; [FieldOffset(8)] public object Bad; }",
                "    [InlineArray(1000000)]",
                "    public struct MillionArr24 { private RefAndTag24 _e; }",
                "    [StructLayout(LayoutKind.Explicit, Size = 24)]",
                "    public struct RefAndTag24 { [FieldOffset(0)] public object R; [FieldOffset(8)] public long Tag; }",
                "    [StructLayout(LayoutKind.Explicit)]",
                "    public struct WrapUnequalMillion { [FieldOffset(0)] public MillionArr A; [FieldOffset(0)] public MillionArr24 B; }",
                "}"
            }
        )
        using let fixture = CSharpFixture(csharpSource, assemblyName: "MillionIA5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("MillionIA5144")!!

        // Equal-stride O(1) overlap check: 1,000,000-element explicit wrapper succeeds in milliseconds.
        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144MillionIA.WrapMillion"),
                out var wrapLayout,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(16_000_000, wrapLayout.Size)
        Assert.Equal(8, wrapLayout.Alignment)

        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144MillionIA.WrapMillionValidAlias"),
                out var aliasLayout,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(16_000_000, aliasLayout.Size)

        Assert.False(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144MillionIA.WrapMillionBadRef"),
                out _,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )

        // Unequal-stride huge arrays (16 vs 24): overlap at offset 16 (ref in A vs non-ref in B) fails closed quickly.
        Assert.False(
            MetadataStructLayout.TryComputeLayout(
                TypeOf(module, "N5144MillionIA.WrapUnequalMillion"),
                out _,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )

        // Direct O(1) equal-stride and bounded unequal-stride TryOverlaps checks.
        let eqA = MetadataByteRange(0, 8, 16, 100_000_000)
        let eqB = MetadataByteRange(8, 8, 16, 100_000_000)
        Assert.True(MetadataByteRange.TryOverlaps(eqA, eqB, out var eqDisjoint))
        Assert.False(eqDisjoint)

        let eqC = MetadataByteRange(16, 8, 16, 100_000_000)
        Assert.True(MetadataByteRange.TryOverlaps(eqA, eqC, out var eqOverlap))
        Assert.True(eqOverlap)

        // Non-overlapping unequal strides exceeding the 4096-step budget fail closed (TryOverlaps returns false).
        let uneqA = MetadataByteRange(0, 8, 16, 100_000)
        let uneqB = MetadataByteRange(8, 8, 32, 100_000)
        Assert.False(MetadataByteRange.TryOverlaps(uneqA, uneqB, out _))
    }

    @Fact
    func DisjointExplicitDiamondDag_20Levels_CompletesBoundedWithoutQuadraticBlowup() {
        // S0 is a 16-byte explicit struct with object at offset 0. Each Si places two disjoint Si-1 fields
        // side by side at offset 0 and offset (16 << (i - 1)), doubling the disjoint GC slot count each level.
        let lines = List[string]()
        lines.Add("using System.Runtime.InteropServices;")
        lines.Add("namespace N5144DisjointDiamond {")
        lines.Add("    [StructLayout(LayoutKind.Explicit, Size = 16)]")
        lines.Add("    public struct S0 { [FieldOffset(0)] public object Ref; }")
        for var i = 1; i <= 20; i++ {
            let halfSize = 16 << (i - 1)
            lines.Add("    [StructLayout(LayoutKind.Explicit)]")
            lines.Add(
                "    public struct S${i} { [FieldOffset(0)] public S${i - 1} Left; [FieldOffset(${halfSize})] public S${i - 1} Right; }"
            )
        }
        lines.Add("}")
        using let fixture = CSharpFixture(string.Join("\n", lines), assemblyName: "DisjointDiamond5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("DisjointDiamond5144")!!

        // S12 has 4096 disjoint GC slots: verified in O(R + N) via sorted two-pointer sweep.
        let s12 = TypeOf(module, "N5144DisjointDiamond.S12")
        Assert.True(
            MetadataStructLayout.TryComputeLayout(s12, out var layout12, pointerSize: 8, allowManagedReferences: true)
        )
        Assert.Equal(16 << 12, layout12.Size)
        Assert.Equal(4096, layout12.GcSlotRanges.Length)

        // S20 would require 2^20 disjoint GC ranges: fails closed immediately at the 4096-range bound.
        let s20 = TypeOf(module, "N5144DisjointDiamond.S20")
        Assert.False(MetadataStructLayout.TryComputeLayout(s20, out _, pointerSize: 8, allowManagedReferences: true))
    }

    @Fact
    func NestedInlineArrayOverDisjointExplicitStruct_ExceedsAggregateRangeBudget_FailsClosedQuickly() {
        // S11 has 2048 disjoint GC ranges. InnerArr ([InlineArray(2)] of S11) produces 2048 strided ranges
        // with Count == 2. OuterArr ([InlineArray(2048)] of InnerArr) would expand 2048 * 2048 = 4,194,304
        // ranges if the budget were checked per span instead of against aggregate builder.Count.
        let lines = List[string]()
        lines.Add("using System.Runtime.CompilerServices;")
        lines.Add("using System.Runtime.InteropServices;")
        lines.Add("namespace N5144NestedIA {")
        lines.Add("    [StructLayout(LayoutKind.Explicit, Size = 16)]")
        lines.Add("    public struct S0 { [FieldOffset(0)] public object Ref; }")
        for var i = 1; i <= 11; i++ {
            let halfSize = 16 << (i - 1)
            lines.Add("    [StructLayout(LayoutKind.Explicit)]")
            lines.Add(
                "    public struct S${i} { [FieldOffset(0)] public S${i - 1} Left; [FieldOffset(${halfSize})] public S${i - 1} Right; }"
            )
        }
        lines.Add("    [InlineArray(2)]")
        lines.Add("    public struct InnerArr { private S11 _e; }")
        lines.Add("    [InlineArray(2048)]")
        lines.Add("    public struct OuterArr { private InnerArr _e; }")
        lines.Add("}")
        using let fixture = CSharpFixture(string.Join("\n", lines), assemblyName: "NestedIA5144")
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let module = resolver.ImageSet!!.FindModule("NestedIA5144")!!

        let innerArr = TypeOf(module, "N5144NestedIA.InnerArr")
        Assert.True(
            MetadataStructLayout.TryComputeLayout(
                innerArr,
                out var innerLayout,
                pointerSize: 8,
                allowManagedReferences: true
            )
        )
        Assert.Equal(2048, innerLayout.GcSlotRanges.Length)

        let outerArr = TypeOf(module, "N5144NestedIA.OuterArr")
        Assert.False(
            MetadataStructLayout.TryComputeLayout(outerArr, out _, pointerSize: 8, allowManagedReferences: true)
        )
    }

    @Fact
    func ExplicitRefStructWithByRefField_ObjectAndRefIntAtOffset0_FailsClosed() {
        // CoreCLR rejects overlapping an object reference with an interior byref (`ref int`) at offset 0
        // (TypeLoadException). Interior byref fields must fail closed until separate byref-slot tracking exists.
        let peBytes = BuildExplicitByRefStructPe("ExplicitByRef5144")
        using let handles = MetadataModel.Override(MetadataModelMode.Handles)
        using let baseResolver = ReferenceResolver.Default()
        let combined = ImmutableArray.CreateBuilder[ReferenceImage]()
        combined.Add(ReferenceImage(peBytes, nil, true))
        for m in baseResolver.ImageSet!!.Modules {
            combined.Add(ReferenceImage(m.Image, m.Path, false))
        }
        let set = ReferenceImageSet(combined.ToImmutable())
        let mod = set.FindModule("ExplicitByRef5144")!!

        let objAndRef = TypeOf(mod, "ExplicitObjectAndRefInt")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(objAndRef, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(objAndRef, out _, pointerSize: 8, allowManagedReferences: true)
        )

        let refOnly = TypeOf(mod, "ExplicitRefIntOnly")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(refOnly, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(refOnly, out _, pointerSize: 8, allowManagedReferences: true)
        )
    }

    @Fact
    func BranchingGenericRecursion_GrowPairTT_CompletesInLinearTimeAndFailsClosed() {
        // Synthetic PE with `Pair<T1, T2>` and `struct Grow<T> { Grow<Pair<T, T>> Next; }`.
        // Each depth step shares the same TypeSymbol in both type arguments of Pair<X, X>, creating a 2^depth
        // tree over only `depth` unique TypeSymbols. Visited deduplication keeps traversal O(depth).
        let peBytes = BuildBranchingGenericRecursionPe("BranchingRec5144")
        using let handles = MetadataModel.Override(MetadataModelMode.Handles)
        using let baseResolver = ReferenceResolver.Default()
        let combined = ImmutableArray.CreateBuilder[ReferenceImage]()
        combined.Add(ReferenceImage(peBytes, nil, true))
        for m in baseResolver.ImageSet!!.Modules {
            combined.Add(ReferenceImage(m.Image, m.Path, false))
        }
        let set = ReferenceImageSet(combined.ToImmutable())
        let mod = set.FindModule("BranchingRec5144")!!
        let growDef = TypeOf(mod, "Grow`1")

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                growDef,
                ImmutableArray.Create(TypeSymbol.Int32),
                out var growInt
            )
        )
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(growInt, out _, pointerSize: 8))
        Assert.False(
            MetadataStructLayout.TryComputeLayout(growInt, out _, pointerSize: 8, allowManagedReferences: true)
        )
        Assert.False(MetadataStructLayout.IsBlittable(growInt))
        Assert.False(MetadataStructLayout.IsUnmanaged(growInt))
    }

    @Fact
    func MissingDependencyMissingOffsetCyclicAndMalformedInlineArrayStructs_FailClosedWithoutThrowing() {
        // 1. Missing dependency field type.
        using let dep = CSharpFixture(
            "namespace N5144Miss { public struct DepVal { public int X; } }",
            assemblyName: "MissingDep5144"
        )
        using let consumer = CSharpFixture(
            "using System.Runtime.InteropServices; [StructLayout(LayoutKind.Sequential)] public struct UsesMissing { public N5144Miss.DepVal D; }",
            []MetadataReference{MetadataReference.CreateFromFile(dep.AssemblyPath)},
            assemblyName: "ConsumerMissing5144"
        )
        using let missingResolver = HandleResolver([]string{consumer.AssemblyPath})
        let missingSet = missingResolver.ImageSet!!
        let usesMissing = TypeOf(missingSet.FindModule("ConsumerMissing5144")!!, "UsesMissing")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(usesMissing, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.IsBlittable(usesMissing))
        Assert.False(MetadataStructLayout.IsUnmanaged(usesMissing))

        // 2. Synthetic PE: cyclic value types (CycleA -> CycleB -> CycleA), missing FieldOffset on ExplicitLayout,
        //    infinite generic struct recursion (Inf<T> -> Inf<Inf<T>>), and malformed [InlineArray(0)].
        let malformedImage = BuildMalformedLayoutPe("MalformedLayout5144")
        using let handles = MetadataModel.Override(MetadataModelMode.Handles)
        using let baseResolver = ReferenceResolver.Default()
        let combinedImages = ImmutableArray.CreateBuilder[ReferenceImage]()
        combinedImages.Add(ReferenceImage(malformedImage, nil, true))
        for m in baseResolver.ImageSet!!.Modules {
            combinedImages.Add(ReferenceImage(m.Image, m.Path, false))
        }
        let malformedSet = ReferenceImageSet(combinedImages.ToImmutable())
        let malformedMod = malformedSet.FindModule("MalformedLayout5144")!!

        let cycleA = TypeOf(malformedMod, "CycleA")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(cycleA, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.IsBlittable(cycleA))
        Assert.False(MetadataStructLayout.IsUnmanaged(cycleA))

        let missingOffset = TypeOf(malformedMod, "ExplicitNoOffset")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(missingOffset, out _, pointerSize: 8))

        let badInlineZero = TypeOf(malformedMod, "InlineZero")
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(badInlineZero, out _, pointerSize: 8))

        let infDef = TypeOf(malformedMod, "Inf`1")
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                malformedSet,
                infDef,
                ImmutableArray.Create(TypeSymbol.Int32),
                out var infInt
            )
        )
        Assert.False(MetadataStructLayout.TryComputeUnmanagedLayout(infInt, out _, pointerSize: 8))
        Assert.False(MetadataStructLayout.IsBlittable(infInt))
        Assert.False(MetadataStructLayout.IsUnmanaged(infInt))
    }

    @Fact
    func DefaultAndWithRuntimeReferences_ExposeImageBackedSets_DeduplicateHostImages_AndCompareCleanly() {
        using let fixture = CSharpFixture(
            "namespace N5144RuntimeImg { public struct RuntimePoint { public int X; public int Y; } }",
            assemblyName: "RuntimeImg5144"
        )

        // Default `mlc` mode keeps ImageSet == nil (zero overhead).
        {
            using let mlc = MetadataModel.Override(MetadataModelMode.Mlc)
            using let defMlc = ReferenceResolver.Default()
            using let rtMlc = ReferenceResolver.WithRuntimeReferences([]string{fixture.AssemblyPath})
            Assert.Null(defMlc.ImageSet)
            Assert.Null(rtMlc.ImageSet)
        }

        // `handles` mode builds valid ReferenceImageSets with resolved well-known types and shared host byte[].
        {
            using let handles = MetadataModel.Override(MetadataModelMode.Handles)
            using let def1 = ReferenceResolver.Default()
            using let def2 = ReferenceResolver.Default()
            using let rt = ReferenceResolver.WithRuntimeReferences([]string{fixture.AssemblyPath})
            using let refs = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})

            let set1 = def1.ImageSet!!
            let set2 = def2.ImageSet!!
            let rtSet = rt.ImageSet!!
            let refsSet = refs.ImageSet!!
            Assert.True(set1.SearchedCount > 0)
            Assert.True(rtSet.SearchedCount > 0)

            // Core well-known types resolve on both Default() and WithRuntimeReferences(...).
            let requiredSpecials = []SpecialType{
                SpecialType.Object,
                SpecialType.String,
                SpecialType.ValueType,
                SpecialType.Enum,
                SpecialType.Nullable,
                SpecialType.ValueTuple2,
                SpecialType.ValueTuple8,
                SpecialType.Decimal,
                SpecialType.IntPtr
            }
            Assert.NotEmpty(requiredSpecials)
            for special in requiredSpecials {
                Assert.True(set1.WellKnown.Get(special).IsResolved, special.ToString())
                Assert.True(rtSet.WellKnown.Get(special).IsResolved, special.ToString())
            }

            // Explicit runtime fixture is present and resolvable as a handle-backed MetadataTypeSymbol.
            let runtimeMod = rtSet.FindModule("RuntimeImg5144")
            Assert.NotNull(runtimeMod)
            let pointSym = TypeOf(runtimeMod!!, "N5144RuntimeImg.RuntimePoint")
            Assert.True(MetadataStructLayout.TryComputeUnmanagedLayout(pointSym, out var pointLayout, pointerSize: 8))
            Assert.Equal(8, pointLayout.Size)
            Assert.Equal(4, pointLayout.Alignment)

            // SharedHostAssemblyBytes deduplicates host TPA byte[] images across Default(), WithRuntimeReferences,
            // and WithReferences (zero duplicate copies in memory).
            let core1 = set1.FindModule("System.Private.CoreLib")!!
            let core2 = set2.FindModule("System.Private.CoreLib")!!
            let coreRt = rtSet.FindModule("System.Private.CoreLib")!!
            let coreRefs = refsSet.FindModule("System.Private.CoreLib")!!
            Assert.Same(core1.Image, core2.Image)
            Assert.Same(core1.Image, coreRt.Image)
            Assert.Same(core1.Image, coreRefs.Image)

            let sysRt1 = set1.FindModule("System.Runtime")!!
            let sysRt2 = set2.FindModule("System.Runtime")!!
            let sysRtRt = rtSet.FindModule("System.Runtime")!!
            Assert.Same(sysRt1.Image, sysRt2.Image)
            Assert.Same(sysRt1.Image, sysRtRt.Image)
        }

        // Dynamic / in-memory assembly with no Location is skipped gracefully without throwing.
        let dynamicAsm = AssemblyBuilder.DefineDynamicAssembly(
            AssemblyName("DynamicNoLocation5144"),
            AssemblyBuilderAccess.RunAndCollect
        )
        let hostSet = ReferenceResolver.TryBuildHostImageSet(
            ImmutableArray.Create[Assembly](typeof(object).Assembly, dynamicAsm)
        )!!
        Assert.NotNull(hostSet.FindModule("System.Private.CoreLib"))
        Assert.Null(hostSet.FindModule("DynamicNoLocation5144"))
    }

    @Fact
    func CompareMode_DefaultAndWithRuntimeReferences_ReportZeroDisagreements() {
        using let fixture = CSharpFixture(
            "namespace N5144CompareHost { public struct Pair { public byte A; public long B; } }",
            assemblyName: "CompareHost5144"
        )
        let directory = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(directory)
        let phasePath = Path.Combine(directory, "host-compare-phases.json")
        try {
            using let measurements = CompilationMeasurements.Start("issue5144-host-compare", phasePath)
            using let compare = MetadataModel.Override(MetadataModelMode.Compare)
            using let defResolver = ReferenceResolver.Default()
            Assert.NotNull(defResolver.ImageSet)
            let defDisagreements = measurements.GetCounter(MetadataModelComparison.CounterName)
            if defDisagreements != 0 {
                let all = MetadataModelComparison.Compare(defResolver, defResolver.ImageSet)
                let summary = string.Join(
                    "\n",
                    all
                        .GroupBy((d ModelDisagreement) -> d.Question)
                        .Select(
                            (
                                g IGrouping[string, ModelDisagreement]
                            ) -> "${g.Key}: ${g.Count()} (e.g. ${g.First().Subject}: exp=[${g.First().Expected}] act=[${g.First().Actual}])"
                        )
                )
                Assert.Fail("Default() compare mode had ${defDisagreements} disagreements:\n${summary}")
            }

            using let rtResolver = ReferenceResolver.WithRuntimeReferences([]string{fixture.AssemblyPath})
            Assert.NotNull(rtResolver.ImageSet)
            let rtDisagreements = measurements.GetCounter(MetadataModelComparison.CounterName)
            if rtDisagreements != 0 {
                let reportPath = phasePath + ".model-disagreements.txt"
                let sample = if File.Exists(reportPath) {
                    string.Join("\n", File.ReadLines(reportPath).Take(60))
                } else {
                    "(no report)"
                }
                Assert.Fail("WithRuntimeReferences() compare mode had ${rtDisagreements} disagreements:\n${sample}")
            }

            // Bind and compile a small G# program against the compare-mode Default() resolver.
            const source = `
package P5144HostCompile
import System
func Main() {
    let x int32 = 42
    Console.WriteLine(x)
}
`
            let tree = GSharpSyntaxTree.Parse(SourceText.From(source))
            using let compilation = GSharpCompilation(defResolver, tree)
            let diagnostics = compilation.GetDiagnostics()
            Assert.Empty(diagnostics)
        } finally {
            try {
                if Directory.Exists(directory) {
                    Directory.Delete(directory, recursive: true)
                }
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    private func HandleResolver(paths []string) ReferenceResolver {
        using let _ = MetadataModel.Override(MetadataModelMode.Handles)
        return ReferenceResolver.WithReferences(paths)
    }

    private func TypeOf(module MetadataModule, fullName string) MetadataTypeSymbol {
        Assert.True(module.TryGetDefinition(fullName, out var handle), fullName)
        return module.GetTypeSymbol(handle)
    }

    private func RuntimeUnsafeSizeOf(type Type) int32 {
        let method = typeof(Issue5144StructLayoutAndDefaultImagesTests).GetMethod(
            "UnsafeSizeOfHelper",
            BindingFlags.Static | BindingFlags.NonPublic
        )!!
        return int32(method.MakeGenericMethod(type).Invoke(nil, nil)!!)
    }

    shared {
        private func UnsafeSizeOfHelper[T]() int32 -> Unsafe.SizeOf[T]()
    }

    // Builds a synthetic PE containing malformed layout cases that C# compilers reject:
    // - CycleA / CycleB (mutually recursive value types)
    // - ExplicitNoOffset (ExplicitLayout value type whose field has no FieldLayout row)
    // - InlineZero ([InlineArray(0)] struct)
    // - Inf<T> (infinite generic struct recursion: field of type Inf<Inf<T>>)
    private func BuildMalformedLayoutPe(assemblyName string) []uint8 {
        let md = MetadataBuilder()
        md.AddModule(
            0,
            md.GetOrAddString(assemblyName + ".dll"),
            md.GetOrAddGuid(Guid.NewGuid()),
            GuidHandle(),
            GuidHandle()
        )
        md.AddAssembly(
            md.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef EntityHandle = md.AddAssemblyReference(
            md.GetOrAddString("System.Private.CoreLib"),
            Version(10, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            BlobHandle()
        )
        let valueTypeRef EntityHandle = md.AddTypeReference(
            coreRef,
            md.GetOrAddString("System"),
            md.GetOrAddString("ValueType")
        )
        let inlineAttrRef EntityHandle = md.AddTypeReference(
            coreRef,
            md.GetOrAddString("System.Runtime.CompilerServices"),
            md.GetOrAddString("InlineArrayAttribute")
        )
        let ctorSig = BlobBuilder()
        let ctorEnc = BlobEncoder(ctorSig)
        ctorEnc
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Int32())
        let inlineAttrCtor EntityHandle = md.AddMemberReference(
            inlineAttrRef,
            md.GetOrAddString(".ctor"),
            md.GetOrAddBlob(ctorSig)
        )

        // Row 1: <Module>
        md.AddTypeDefinition(
            cast[TypeAttributes](0),
            StringHandle(),
            md.GetOrAddString("<Module>"),
            EntityHandle(),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )

        // TypeDef row 2 = CycleA, row 3 = CycleB, row 4 = ExplicitNoOffset, row 5 = InlineZero, row 6 = Inf`1.
        let cycleAHandle = MetadataTokens.TypeDefinitionHandle(2)
        let cycleBHandle = MetadataTokens.TypeDefinitionHandle(3)
        let infHandle = MetadataTokens.TypeDefinitionHandle(6)

        // Field 1 (CycleA.B : valuetype CycleB)
        let f1Sig = BlobBuilder()
        BlobEncoder(f1Sig).FieldSignature().Type(cycleBHandle, isValueType: true)
        let f1 = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("B"), md.GetOrAddBlob(f1Sig))

        // Field 2 (CycleB.A : valuetype CycleA)
        let f2Sig = BlobBuilder()
        BlobEncoder(f2Sig).FieldSignature().Type(cycleAHandle, isValueType: true)
        let f2 = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("A"), md.GetOrAddBlob(f2Sig))

        // Field 3 (ExplicitNoOffset.X : int32, intentionally no FieldLayout row!)
        let f3Sig = BlobBuilder()
        BlobEncoder(f3Sig).FieldSignature().Int32()
        let f3 = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("X"), md.GetOrAddBlob(f3Sig))

        // Field 4 (InlineZero._e : int32)
        let f4Sig = BlobBuilder()
        BlobEncoder(f4Sig).FieldSignature().Int32()
        let f4 = md.AddFieldDefinition(FieldAttributes.Private, md.GetOrAddString("_e"), md.GetOrAddBlob(f4Sig))

        // Field 5 (Inf`1.Next : valuetype Inf`1<valuetype Inf`1<!0>>)
        let f5Sig = BlobBuilder()
        let f5Enc = BlobEncoder(f5Sig).FieldSignature()
        let outerInst = f5Enc.GenericInstantiation(infHandle, 1, isValueType: true)
        let innerInst = outerInst.AddArgument().GenericInstantiation(infHandle, 1, isValueType: true)
        innerInst.AddArgument().GenericTypeParameter(0)
        let f5 = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("Next"), md.GetOrAddBlob(f5Sig))

        let seqStructAttrs = TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout
        let expStructAttrs = TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.ExplicitLayout

        // Row 2: CycleA
        md.AddTypeDefinition(
            seqStructAttrs,
            StringHandle(),
            md.GetOrAddString("CycleA"),
            valueTypeRef,
            f1,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Row 3: CycleB
        md.AddTypeDefinition(
            seqStructAttrs,
            StringHandle(),
            md.GetOrAddString("CycleB"),
            valueTypeRef,
            f2,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Row 4: ExplicitNoOffset
        md.AddTypeDefinition(
            expStructAttrs,
            StringHandle(),
            md.GetOrAddString("ExplicitNoOffset"),
            valueTypeRef,
            f3,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        // Row 5: InlineZero with [InlineArray(0)]
        let inlineZeroHandle EntityHandle = md.AddTypeDefinition(
            seqStructAttrs,
            StringHandle(),
            md.GetOrAddString("InlineZero"),
            valueTypeRef,
            f4,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        let zeroBlob = BlobBuilder()
        zeroBlob.WriteUInt16(1)
        zeroBlob.WriteInt32(0)
        zeroBlob.WriteUInt16(0)
        md.AddCustomAttribute(inlineZeroHandle, inlineAttrCtor, md.GetOrAddBlob(zeroBlob))

        // Row 6: Inf`1
        let actualInfHandle EntityHandle = md.AddTypeDefinition(
            seqStructAttrs,
            StringHandle(),
            md.GetOrAddString("Inf`1"),
            valueTypeRef,
            f5,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        md.AddGenericParameter(actualInfHandle, GenericParameterAttributes.None, md.GetOrAddString("T"), 0)

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(md), BlobBuilder())
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    // Builds a synthetic PE with four [InlineArray] structs exercising exact 8-byte blob validation:
    // - InlineTruncated6: 6-byte blob missing uint16 NumNamed
    // - InlineTrailingBytes: 9-byte blob with trailing garbage byte
    // - InlineNonZeroNamed: 8-byte blob with NumNamed == 1 and no named args
    // - InlineValid8: exact valid 8-byte blob (prolog=1, length=3, NumNamed=0)
    private func BuildMalformedInlineArrayBlobsPe(assemblyName string) []uint8 {
        let md = MetadataBuilder()
        md.AddModule(
            0,
            md.GetOrAddString(assemblyName + ".dll"),
            md.GetOrAddGuid(Guid.NewGuid()),
            GuidHandle(),
            GuidHandle()
        )
        md.AddAssembly(
            md.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef EntityHandle = md.AddAssemblyReference(
            md.GetOrAddString("System.Private.CoreLib"),
            Version(10, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            BlobHandle()
        )
        let valueTypeRef EntityHandle = md.AddTypeReference(
            coreRef,
            md.GetOrAddString("System"),
            md.GetOrAddString("ValueType")
        )
        let inlineAttrRef EntityHandle = md.AddTypeReference(
            coreRef,
            md.GetOrAddString("System.Runtime.CompilerServices"),
            md.GetOrAddString("InlineArrayAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().Int32())
        let inlineAttrCtor EntityHandle = md.AddMemberReference(
            inlineAttrRef,
            md.GetOrAddString(".ctor"),
            md.GetOrAddBlob(ctorSig)
        )
        md.AddTypeDefinition(
            cast[TypeAttributes](0),
            StringHandle(),
            md.GetOrAddString("<Module>"),
            EntityHandle(),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )

        let fieldSig = BlobBuilder()
        BlobEncoder(fieldSig).FieldSignature().Int32()
        let fieldSigBlob = md.GetOrAddBlob(fieldSig)
        let seqStructAttrs = TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout

        let specs = [](string, []uint8){
            ("InlineTruncated6", []uint8{0x01, 0x00, 0x03, 0x00, 0x00, 0x00}),
            ("InlineTrailingBytes", []uint8{0x01, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF}),
            ("InlineNonZeroNamed", []uint8{0x01, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00}),
            ("InlineValid8", []uint8{0x01, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00})
        }
        for (name, rawBlob) in specs {
            let fHandle = md.AddFieldDefinition(FieldAttributes.Private, md.GetOrAddString("_e"), fieldSigBlob)
            let tHandle EntityHandle = md.AddTypeDefinition(
                seqStructAttrs,
                StringHandle(),
                md.GetOrAddString(name),
                valueTypeRef,
                fHandle,
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let blob = BlobBuilder()
            blob.WriteBytes(rawBlob)
            md.AddCustomAttribute(tHandle, inlineAttrCtor, md.GetOrAddBlob(blob))
        }

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(md), BlobBuilder())
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    // Builds a synthetic PE containing:
    // - Pair`2 (struct Pair<T1, T2> { T1 A; T2 B; })
    // - Grow`1 (struct Grow<T> { Grow<Pair<T, T>> Next; })
    private func BuildBranchingGenericRecursionPe(assemblyName string) []uint8 {
        let md = MetadataBuilder()
        md.AddModule(
            0,
            md.GetOrAddString(assemblyName + ".dll"),
            md.GetOrAddGuid(Guid.NewGuid()),
            GuidHandle(),
            GuidHandle()
        )
        md.AddAssembly(
            md.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef EntityHandle = md.AddAssemblyReference(
            md.GetOrAddString("System.Private.CoreLib"),
            Version(10, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            BlobHandle()
        )
        let valueTypeRef EntityHandle = md.AddTypeReference(
            coreRef,
            md.GetOrAddString("System"),
            md.GetOrAddString("ValueType")
        )
        md.AddTypeDefinition(
            cast[TypeAttributes](0),
            StringHandle(),
            md.GetOrAddString("<Module>"),
            EntityHandle(),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )

        let pairHandle = MetadataTokens.TypeDefinitionHandle(2)
        let growHandle = MetadataTokens.TypeDefinitionHandle(3)

        let fA = BlobBuilder()
        BlobEncoder(fA).FieldSignature().GenericTypeParameter(0)
        let fAHandle = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("A"), md.GetOrAddBlob(fA))

        let fB = BlobBuilder()
        BlobEncoder(fB).FieldSignature().GenericTypeParameter(1)
        let _ = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("B"), md.GetOrAddBlob(fB))

        // Grow<Pair<!0, !0>>
        let fNext = BlobBuilder()
        let growInst = BlobEncoder(fNext).FieldSignature().GenericInstantiation(growHandle, 1, isValueType: true)
        let pairInst = growInst.AddArgument().GenericInstantiation(pairHandle, 2, isValueType: true)
        pairInst.AddArgument().GenericTypeParameter(0)
        pairInst.AddArgument().GenericTypeParameter(0)
        let fNextHandle = md.AddFieldDefinition(
            FieldAttributes.Public,
            md.GetOrAddString("Next"),
            md.GetOrAddBlob(fNext)
        )

        let seqStructAttrs = TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.SequentialLayout
        let actualPair EntityHandle = md.AddTypeDefinition(
            seqStructAttrs,
            StringHandle(),
            md.GetOrAddString("Pair`2"),
            valueTypeRef,
            fAHandle,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        md.AddGenericParameter(actualPair, GenericParameterAttributes.None, md.GetOrAddString("T1"), 0)
        md.AddGenericParameter(actualPair, GenericParameterAttributes.None, md.GetOrAddString("T2"), 1)

        let actualGrow EntityHandle = md.AddTypeDefinition(
            seqStructAttrs,
            StringHandle(),
            md.GetOrAddString("Grow`1"),
            valueTypeRef,
            fNextHandle,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        md.AddGenericParameter(actualGrow, GenericParameterAttributes.None, md.GetOrAddString("T"), 0)

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(md), BlobBuilder())
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }

    // Builds a synthetic PE containing two explicit-layout ref structs with interior `byref` (`ref int`) fields:
    // - ExplicitObjectAndRefInt: `object Obj` at offset 0 and `ref int RefVal` at offset 0
    // - ExplicitRefIntOnly: `ref int RefVal` at offset 0
    private func BuildExplicitByRefStructPe(assemblyName string) []uint8 {
        let md = MetadataBuilder()
        md.AddModule(
            0,
            md.GetOrAddString(assemblyName + ".dll"),
            md.GetOrAddGuid(Guid.NewGuid()),
            GuidHandle(),
            GuidHandle()
        )
        md.AddAssembly(
            md.GetOrAddString(assemblyName),
            Version(1, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            AssemblyHashAlgorithm.None
        )
        let coreRef EntityHandle = md.AddAssemblyReference(
            md.GetOrAddString("System.Private.CoreLib"),
            Version(10, 0, 0, 0),
            StringHandle(),
            BlobHandle(),
            cast[AssemblyFlags](0),
            BlobHandle()
        )
        let valueTypeRef EntityHandle = md.AddTypeReference(
            coreRef,
            md.GetOrAddString("System"),
            md.GetOrAddString("ValueType")
        )
        let byRefLikeAttrRef EntityHandle = md.AddTypeReference(
            coreRef,
            md.GetOrAddString("System.Runtime.CompilerServices"),
            md.GetOrAddString("IsByRefLikeAttribute")
        )
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            0,
            (r ReturnTypeEncoder) -> r.Void(),
            (_ ParametersEncoder) -> { }
        )
        let byRefLikeCtor EntityHandle = md.AddMemberReference(
            byRefLikeAttrRef,
            md.GetOrAddString(".ctor"),
            md.GetOrAddBlob(ctorSig)
        )
        let emptyAttrBlob = BlobBuilder()
        emptyAttrBlob.WriteUInt16(1)
        emptyAttrBlob.WriteUInt16(0)
        let emptyAttrBlobHandle = md.GetOrAddBlob(emptyAttrBlob)

        md.AddTypeDefinition(
            cast[TypeAttributes](0),
            StringHandle(),
            md.GetOrAddString("<Module>"),
            EntityHandle(),
            MetadataTokens.FieldDefinitionHandle(1),
            MetadataTokens.MethodDefinitionHandle(1)
        )

        // ECMA-335 field signatures: object = [0x06, 0x1C], ref int = [0x06, 0x10, 0x08].
        let objSig = BlobBuilder()
        objSig.WriteBytes([]uint8{0x06, 0x1C})
        let objSigHandle = md.GetOrAddBlob(objSig)

        let byRefIntSig = BlobBuilder()
        byRefIntSig.WriteBytes([]uint8{0x06, 0x10, 0x08})
        let byRefIntSigHandle = md.GetOrAddBlob(byRefIntSig)

        let fObj = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("Obj"), objSigHandle)
        md.AddFieldLayout(fObj, 0)
        let fRef = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("RefVal"), byRefIntSigHandle)
        md.AddFieldLayout(fRef, 0)

        let fRefOnly = md.AddFieldDefinition(FieldAttributes.Public, md.GetOrAddString("RefVal"), byRefIntSigHandle)
        md.AddFieldLayout(fRefOnly, 0)

        let expStructAttrs = TypeAttributes.Public | TypeAttributes.Sealed | TypeAttributes.ExplicitLayout
        let objAndRefType EntityHandle = md.AddTypeDefinition(
            expStructAttrs,
            StringHandle(),
            md.GetOrAddString("ExplicitObjectAndRefInt"),
            valueTypeRef,
            fObj,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        md.AddCustomAttribute(objAndRefType, byRefLikeCtor, emptyAttrBlobHandle)

        let refOnlyType EntityHandle = md.AddTypeDefinition(
            expStructAttrs,
            StringHandle(),
            md.GetOrAddString("ExplicitRefIntOnly"),
            valueTypeRef,
            fRefOnly,
            MetadataTokens.MethodDefinitionHandle(1)
        )
        md.AddCustomAttribute(refOnlyType, byRefLikeCtor, emptyAttrBlobHandle)

        let peBuilder = ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(md), BlobBuilder())
        let peBlob = BlobBuilder()
        peBuilder.Serialize(peBlob)
        return peBlob.ToArray()
    }
}
