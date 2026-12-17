// <copyright file="AsyncSequenceTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading

/// Represents an async sequence type — the contextual alias for
/// `System.Collections.Generic.IAsyncEnumerable<T>` produced when
/// `sequence[T]` appears in the return-type position of an
/// `async func` (ADR-0041). Outside the return-type position of an
/// `async func`, `sequence[T]` still resolves to the synchronous
/// (cref:SequenceTypeSymbol) (ADR-0040).
class AsyncSequenceTypeSymbol : TypeSymbol {
    private init(
        elementType TypeSymbol,
        ownerImageSet ReferenceImageSet? = nil,
        isBuiltInOnly bool = false,
        projectionScope object? = nil
    ) : base("sequence[${elementType.Name}]", MakeClrType(elementType), ownerImageSet, isBuiltInOnly, false) {
        ElementType = elementType
        ProjectionScope = projectionScope
    }

    /// Gets the element type.
    prop ElementType TypeSymbol {
        get;
    }

    /// Request-local projection scope token when backed by a worker-shared reference state (#5145).
    internal prop ProjectionScope object? {
        get;
    }

    shared {
        private let Cache WeakTypeInternTable[AsyncSequenceTypeSymbol] = WeakTypeInternTable[AsyncSequenceTypeSymbol]()

        /// Gets or creates the async-sequence type symbol for the given element type.
        /// @param elementType The element type.
        /// @returns The cached (cref:AsyncSequenceTypeSymbol).
        func Get(elementType TypeSymbol?) AsyncSequenceTypeSymbol {
            if elementType == nil {
                throw ArgumentNullException("elementType")
            }
            if elementType.OwnerImageSet is {} ownerSet {
                return ownerSet.GetAsyncSequence(elementType)
            }
            if MapTypeSymbol.TryGetProjectionCacheScope(elementType) is {} cacheScope {
                return Cache.GetOrAdd(
                    cacheScope,
                    elementType,
                    () -> AsyncSequenceTypeSymbol(
                        elementType,
                        ownerImageSet: nil,
                        isBuiltInOnly: elementType.IsBuiltInOnlyOwnership,
                        projectionScope: cacheScope
                    )
                )
            }
            return Cache.GetOrAdd(
                elementType,
                () -> AsyncSequenceTypeSymbol(
                    elementType,
                    ownerImageSet: nil,
                    isBuiltInOnly: elementType.IsBuiltInOnlyOwnership
                )
            )
        }

        internal func CreateForSet(elementType TypeSymbol, ownerImageSet ReferenceImageSet) AsyncSequenceTypeSymbol ->
        AsyncSequenceTypeSymbol(elementType, ownerImageSet, isBuiltInOnly: false)

        /// Removes all entries from the fallback process-wide cache.
        internal func ClearCache() -> Cache.Clear()

        private func MakeClrType(elementType TypeSymbol) Type? {
            if TypeSymbol.ContainsTypeParameter(elementType) || !MetadataTypeSymbolQueries.HasLegacyClrType(
                elementType
            ) {
                return nil
            }
            let elementClrType Type? = NullableTypeSymbol.GetEffectiveClrType(elementType)
            if elementClrType == nil {
                return nil
            }
            if elementClrType.IsRuntimeProvidedType() {
                return typeof(IAsyncEnumerable[_]).MakeGenericType(elementClrType)
            }
            return MapTypeSymbol.TryMakeSingleArgumentClrTypeInReferenceContext(
                typeof(IAsyncEnumerable[_]),
                "GetAsyncEnumerator",
                elementType
            )
        }
    }
}
