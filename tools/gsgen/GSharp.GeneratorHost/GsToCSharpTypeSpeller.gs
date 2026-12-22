// <copyright file="GsToCSharpTypeSpeller.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.GeneratorHost

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text

/// ADR-0145 §B: projects a bound G# (cref:TypeSymbol) onto its C# type
/// spelling for the declaration-only stub the generator host feeds to Roslyn.
/// This is the reverse of cs2gs's `CSharpTypeMapper`: cs2gs maps a Roslyn
/// `ITypeSymbol` onto a canonical G# type; this maps a bound G#
/// (cref:TypeSymbol) back onto a fully-qualified (`global::`) C#
/// type name.
///
/// A type with no faithful C# spelling degrades to the universal upper bound
/// `object` and the loss is recorded on (cref:Fallbacks) so the
/// caller can surface a `GS9204` info (ADR-0145 §H). The stub only has to
/// re-parse, so the fallback never breaks the pipeline.
class GsToCSharpTypeSpeller {
    private let fallbacks List[string] = List[string]()

    /// Gets the distinct type names that could not be spelled and were degraded
    /// to (cref:FallbackType) (ADR-0145 §H / `GS9204`).
    prop Fallbacks IReadOnlyList[string] -> fallbacks

    /// Spells the fully-qualified C# type name for a bound G# type. Returns
    /// (cref:FallbackType) (recorded on (cref:Fallbacks)) when the
    /// type has no faithful C# form.
    /// @param type The bound G# type to spell.
    /// @returns A parseable C# type spelling.
    func Spell(type TypeSymbol?) string -> SpellCore(type, eraseReferenceNullability: false, recordFallback: true)

