// <copyright file="ByRefTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Runtime.CompilerServices
import System.Threading

/// Represents a managed by-ref pointer type `*T` (CLR `ELEMENT_TYPE_BYREF`).
/// Instances are interned per pointee type for identity equality.
class ByRefTypeSymbol : TypeSymbol {
    private init(pointeeType TypeSymbol, ownerImageSet ReferenceImageSet? = nil, isBuiltInOnly bool = false) : base(
        "*${pointeeType.Name}",
        pointeeType.ClrType?.MakeByRefType(),
        ownerImageSet,
        isBuiltInOnly,
        ownerImageSet != nil
    ) {
        PointeeType = pointeeType
    }

    /// Gets the pointee (element) type that this by-ref pointer refers to.
    prop PointeeType TypeSymbol {
        get;
    }

    shared {
        private let Cache WeakTypeInternTable[ByRefTypeSymbol] = WeakTypeInternTable[ByRefTypeSymbol]()

        /// Gets or creates the interned (cref:ByRefTypeSymbol) for the given pointee type.
        /// @param pointeeType The type being pointed to.
        /// @returns The cached (cref:ByRefTypeSymbol).
        func Get(pointeeType TypeSymbol?) ByRefTypeSymbol {
            if pointeeType == nil {
                throw ArgumentNullException("pointeeType")
            }
            if pointeeType.IsPermanentForOwnerSet {
                return pointeeType.OwnerImageSet!!.GetByRef(pointeeType)
            }
            return Cache.GetOrAdd(
                pointeeType,
                () -> ByRefTypeSymbol(
                    pointeeType,
                    ownerImageSet: nil,
                    isBuiltInOnly: pointeeType.IsBuiltInOnlyOwnership
                )
            )
        }

        internal func CreateForSet(pointeeType TypeSymbol, ownerImageSet ReferenceImageSet) ByRefTypeSymbol ->
        ByRefTypeSymbol(pointeeType, ownerImageSet, isBuiltInOnly: false)

        /// Removes all entries from the fallback process-wide cache.
        internal func ClearCache() -> Cache.Clear()
    }
}
