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
            } catch (IOException) { }
        }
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
                    all.GroupBy((d ModelDisagreement) -> d.Question).Select(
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
            } catch (IOException) { }
        }
    }

    private func HandleResolver(paths[]string) ReferenceResolver {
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
    private func BuildMalformedLayoutPe(assemblyName string)[]uint8 {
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
        ctorEnc.MethodSignature(isInstanceMethod: true).Parameters(
            1,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> p.AddParameter().Type().Int32()
        )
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
}
