// <copyright file="SequenceTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Runtime.CompilerServices
import System.Threading

/// Represents a sequence type `sequence[T]` — alias for `IEnumerable<T>` (ADR-0040).
class SequenceTypeSymbol : TypeSymbol {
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
        private let Cache WeakTypeInternTable[SequenceTypeSymbol] = WeakTypeInternTable[SequenceTypeSymbol]()

        /// Gets or creates the sequence type symbol for the given element type.
        /// @param elementType The element type.
        /// @returns The cached (cref:SequenceTypeSymbol).
        func Get(elementType TypeSymbol?) SequenceTypeSymbol {
            if elementType == nil {
                throw ArgumentNullException("elementType")
            }
            if elementType.OwnerImageSet is {} ownerSet {
                return ownerSet.GetSequence(elementType)
            }
            if MapTypeSymbol.TryGetProjectionCacheScope(elementType) is {} cacheScope {
                return Cache.GetOrAdd(
                    cacheScope,
                    elementType,
                    () -> SequenceTypeSymbol(
                        elementType,
                        ownerImageSet: nil,
                        isBuiltInOnly: elementType.IsBuiltInOnlyOwnership,
                        projectionScope: cacheScope
                    )
                )
            }
            return Cache.GetOrAdd(
                elementType,
                () -> SequenceTypeSymbol(
                    elementType,
                    ownerImageSet: nil,
                    isBuiltInOnly: elementType.IsBuiltInOnlyOwnership
                )
            )
        }

        internal func CreateForSet(elementType TypeSymbol, ownerImageSet ReferenceImageSet) SequenceTypeSymbol ->
        SequenceTypeSymbol(elementType, ownerImageSet, isBuiltInOnly: false)

        /// Removes all entries from the fallback process-wide cache.
        internal func ClearCache() -> Cache.Clear()

        /// Issue #3093: projects the G# sequence aliases and their CLR interface
        /// spellings onto one common generic-interface shape.
        /// @param type The type to inspect.
        /// @param openDefinition The matching `IEnumerable<>` or
        /// `IAsyncEnumerable<>` definition.
        /// @param elementType The symbolic element type.
        /// @returns `true` when [`type`](paramref) has a sequence-interface shape.
        internal func TryGetEnumerableInterfaceShape(
            type TypeSymbol,
            out openDefinition Type?,
            out elementType TypeSymbol
        ) bool {
            switch type {
                case sequence_ is SequenceTypeSymbol {
                    openDefinition = typeof(IEnumerable[_])
                    elementType = sequence_.ElementType
                    return true
                }
                case sequence_ is AsyncSequenceTypeSymbol {
                    openDefinition = typeof(IAsyncEnumerable[_])
                    elementType = sequence_.ElementType
                    return true
                }
                case imported is ImportedTypeSymbol
                    when imported.OpenDefinition != nil &&
                        imported.TypeArguments.Length == 1 &&
                        IsEnumerableInterfaceDefinition(imported.OpenDefinition) {
                    openDefinition = imported.OpenDefinition
                    elementType = imported.TypeArguments[0]
                    return true
                }
                case constructed is ConstructedMetadataTypeSymbol
                    when constructed.TypeArguments.Length == 1 &&
                        MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                            constructed.Definition,
                            "System.Collections.Generic.IEnumerable`1"
                        ) {
                    openDefinition = typeof(IEnumerable[_])
                    elementType = constructed.TypeArguments[0]
                    return true
                }
                case constructed is ConstructedMetadataTypeSymbol
                    when constructed.TypeArguments.Length == 1 &&
                        MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                            constructed.Definition,
                            "System.Collections.Generic.IAsyncEnumerable`1"
                        ) {
                    openDefinition = typeof(IAsyncEnumerable[_])
                    elementType = constructed.TypeArguments[0]
                    return true
                }
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clrType) &&
                clrType.IsGenericType &&
                !clrType.IsGenericTypeDefinition {
                let definition = clrType.GetGenericTypeDefinition()
                if IsEnumerableInterfaceDefinition(definition) {
                    openDefinition = definition
                    elementType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        clrType.GetGenericArguments()[0],
                        openDefinition: nil,
                        ImmutableArray[TypeSymbol].Empty,
                        openMethodDefinition: nil,
                        default(ImmutableArray[TypeSymbol?]),
                        NullabilityFreeReason.TypeStructure,
                        preserveReferenceTupleIdentity: true
                    )
                    return true
                }
            }
            openDefinition = nil
            // The value is ignored when the shape probe returns false.
            elementType = TypeSymbol.Error
            return false
        }

        private func MakeClrType(elementType TypeSymbol) Type? {
            if TypeSymbol.ContainsTypeParameter(elementType) ||
                !MetadataTypeSymbolQueries.HasLegacyClrType(elementType) {
                return nil
            }
            let elementClrType Type? = NullableTypeSymbol.GetEffectiveClrType(elementType)
            if elementClrType == nil {
                return nil
            }
            if elementClrType.IsRuntimeProvidedType() {
                return typeof(IEnumerable[_]).MakeGenericType(elementClrType)
            }
            return MapTypeSymbol.TryMakeSingleArgumentClrTypeInReferenceContext(
                typeof(IEnumerable[_]),
                "GetEnumerator",
                elementType
            )
        }

        private func IsEnumerableInterfaceDefinition(type Type?) bool -> type != nil &&
            MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclAssembly(type.Assembly) &&
            (
                type.FullName == "System.Collections.Generic.IEnumerable`1" ||
                    type.FullName == "System.Collections.Generic.IAsyncEnumerable`1"
            )
    }
}
