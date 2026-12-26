// <copyright file="Issue6786TargetPointerSizeTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #6786: explicit-layout measurements read a target pointer size, never the pointer size of the
/// compiler process, so the same source gives the same diagnostics on a 32-bit and a 64-bit host.
open class Issue6786TargetPointerSizeTests {
    @Theory
    @InlineData(int32(4))
    @InlineData(int32(8))
    func NativeSizedTypes_MeasureWithTheRequestedTargetPointerSize(pointerSize int32) {
        let types = [](TypeSymbol){
            TypeSymbol.NInt,
            TypeSymbol.NUInt,
            PointerTypeSymbol.Get(TypeSymbol.Int32),
            PointerTypeSymbol.Get(TypeSymbol.Void)
        }
        Assert.NotEmpty(types)
        for type in types {
            Assert.True(StructLayoutBinder.TryGetStorageSize(type, out var size, pointerSize))
            Assert.Equal(pointerSize, size)
        }
        Assert.True(LayoutHostTypes.TryGetBuiltInStorageSize(TypeSymbol.NInt, out var builtIn, pointerSize))
        Assert.Equal(pointerSize, builtIn)
        Assert.True(LayoutHostTypes.TryGetBuiltInStorageSize(TypeSymbol.NUInt, out var builtInUnsigned, pointerSize))
        Assert.Equal(pointerSize, builtInUnsigned)
    }

    @Theory
    @InlineData(int32(4))
    @InlineData(int32(8))
    func PointerSizedTypes_AreMeasuredInsideTheTypesThatContainThem(pointerSize int32) {
        let pointerToPointer = PointerTypeSymbol.Get(PointerTypeSymbol.Get(TypeSymbol.Int32))
        Assert.True(StructLayoutBinder.TryGetStorageSize(pointerToPointer, out var size, pointerSize))
        Assert.Equal(pointerSize, size)
        Assert.True(
            StructLayoutBinder.TryGetStorageSize(
                PlatformTypeSymbol.Get(TypeSymbol.NInt),
                out var platformSize,
                pointerSize
            )
        )
        Assert.Equal(pointerSize, platformSize)
    }

    @Fact
    func FixedWidthTypes_IgnoreTheTargetPointerSize() {
        let pairs = [](TypeSymbol, int32){
            (TypeSymbol.Int32, 4),
            (TypeSymbol.Int64, 8),
            (TypeSymbol.Char, 2),
            (TypeSymbol.Decimal, 16)
        }
        Assert.NotEmpty(pairs)
        for (type, expected) in pairs {
            Assert.True(StructLayoutBinder.TryGetStorageSize(type, out var small, LayoutPointerSize.Bits32))
            Assert.True(StructLayoutBinder.TryGetStorageSize(type, out var large, LayoutPointerSize.Bits64))
            Assert.Equal(expected, small)
            Assert.Equal(expected, large)
        }
    }

    @Theory
    @InlineData(int32(4), int32(4))
    @InlineData(int32(8), int32(8))
    func AStructThatContainsANativeSizedField_MeasuresWithTheRequestedTargetPointerSize(
        pointerSize int32,
        expected int32
    ) {
        // PR #6820 review: the nested-struct branch measured with the host's pointers, so a 64-bit host
        // reported 8 bytes even when asked for a 32-bit target.
        const source = `
package P

struct Inner6786 {
    var P nint
}
`
        let scope_ = BindSource(source)
        let inner = scope_.Structs.Single((t StructSymbol) -> t.Name == "Inner6786")
        Assert.True(StructLayoutBinder.TryGetStorageSize(inner, out var size, pointerSize))
        Assert.Equal(expected, size)
    }

    @Theory
    @InlineData(int32(4), int32(8))
    @InlineData(int32(8), int32(16))
    func ANullableNativeSizedType_MeasuresWithTheRequestedTargetPointerSize(pointerSize int32, expected int32) {
        // PR #6820 review: the nullable branch resolved a host type and measured it with reflection.
        Assert.True(
            StructLayoutBinder.TryGetStorageSize(NullableTypeSymbol.Get(TypeSymbol.NInt), out var size, pointerSize)
        )
        Assert.Equal(expected, size)
    }

    @Fact
    func AnExplicitLayoutOverlapThatOnlyA64BitTargetHas_IsReported() {
        // Issue #6786: `Inner6786` is four bytes on a 32-bit target and eight on a 64-bit one, so the
        // reference at offset 8 only overlaps it on the 64-bit target. gsc emits AnyCPU images, so the
        // layout must hold for every target.
        const source = `
package P
import System.Runtime.InteropServices

struct Inner6786 {
    var P nint
}

@StructLayout(LayoutKind.Explicit, Size: 24)
struct Overlap6786 {
    @FieldOffset(4) var Value Inner6786
    @FieldOffset(8) var Reference object
}
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0518")
    }

    @Fact
    func AnExplicitLayoutOverlapWithANullableNativeSizedField_IsReported() {
        // PR #6820 review: `nint?` was measured through host reflection, which fails for an unresolved
        // host type and silently skipped the overlap.
        const source = `
package P
import System.Runtime.InteropServices

@StructLayout(LayoutKind.Explicit, Size: 24)
struct NullableOverlap6786 {
    @FieldOffset(0) var Value nint?
    @FieldOffset(8) var Reference object
}
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0518")
    }

    @Fact
    func AnExplicitLayoutOverlapWithAStructThatHoldsAReference_IsReported() {
        // PR #6820 review: a struct holding a managed reference has no unmanaged layout, so the
        // measurement failed and GS0518 was dropped; the program then failed with a TypeLoadException.
        const source = `
package P
import System.Runtime.InteropServices

struct InnerM6820 {
    var A int64
    var B object
}

@StructLayout(LayoutKind.Explicit, Size: 32)
struct OuterM6820 {
    @FieldOffset(0) var I InnerM6820
    @FieldOffset(0) var R object
}
`
        let scope_ = BindSource(source)
        Assert.Contains(scope_.Diagnostics, (d Diagnostic) -> d.Id == "GS0518")
    }

    @Fact
    func TheDefaultPointerSize_MeasuresWithTheHostsPointers_ForComparisonsAgainstReflection() {
        Assert.True(StructLayoutBinder.TryGetStorageSize(TypeSymbol.NInt, out var size))
        Assert.Equal(LayoutPointerSize.Host, size)
        Assert.Equal(nint.Size, LayoutPointerSize.Host)
    }

    private func BindSource(source string) BoundGlobalScope {
        let tree = SyntaxTree.Parse(SourceText.From(source))
        return Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
    }
}
