// <copyright file="Issue6786TargetPointerSizeTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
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

    @Fact
    func TheDefaultPointerSize_MeasuresWithTheHostsPointers_ForComparisonsAgainstReflection() {
        Assert.True(StructLayoutBinder.TryGetStorageSize(TypeSymbol.NInt, out var size))
        Assert.Equal(LayoutPointerSize.Host, size)
        Assert.Equal(nint.Size, LayoutPointerSize.Host)
    }
}
