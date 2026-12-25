// <copyright file="LayoutPointerSize.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System.Collections.Immutable

/// The pointer sizes a layout calculation can target (issue #6786).
/// @remarks gsc emits AnyCPU images (the PE header keeps `Machine.Unknown`), so the pointer size of the
/// target process is not known while compiling: the same assembly runs with 4-byte pointers in a 32-bit
/// process and 8-byte pointers in a 64-bit one. Compile-time layout diagnostics therefore read
/// (cref:Targets) and report a layout that is invalid for **any** target, instead of judging it by the
/// pointer size of the compiler process: a layout that only a 32-bit target rejects would otherwise reach
/// a `TypeLoadException` there. (cref:Host) is for comparisons against host reflection only.
internal shared class LayoutPointerSize {
    /// The pointer size of a 32-bit target, in bytes.
    internal const Bits32 int32 = 4

    /// The pointer size of a 64-bit target, in bytes.
    internal const Bits64 int32 = 8

    /// Every pointer size an AnyCPU image can run with, ascending, so that results are deterministic.
    internal let Targets ImmutableArray[int32] = ImmutableArray.Create(Bits32, Bits64)

    /// The pointer size of the compiler process. Only a comparison against host reflection (which measures
    /// with the host's pointers) may use it; a compile-time diagnostic must not.
    internal prop Host int32 -> nint.Size
}
