// <copyright file="ChannelTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Concurrent
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Channels

/// Represents a channel type clause: `chan[T]`, `in chan[T]`, or
/// `out chan[T]` (ADR-0174 D1/D2).
/// @remarks The <em>type</em> stays identity-transparent to its BCL backing —
/// `chan[T]` is `System.Threading.Channels.Channel<T>`,
/// `in chan[T]` is `ChannelReader<T>`, `out chan[T]` is
/// `ChannelWriter<T>` — so every foreign channel from C# or NuGet
/// is assignable to it. What the <em>expression</em> `chan[T](…)`
/// constructs is the runtime's `Gsharp.Concurrency.Chan<T>`, a
/// subclass that carries the Go-exact machinery; that constructed type is
/// an ordinary imported symbol, and (cref:TryGetChannelShape) is the
/// one place that recognizes every channel-shaped type.
///
/// Instances are cached per (element type, direction) so identical
/// channel types compare by reference.
class ChannelTypeSymbol : TypeSymbol {
    private init(
        elementType TypeSymbol,
        direction ChannelDirection,
        ownerImageSet ReferenceImageSet? = nil,
        isBuiltInOnly bool = false,
        projectionScope object? = nil
    ) : base(
        FormatName(elementType.Name, direction),
        MakeClrType(elementType, direction),
        ownerImageSet,
        isBuiltInOnly,
        false
    ) {
        ElementType = elementType
        Direction = direction
        ProjectionScope = projectionScope
    }

    /// Gets the channel element type.
    prop ElementType TypeSymbol {
        get;
    }

    /// Gets the channel direction.
    prop Direction ChannelDirection {
        get;
    }

    /// Request-local projection scope token when backed by a worker-shared reference state (#5145).
    internal prop ProjectionScope object? {
        get;
    }

    /// Gets a value indicating whether this is an `in chan[T]` (receive-only) handle.
    prop IsReceiveOnly bool -> Direction == ChannelDirection.In

    /// Gets a value indicating whether this is an `out chan[T]` (send-only) handle.
    prop IsSendOnly bool -> Direction == ChannelDirection.Out

