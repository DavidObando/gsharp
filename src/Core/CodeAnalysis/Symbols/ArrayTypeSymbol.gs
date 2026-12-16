// <copyright file="ArrayTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Concurrent
import System.Runtime.CompilerServices
import System.Threading

/// Represents a fixed-length array type `[N]T`.
/// @remarks Phase 3.A.1 only supports fixed-length arrays; variable-length slice
/// types (`[]T`) land in Phase 3.A.2 and will be a sibling symbol.
/// Instances are cached by (element, length) so that array types declared
/// with the same shape compare equal by reference.
class ArrayTypeSymbol : TypeSymbol {
    private init(
        elementType TypeSymbol,
        length int32,
        ownerImageSet ReferenceImageSet? = nil,
        isBuiltInOnly bool = false
    ) : base(
        "[$length]${elementType.Name}",
        NullableLifting.GetEffectiveClrType(elementType)?.MakeArrayType(),
        ownerImageSet,
        isBuiltInOnly,
        ownerImageSet != nil
    ) {
        ElementType = elementType
        Length = length
    }

    /// Gets the element type.
    prop ElementType TypeSymbol {
        get;
    }

    /// Gets the fixed length of the array.
    prop Length int32 {
        get;
    }

    shared {
        private var cache ConditionalWeakTable[
            TypeSymbol,
            ConcurrentDictionary[int32, ArrayTypeSymbol]
        ] = ConditionalWeakTable[TypeSymbol, ConcurrentDictionary[int32, ArrayTypeSymbol]]()
        private let CreateBucketCallback ConditionalWeakTable[
            TypeSymbol,
            ConcurrentDictionary[int32, ArrayTypeSymbol]
        ].CreateValueCallback = (_ TypeSymbol) -> ConcurrentDictionary[int32, ArrayTypeSymbol]()

        /// Gets or creates the array type symbol for the given element type and length.
        /// @param elementType The element type.
        /// @param length The fixed array length.
        /// @returns The cached (cref:ArrayTypeSymbol).
        func Get(elementType TypeSymbol?, length int32) ArrayTypeSymbol {
            if elementType == nil {
                throw ArgumentNullException("elementType")
            }
            if elementType.IsPermanentForOwnerSet {
                return elementType.OwnerImageSet!!.GetFixedArray(elementType, length)
            }
            let bucket = Volatile.Read(&cache).GetValue(elementType, CreateBucketCallback)
            return bucket.GetOrAdd(
                length,
                (len int32, elem TypeSymbol) -> ArrayTypeSymbol(
                    elem,
                    len,
                    ownerImageSet: nil,
                    isBuiltInOnly: elem.IsBuiltInOnlyOwnership
                ),
                elementType
            )
        }

        internal func CreateForSet(
            elementType TypeSymbol,
            length int32,
            ownerImageSet ReferenceImageSet
        ) ArrayTypeSymbol -> ArrayTypeSymbol(elementType, length, ownerImageSet, isBuiltInOnly: false)

        /// Removes all entries from the fallback process-wide cache.
        internal func ClearCache() -> Volatile.Write(
            &cache,
            ConditionalWeakTable[TypeSymbol, ConcurrentDictionary[int32, ArrayTypeSymbol]]()
        )
    }
}
