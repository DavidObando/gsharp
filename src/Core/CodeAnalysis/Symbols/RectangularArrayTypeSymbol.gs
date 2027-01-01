// <copyright file="RectangularArrayTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Concurrent
import System.Runtime.CompilerServices
import System.Threading

/// Represents a CLR rectangular array type such as `[,]T` or `[,,]T`.
class RectangularArrayTypeSymbol : TypeSymbol {
    private init(
        elementType TypeSymbol,
        rank int32,
        ownerImageSet ReferenceImageSet? = nil,
        isBuiltInOnly bool = false
    ) : base(
        "[${String(',', rank - 1)}]${elementType.Name}",
        NullableLifting.GetEffectiveClrType(elementType)?.MakeArrayType(rank),
        ownerImageSet,
        isBuiltInOnly,
        false
    ) {
        ElementType = elementType
        Rank = rank
    }

    /// Gets array element type.
    prop ElementType TypeSymbol {
        get;
    }

    /// Gets array rank.
    prop Rank int32 {
        get;
    }

    shared {
        private let Cache WeakTypeInternTable[RectangularArrayTypeSymbol] = WeakTypeInternTable[
            RectangularArrayTypeSymbol
        ]()

        /// Gets cached rectangular array symbol.
        /// @param elementType Element type.
        /// @param rank Array rank.
        /// @returns Cached symbol.
        func Get(elementType TypeSymbol, rank int32) RectangularArrayTypeSymbol {
            ArgumentNullException.ThrowIfNull(elementType, paramName: "elementType")
            if rank < 2 || rank > 32 {
                throw ArgumentOutOfRangeException("rank", "Rectangular arrays require rank 2 through 32.")
            }
            if elementType.OwnerImageSet is {} ownerSet {
                return ownerSet.GetRectangularArray(elementType, rank)
            }
            return Cache.GetOrAddInt(
                elementType,
                rank,
                () -> RectangularArrayTypeSymbol(
                    elementType,
                    rank,
                    ownerImageSet: nil,
                    isBuiltInOnly: elementType.IsBuiltInOnlyOwnership
                )
            )
        }

        internal func CreateForSet(
            elementType TypeSymbol,
            rank int32,
            ownerImageSet ReferenceImageSet
        ) RectangularArrayTypeSymbol -> RectangularArrayTypeSymbol(
            elementType,
            rank,
            ownerImageSet,
            isBuiltInOnly: false
        )

        internal func ClearCache() -> Cache.Clear()
    }
}
