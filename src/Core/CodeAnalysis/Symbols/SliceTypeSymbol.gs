// <copyright file="SliceTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Runtime.CompilerServices
import System.Threading

/// Represents a variable-length slice type `[]T`.
/// @remarks Phase 3.A.2 / ADR-0016 — backing representation is the CLR
/// single-dimensional zero-based array `T[]`. `len(s)` and
/// `cap(s)` both return `s.Length`; `append(s, v)`
/// allocates a new array of length `+1`, copies, and writes the
/// new element. Full Go slice header semantics (independent
/// length/capacity, aliased backing array) are intentionally deferred.
/// Instances are cached per element type so identical slice types
/// compare by reference.
class SliceTypeSymbol : TypeSymbol {
    private init(elementType TypeSymbol, ownerImageSet ReferenceImageSet? = nil, isBuiltInOnly bool = false) : base(
        "[]${elementType.Name}",
        NullableLifting.GetEffectiveClrType(elementType)?.MakeArrayType(),
        ownerImageSet,
        isBuiltInOnly,
        ownerImageSet != nil
    ) {
        ElementType = elementType
    }

    /// Gets the element type.
    prop ElementType TypeSymbol {
        get;
    }

    shared {
        private var cache ConditionalWeakTable[TypeSymbol, SliceTypeSymbol] = ConditionalWeakTable[
            TypeSymbol,
            SliceTypeSymbol
        ]()
        private let CreateCallback ConditionalWeakTable[TypeSymbol, SliceTypeSymbol].CreateValueCallback =
        (e TypeSymbol) -> SliceTypeSymbol(e, ownerImageSet: nil, isBuiltInOnly: e.IsBuiltInOnlyOwnership)

        /// Gets or creates the slice type symbol for the given element type.
        /// @param elementType The element type.
        /// @returns The cached (cref:SliceTypeSymbol).
        func Get(elementType TypeSymbol?) SliceTypeSymbol {
            if elementType == nil {
                throw ArgumentNullException("elementType")
            }
            if elementType.IsPermanentForOwnerSet {
                return elementType.OwnerImageSet!!.GetSlice(elementType)
            }
            return Volatile.Read(&cache).GetValue(elementType, CreateCallback)
        }

        internal func CreateForSet(elementType TypeSymbol, ownerImageSet ReferenceImageSet) SliceTypeSymbol ->
        SliceTypeSymbol(elementType, ownerImageSet, isBuiltInOnly: false)

        /// Removes all entries from the fallback process-wide cache.
        internal func ClearCache() -> Volatile.Write(&cache, ConditionalWeakTable[TypeSymbol, SliceTypeSymbol]())
    }
}