    private func SpellCore(type TypeSymbol?, eraseReferenceNullability bool, recordFallback bool) string {
        switch type {
            case nil {
                return if recordFallback {
                    Fallback("<null-type>")
                } else {
                    FallbackType
                }
            }
            case annotated is NullabilityAnnotatedTypeSymbol {
                return SpellCore(annotated.BaseType, eraseReferenceNullability, recordFallback)
            }
            case platform is PlatformTypeSymbol {
                return SpellCore(platform.UnderlyingType, eraseReferenceNullability, recordFallback)
            }
            case nullable is NullableTypeSymbol {
                if !eraseReferenceNullability {
                    return SpellCore(nullable.UnderlyingType, eraseReferenceNullability: false, recordFallback) + "?"
                }
                return if NullableLifting.IsAnyValueTypeNullable(nullable) {
                    "global::System.Nullable<${SpellCore(nullable.UnderlyingType, eraseReferenceNullability: true, recordFallback)}>"
                } else {
                    SpellCore(nullable.UnderlyingType, eraseReferenceNullability: true, recordFallback)
                }
            }
            case _ when eraseReferenceNullability && TupleTypeSymbol.TryGetTupleShape(type, out var tupleElements) {
                return "(" +
                    string.Join(
                        ", ",
                        tupleElements.Select(
                            (element TypeSymbol) -> SpellCore(element, eraseReferenceNullability: true, recordFallback)
                        )
                    ) +
                    ")"
            }
            case tp is TypeParameterSymbol {
                return tp.Name
            }
            case seq is SequenceTypeSymbol {
                return "global::System.Collections.Generic.IEnumerable<${SpellCore(seq.ElementType, eraseReferenceNullability, recordFallback)}>"
            }
            case aseq is AsyncSequenceTypeSymbol {
                return "global::System.Collections.Generic.IAsyncEnumerable<${SpellCore(aseq.ElementType, eraseReferenceNullability, recordFallback)}>"
            }
            case map_ is MapTypeSymbol {
                return "global::System.Collections.Generic.Dictionary<${SpellCore(map_.KeyType, eraseReferenceNullability, recordFallback)}, ${SpellCore(map_.ValueType, eraseReferenceNullability, recordFallback)}>"
            }
            case array is ArrayTypeSymbol {
                return SpellCore(array.ElementType, eraseReferenceNullability, recordFallback) + "[]"
            }
            case slice is SliceTypeSymbol {
                // ADR-0145 §B: G#-only shapes project onto their documented CLR shape.
                return "global::System.Span<${SpellCore(slice.ElementType, eraseReferenceNullability, recordFallback)}>"
            }
            case channel is ChannelTypeSymbol {
                return "global::System.Threading.Channels.Channel<${SpellCore(channel.ElementType, eraseReferenceNullability, recordFallback)}>"
            }
            case pointer is PointerTypeSymbol {
                return SpellCore(pointer.PointeeType, eraseReferenceNullability, recordFallback) + "*"
            }
            case byRef is ByRefTypeSymbol {
                // A managed by-ref has no standalone type-position spelling; the
                // pointee is the closest parseable form for a signature stub.
                return SpellCore(byRef.PointeeType, eraseReferenceNullability, recordFallback)
            }
            case tuple is TupleTypeSymbol {
                return "(" +
                    string.Join(
                        ", ",
                        tuple.ElementTypes.Select(
                            (element TypeSymbol) -> SpellCore(element, eraseReferenceNullability, recordFallback)
                        )
                    ) +
                    ")"
            }
            case function is FunctionTypeSymbol {
                return SpellFunction(function, eraseReferenceNullability, recordFallback)
            }
            case del is DelegateTypeSymbol {
                return SpellUserType(
                    del.ContainingType,
                    del.PackageName,
                    del.Definition?.Name ?? del.Name,
                    default(ImmutableArray[TypeSymbol]),
                    del.TypeArguments,
                    eraseReferenceNullability,
                    recordFallback
                )
            }
            case enumSymbol is EnumSymbol when ImportedSymbolQueries.IsSourceAggregate(enumSymbol) {
                return SpellUserType(
                    enumSymbol.ContainingType,
                    enumSymbol.PackageName,
                    enumSymbol.Definition?.Name ?? enumSymbol.Name,
                    enumSymbol.EnclosingTypeArguments,
                    default(ImmutableArray[TypeSymbol]),
                    eraseReferenceNullability,
                    recordFallback
                )
            }
            case iface is InterfaceSymbol when ImportedSymbolQueries.IsSourceAggregate(iface) {
                return SpellUserType(
                    iface.ContainingType,
                    iface.PackageName,
                    iface.Definition?.Name ?? iface.Name,
                    iface.EnclosingTypeArguments,
                    iface.TypeArguments,
                    eraseReferenceNullability,
                    recordFallback
                )
            }
            case structSymbol is StructSymbol when ImportedSymbolQueries.IsSourceAggregate(structSymbol) {
                return SpellUserType(
                    structSymbol.ContainingType,
                    structSymbol.PackageName,
                    structSymbol.Definition?.Name ?? structSymbol.Name,
                    structSymbol.EnclosingTypeArguments,
                    structSymbol.TypeArguments,
                    eraseReferenceNullability,
                    recordFallback
                )
            }
        }
        // Map built-in primitive TypeSymbols to their C# keywords by symbol identity.
        if ImportedSymbolQueries.TryGetBuiltInCSharpKeyword(type, out var keyword) {
            return keyword
        }
        // Spell handle-backed metadata types and imported aggregates through the shared symbol query.
        if ImportedSymbolQueries.TrySpellCSharpImportedType(
            type!!,
            (argument TypeSymbol) -> SpellCore(argument, eraseReferenceNullability, recordFallback),
            FallbackType,
            (anon string) -> if recordFallback {
                Fallback(anon)
            } else {
                FallbackType
            },
            out var importedSpelling
        ) {
            return importedSpelling
        }
        return if recordFallback {
            Fallback(type!!.Name)
        } else {
            FallbackType
        }
    }

    private func SpellFunction(
        function FunctionTypeSymbol,
        eraseReferenceNullability bool,
        recordFallback bool
    ) string {
        let parameters = function
            .ParameterTypes
            .Select((parameter TypeSymbol) -> SpellCore(parameter, eraseReferenceNullability, recordFallback))
            .ToList()
        let isVoid = function.ReturnType == nil || function.ReturnType == TypeSymbol.Void
        if isVoid {
            return if parameters.Count == 0 {
                "global::System.Action"
            } else {
                "global::System.Action<${string.Join(", ", parameters)}>"
            }
        }
        parameters.Add(SpellCore(function.ReturnType, eraseReferenceNullability, recordFallback))
        return "global::System.Func<${string.Join(", ", parameters)}>"
    }

    private func SpellUserType(
        containingType TypeSymbol?,
        packageName string,
        name string,
        enclosingTypeArguments ImmutableArray[TypeSymbol],
        typeArguments ImmutableArray[TypeSymbol],
        eraseReferenceNullability bool,
        recordFallback bool
    ) string {
        var spelled = if containingType != nil {
            SpellEnclosingType(containingType, enclosingTypeArguments, eraseReferenceNullability, recordFallback) +
                "." +
                name
        } else if string.IsNullOrEmpty(packageName) {
            "global::" + name
        } else {
            "global::$packageName.$name"
        }
        if !typeArguments.IsDefaultOrEmpty {
            spelled += "<" +
                string.Join(
                    ", ",
                    typeArguments.Select(
                        (argument TypeSymbol) -> SpellCore(argument, eraseReferenceNullability, recordFallback)
                    )
                ) +
                ">"
        }
        return spelled
    }