    shared {
        /// The full name of the runtime's constructed channel class.
        const ConstructedChannelFullName string = "Gsharp.Concurrency.Chan`1"

        private const ChannelFullName string = "System.Threading.Channels.Channel`1"
        private const ChannelReaderFullName string = "System.Threading.Channels.ChannelReader`1"
        private const ChannelWriterFullName string = "System.Threading.Channels.ChannelWriter`1"
        private let Cache WeakTypeInternTable[ChannelTypeSymbol] = WeakTypeInternTable[ChannelTypeSymbol]()

        /// Gets or creates the bidirectional channel type symbol for the given element type.
        /// @param elementType The element type.
        /// @returns The cached (cref:ChannelTypeSymbol).
        func Get(elementType TypeSymbol) ChannelTypeSymbol -> Get(elementType, ChannelDirection.Both)

        /// Gets or creates the channel type symbol for the given element type and direction.
        /// @param elementType The element type.
        /// @param direction The direction.
        /// @returns The cached (cref:ChannelTypeSymbol).
        func Get(elementType TypeSymbol?, direction ChannelDirection) ChannelTypeSymbol {
            if elementType == nil {
                throw ArgumentNullException("elementType")
            }
            if elementType.OwnerImageSet is {} ownerSet {
                return ownerSet.GetChannel(elementType, direction)
            }
            if MapTypeSymbol.TryGetProjectionCacheScope(elementType) is {} cacheScope {
                return Cache.GetOrAddInt(
                    cacheScope,
                    elementType,
                    int32(direction),
                    () -> ChannelTypeSymbol(
                        elementType,
                        direction,
                        ownerImageSet: nil,
                        isBuiltInOnly: elementType.IsBuiltInOnlyOwnership,
                        projectionScope: cacheScope
                    )
                )
            }
            return Cache.GetOrAddInt(
                elementType,
                int32(direction),
                () -> ChannelTypeSymbol(
                    elementType,
                    direction,
                    ownerImageSet: nil,
                    isBuiltInOnly: elementType.IsBuiltInOnlyOwnership
                )
            )
        }

        internal func CreateForSet(
            elementType TypeSymbol,
            direction ChannelDirection,
            ownerImageSet ReferenceImageSet
        ) ChannelTypeSymbol -> ChannelTypeSymbol(elementType, direction, ownerImageSet, isBuiltInOnly: false)

        /// Recognizes every channel-shaped type the operation matrix (ADR-0174 D2)
        /// covers: the magic `chan[T]` symbols, the runtime's constructed
        /// `Chan<T>`, and foreign BCL `Channel<T>` /
        /// `ChannelReader<T>` / `ChannelWriter<T>`. A nullable
        /// wrapper is looked through: a `nil` channel blocks forever, which is
        /// what makes disabled `select` arms work.
        /// @param type The operand type.
        /// @param elementType The element type.
        /// @param direction The direction the handle permits.
        /// @param isConstructed True when the type is the runtime's `Chan<T>` (the fast path).
        /// @returns True when [`type`](paramref) is channel-shaped.
        func TryGetChannelShape(
            type TypeSymbol?,
            @NotNullWhen(true) out elementType TypeSymbol?,
            out direction ChannelDirection,
            out isConstructed bool
        ) bool {
            elementType = nil
            direction = ChannelDirection.Both
            isConstructed = false
            if type == nil {
                return false
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                return TryGetChannelShape(nullableUnderlying, out elementType, out direction, out isConstructed)
            }
            if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                return TryGetChannelShape(platformUnderlying, out elementType, out direction, out isConstructed)
            }
            if type is MetadataModifiedTypeSymbol modified {
                return TryGetChannelShape(modified.Unmodified, out elementType, out direction, out isConstructed)
            }
            if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                if !TryGetChannelShape(annotatedBase, out elementType, out direction, out isConstructed) {
                    return false
                }
                if type.TryGetAnnotatedTypeArgument(0, out var annotatedArg) &&
                    !object.ReferenceEquals(annotatedArg, TypeSymbol.Error) {
                    elementType = annotatedArg
                }
                return true
            }
            switch type {
                case channel is ChannelTypeSymbol {
                    elementType = channel.ElementType
                    direction = channel.Direction
                    return true
                }
                case constructed is ConstructedMetadataTypeSymbol when constructed.TypeArguments.Length == 1 {
                    {
                        let def = constructed.Definition
                        if def.FullName == ConstructedChannelFullName &&
                            def.Module.Identity.Name == "Gsharp.Runtime.Channels" {
                            isConstructed = true
                            direction = ChannelDirection.Both
                            elementType = constructed.TypeArguments[0]
                            return true
                        }
                        if MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(def, ChannelFullName) {
                            direction = ChannelDirection.Both
                            elementType = constructed.TypeArguments[0]
                            return true
                        }
                        if MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(def, ChannelReaderFullName) {
                            direction = ChannelDirection.In
                            elementType = constructed.TypeArguments[0]
                            return true
                        }
                        if MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(def, ChannelWriterFullName) {
                            direction = ChannelDirection.Out
                            elementType = constructed.TypeArguments[0]
                            return true
                        }
                        return false
                    }
                }
                case imported is ImportedTypeSymbol {
                    {
                        var open_ Type? = imported.OpenDefinition
                        if open_ == nil && imported.Type is {IsGenericType: true} closed {
                            open_ = closed.GetGenericTypeDefinition()
                        }
                        switch open_?.FullName {
                            case ConstructedChannelFullName {
                                isConstructed = true
                                direction = ChannelDirection.Both
                            }
                            case ChannelFullName {
                                direction = ChannelDirection.Both
                            }
                            case ChannelReaderFullName {
                                direction = ChannelDirection.In
                            }
                            case ChannelWriterFullName {
                                direction = ChannelDirection.Out
                            }
                            default {
                                return false
                            }
                        }
                        if !imported.TypeArguments.IsDefaultOrEmpty {
                            elementType = imported.TypeArguments[0]
                            return true
                        }
                        if imported.Type is {IsGenericType: true} closedShape {
                            elementType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                                closedShape.GetGenericArguments()[0],
                                openDefinition: nil,
                                ImmutableArray[TypeSymbol].Empty,
                                openMethodDefinition: nil,
                                default(ImmutableArray[TypeSymbol?]),
                                NullabilityFreeReason.TypeStructure,
                                preserveReferenceTupleIdentity: true
                            )
                            return elementType != nil
                        }
                        return false
                    }
                }
                default {
                    return false
                }
            }
        }

        /// Recognizes a channel-shaped type by the full name of its <em>open</em>
        /// generic definition — the runtime's `Chan<>` plus the three BCL
        /// views `Channel<>` / `ChannelReader<>` /
        /// `ChannelWriter<>`.
        /// @remarks This is the name-only companion to (cref:TryGetChannelShape), for
        /// the layers that work on raw reflection (cref:Type) surrogates
        /// rather than on symbols. Comparing full names is what keeps it correct
        /// across reflection contexts, where a reference-loaded
        /// `ChannelReader`1` is not reference-equal to the host's.
        /// @param openDefinitionFullName The candidate open definition's (cref:Type.FullName).
        /// @returns True when the name is one of the four channel-shaped definitions.
        internal func IsChannelClrDefinitionName(openDefinitionFullName string?) bool -> switch openDefinitionFullName {
            case ConstructedChannelFullName: true
            case ChannelFullName: true
            case ChannelReaderFullName: true
            case ChannelWriterFullName: true
            default: false
        }

        /// Gets the open BCL generic definition a direction binds to.
        /// @param direction The direction.
        /// @returns `Channel<>`, `ChannelReader<>`, or `ChannelWriter<>`.
        internal func OpenClrDefinition(direction ChannelDirection) Type -> switch direction {
            case ChannelDirection.In: typeof(ChannelReader[_])
            case ChannelDirection.Out: typeof(ChannelWriter[_])
            default: typeof(Channel[_])
        }

        /// Formats the G# spelling of a channel type over an already-formatted element.
        /// @param elementText The element type's display text.
        /// @param direction The direction.
        /// @returns The spelling.
        internal func FormatName(elementText string, direction ChannelDirection) string -> switch direction {
            case ChannelDirection.In: "in chan[$elementText]"
            case ChannelDirection.Out: "out chan[$elementText]"
            default: "chan[$elementText]"
        }

        /// Removes all entries from the fallback process-wide cache.
        internal func ClearCache() -> Cache.Clear()

        internal func ProbeMethodName(direction ChannelDirection) string -> switch direction {
            case ChannelDirection.In: "TryRead"
            case ChannelDirection.Out: "TryWrite"
            default: "get_Reader"
        }

        private func MakeClrType(elementType TypeSymbol, direction ChannelDirection) Type? {
            // Do not use erased CLR types to construct channel type tokens.
            if !MetadataTypeSymbolQueries.HasLegacyClrType(elementType) ||
                TypeSymbol.ContainsTypeParameter(elementType) ||
                TypeSymbol.ContainsSameCompilationUserType(elementType) {
                return nil
            }
            let elementClrType Type? = NullableTypeSymbol.GetEffectiveClrType(elementType)
            if elementClrType == nil {
                return nil
            }
            let openDefinition = OpenClrDefinition(direction)
            if elementClrType.IsRuntimeProvidedType() {
                return openDefinition.MakeGenericType(elementClrType)
            }
            return MapTypeSymbol.TryMakeSingleArgumentClrTypeInReferenceContext(
                openDefinition,
                ProbeMethodName(direction),
                elementType
            )
        }
    }
}
