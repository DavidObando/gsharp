// <copyright file="PointerTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Runtime.CompilerServices
import System.Threading

/// Represents an <em>unmanaged</em> raw pointer type `*T` (CLR
/// `ELEMENT_TYPE_PTR`, the faithful mapping of C# `T*`). Distinct from
/// (cref:ByRefTypeSymbol), which models a <em>managed</em> by-ref pointer
/// (`ELEMENT_TYPE_BYREF`, `T&`). Unmanaged pointers are only legal
/// inside an `unsafe` context (ADR-0122 / issue #1014); unlike managed
/// by-refs they may be stored in fields, declared as locals, and passed as plain
/// (non-ref-kind) P/Invoke parameters.
/// @remarks Instances are interned per pointee type for identity equality, mirroring
/// (cref:ByRefTypeSymbol).
class PointerTypeSymbol : TypeSymbol {
    private init(pointeeType TypeSymbol, ownerImageSet ReferenceImageSet? = nil, isBuiltInOnly bool = false) : base(
        "*${pointeeType.Name}",
        pointeeType.ClrType?.MakePointerType(),
        ownerImageSet,
        isBuiltInOnly,
        ownerImageSet != nil
    ) {
        PointeeType = pointeeType
    }

    /// Gets the pointee (element) type that this unmanaged pointer refers to.
    prop PointeeType TypeSymbol {
        get;
    }

    shared {
        private var cache ConditionalWeakTable[TypeSymbol, PointerTypeSymbol] = ConditionalWeakTable[
            TypeSymbol,
            PointerTypeSymbol
        ]()
        private let CreateCallback ConditionalWeakTable[TypeSymbol, PointerTypeSymbol].CreateValueCallback =
        (pt TypeSymbol) -> PointerTypeSymbol(pt, ownerImageSet: nil, isBuiltInOnly: pt.IsBuiltInOnlyOwnership)

        /// Gets or creates the interned (cref:PointerTypeSymbol) for the given pointee type.
        /// @param pointeeType The type being pointed to.
        /// @returns The cached (cref:PointerTypeSymbol).
        func Get(pointeeType TypeSymbol?) PointerTypeSymbol {
            if pointeeType == nil {
                throw ArgumentNullException("pointeeType")
            }
            if pointeeType.IsPermanentForOwnerSet {
                return pointeeType.OwnerImageSet!!.GetPointer(pointeeType)
            }
            return Volatile.Read(&cache).GetValue(pointeeType, CreateCallback)
        }

        internal func CreateForSet(pointeeType TypeSymbol, ownerImageSet ReferenceImageSet) PointerTypeSymbol ->
        PointerTypeSymbol(pointeeType, ownerImageSet, isBuiltInOnly: false)

        /// Removes all entries from the fallback process-wide cache.
        internal func ClearCache() -> Volatile.Write(&cache, ConditionalWeakTable[TypeSymbol, PointerTypeSymbol]())
    }
}