    private func SpellEnclosingType(
        containingType TypeSymbol,
        enclosingTypeArguments ImmutableArray[TypeSymbol],
        eraseReferenceNullability bool,
        recordFallback bool
    ) string {
        if containingType is StructSymbol structContainer && ImportedSymbolQueries.IsSourceAggregate(structContainer) {
            let containerDef = structContainer.Definition ?? structContainer
            let ownTypeParameters = containerDef.DeclaredTypeParameters
            if !enclosingTypeArguments.IsDefaultOrEmpty {
                let ownArgumentCount = Math.Min(ownTypeParameters.Length, enclosingTypeArguments.Length)
                let outerArgumentCount = enclosingTypeArguments.Length - ownArgumentCount
                return SpellUserType(
                    structContainer.ContainingType,
                    structContainer.PackageName,
                    containerDef.Name,
                    enclosingTypeArguments.Take(outerArgumentCount).ToImmutableArray(),
                    enclosingTypeArguments.Skip(outerArgumentCount).ToImmutableArray(),
                    eraseReferenceNullability,
                    recordFallback
                )
            }
            let typeArguments = if !structContainer.TypeArguments.IsDefaultOrEmpty {
                structContainer.TypeArguments
            } else {
                ownTypeParameters.Cast[TypeSymbol]().ToImmutableArray()
            }
            return SpellUserType(
                structContainer.ContainingType,
                structContainer.PackageName,
                containerDef.Name,
                structContainer.EnclosingTypeArguments,
                typeArguments,
                eraseReferenceNullability,
                recordFallback
            )
        }
        if containingType is InterfaceSymbol ifaceContainer && ImportedSymbolQueries.IsSourceAggregate(ifaceContainer) {
            let containerDef = ifaceContainer.Definition ?? ifaceContainer
            let ownTypeParameters = containerDef.DeclaredTypeParameters
            if !enclosingTypeArguments.IsDefaultOrEmpty {
                let ownArgumentCount = Math.Min(ownTypeParameters.Length, enclosingTypeArguments.Length)
                let outerArgumentCount = enclosingTypeArguments.Length - ownArgumentCount
                return SpellUserType(
                    ifaceContainer.ContainingType,
                    ifaceContainer.PackageName,
                    containerDef.Name,
                    enclosingTypeArguments.Take(outerArgumentCount).ToImmutableArray(),
                    enclosingTypeArguments.Skip(outerArgumentCount).ToImmutableArray(),
                    eraseReferenceNullability,
                    recordFallback
                )
            }
            let typeArguments = if !ifaceContainer.TypeArguments.IsDefaultOrEmpty {
                ifaceContainer.TypeArguments
            } else {
                ownTypeParameters.Cast[TypeSymbol]().ToImmutableArray()
            }
            return SpellUserType(
                ifaceContainer.ContainingType,
                ifaceContainer.PackageName,
                containerDef.Name,
                ifaceContainer.EnclosingTypeArguments,
                typeArguments,
                eraseReferenceNullability,
                recordFallback
            )
        }
        return SpellCore(containingType, eraseReferenceNullability, recordFallback)
    }

    private func Fallback(typeName string) string {
        if !fallbacks.Contains(typeName) {
            fallbacks.Add(typeName)
        }
        return FallbackType
    }

    shared {
        /// The parseable placeholder emitted when a type has no C# spelling. As in
        /// cs2gs's `CSharpTypeMapper.UnsupportedPlaceholderType`, `object`
        /// is the universal upper bound so the stub always re-parses.
        const FallbackType string = "object"

        /// Spells [`type`](paramref) with reference and unconstrained
        /// nullability annotations erased and value-type `Nullable<T>`
        /// normalized, so two types that project to the same C# constructor
        /// parameter signature produce the same string.
        /// @param type The bound G# type to spell.
        /// @returns The erased C# type spelling.
        internal func SpellErased(type TypeSymbol?) string -> GsToCSharpTypeSpeller().SpellCore(
            type,
            eraseReferenceNullability: true,
            recordFallback: false
        )
    }
}
