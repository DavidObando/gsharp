// <copyright file="StructLayoutMetadata.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Runtime.InteropServices

/// The resolved (cref:StructLayoutAttribute)-derived layout for a
/// user struct or class declaration (ADR-0093 / issue #759). The binder
/// attaches one instance to a (cref:StructSymbol) when the type
/// carries a well-formed `@StructLayout(LayoutKind.…)` annotation;
/// the emitter consumes it to pick the right
/// (cref:System.Reflection.TypeAttributes) layout flag and to
/// write a `ClassLayout` row when (cref:Pack) or
/// (cref:Size) is specified.
/// @remarks An explicit (cref:LayoutKind.Auto) is preserved for managed code
/// (ADR-0244). Auto-layout types are rejected in native signatures, because
/// the CLR is permitted to reorder their fields.
///
/// When this metadata is `null`, the emitter falls back to the
/// historical defaults: (cref:LayoutKind.Sequential) for
/// `struct` and (cref:LayoutKind.Auto) for `class`.
data class StructLayoutMetadata : IEquatable[StructLayoutMetadata] {
    /// Initializes a new instance of the (cref:StructLayoutMetadata) class.
    /// @param layout The validated layout kind (Sequential, Explicit or Auto).
    /// @param pack The optional `Pack` field; null when unspecified.
    /// @param size The optional `Size` field; null when unspecified.
    init(layout LayoutKind, pack int32?, size int32?) {
        Layout = layout
        Pack = pack
        Size = size
    }

    /// Gets the resolved (cref:LayoutKind) for the declaring type.
    prop Layout LayoutKind {
        get;
    }

    /// Gets the optional `Pack` override (null when unspecified).
    prop Pack int32? {
        get;
    }

    /// Gets the optional `Size` override (null when unspecified).
    prop Size int32? {
        get;
    }
}
