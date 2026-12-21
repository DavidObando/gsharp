// <copyright file="TypeSymbol.NullabilityQueries.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis

/// ADR-0193 §2: the answer to <em>"what is this type's reference
/// nullability?"</em> for one top-level position.
///
/// A separate enum from (cref:ImportedReferenceNullability), which is
/// the import rule's <em>decision</em> (its fourth value is "leave the input
/// as it is"). This one is a query result, and its fourth value says the
/// question does not apply: a value type, including `Nullable<V>`,
/// has no reference nullability. Value optionality (ADR-0001) is a different
/// question.
internal enum ReferenceNullabilityKind {
    NotApplicable,
    NotNull,
    Nullable,
    Platform
}

/// ```xmldoc
/// <content>
/// ADR-0193 §2: the type-level nullability queries. Phase 1 adds the two
/// read-only members the §4 reader-agreement test compares readers through;
/// no consumer moves onto them until Phase 3, which adds the rest of the API.
/// </content>
/// ```
open partial class TypeSymbol : Symbol {
    /// Gets the reference nullability of this type's top-level position, read
    /// through whichever wrapper represents it ((cref:NullableTypeSymbol),
    /// (cref:PlatformTypeSymbol), or a
    /// (cref:NullabilityAnnotatedTypeSymbol) over either Layer 3
    /// representation). Value types — including a value-type
    /// `Nullable<V>`, decided by
    /// (cref:NullableLifting.IsAnyValueTypeNullable) — report
    /// (cref:ReferenceNullabilityKind.NotApplicable).
    @NullabilityRepresentation("Queries top-level reference nullability across wrapper representations")
    internal prop ReferenceNullability ReferenceNullabilityKind {
        get {
            switch this {
                case nullable is NullableTypeSymbol {
                    return if NullableLifting.IsAnyValueTypeNullable(nullable) {
                        ReferenceNullabilityKind.NotApplicable
                    } else {
                        ReferenceNullabilityKind.Nullable
                    }
                }
                case PlatformTypeSymbol {
                    return ReferenceNullabilityKind.Platform
                }
                case annotated is NullabilityAnnotatedTypeSymbol {
                    // The walkers express byte 0's state as the wrapper AROUND
                    // this symbol, so the top-level answer is the wrapper's.
                    // A bare annotated symbol reads as its base. Decoding byte
                    // 0 here instead is a Phase 3 query-API precision item
                    // (#4363): the event readers strip only the outer `?`, so
                    // the byte and the wrapper disagree today.
                    return annotated.BaseType.ReferenceNullability
                }
                case byRef is ByRefTypeSymbol {
                    // A by-ref contributes no nullability position of its own;
                    // `[Nullable]` on a by-ref annotates the pointee.
                    return byRef.PointeeType.ReferenceNullability
                }
            }
            if object.ReferenceEquals(this, Null) {
                return ReferenceNullabilityKind.Nullable
            }
            if object.ReferenceEquals(this, Error) || object.ReferenceEquals(this, TypeSymbol.Void) ||
                object.ReferenceEquals(this, Never) {
                return ReferenceNullabilityKind.NotApplicable
            }
            return if NullabilityImportRule.ClassifyArgument(this) == TypeArgumentKind.Value {
                ReferenceNullabilityKind.NotApplicable
            } else {
                ReferenceNullabilityKind.NotNull
            }
        }
    }

    /// ADR-0193 §2: returns `true` for `T?` (reference or value), `T!`, and
    /// the `nil` type — the question `== nil`, `??`, `if let`, and narrowing
    /// ask.
    @NullabilityRepresentation("Queries whether a type admits nil across wrapper representations")
    internal prop AdmitsNil bool {
        get {
            switch this {
                case NullableTypeSymbol {
                    return true
                }
                case PlatformTypeSymbol {
                    return true
                }
                case annotated is NullabilityAnnotatedTypeSymbol {
                    return annotated.BaseType.AdmitsNil
                }
            }
            return object.ReferenceEquals(this, Null)
        }
    }

    /// ADR-0193 §2: returns `true` only for an explicit `T?` (reference or
    /// value) — the question ADR-0186 §3's join, `??`, and stated-nullable
    /// checks ask. Returns `false` for `T!` and `nil`.
    @NullabilityRepresentation("Queries whether a type carries an explicit nullable wrapper")
    internal prop IsStatedNullable bool {
        get {
            switch this {
                case NullableTypeSymbol {
                    return true
                }
                case annotated is NullabilityAnnotatedTypeSymbol {
                    return annotated.BaseType.IsStatedNullable
                }
                default {
                    return false
                }
            }
        }
    }

    /// Returns `true` when this type is a value-type `Nullable<V>`, decided
    /// through (cref:NullableLifting.IsAnyValueTypeNullable).
    internal prop IsValueTypeNullable bool -> TryGetValueNullableUnderlying(out _)

    /// Returns `true` when this type carries a
    /// (cref:NullabilityAnnotatedTypeSymbol) wrapper.
    @NullabilityRepresentation("Queries whether a type carries lazy nullability flags")
    internal prop HasNullabilityAnnotation bool -> this is NullabilityAnnotatedTypeSymbol

    /// ADR-0193 §3: returns `true` and extracts `V` when this type is a
    /// value-type `Nullable<V>`, decided through
    /// (cref:NullableLifting.IsAnyValueTypeNullable).
    /// @param underlying The unwrapped value type `V`, when this type is `Nullable<V>`.
    /// @returns `true` for a value-type `Nullable<V>`.
    @NullabilityRepresentation("Unwraps value-type Nullable<V> via NullableLifting.IsAnyValueTypeNullable")
    internal func TryGetValueNullableUnderlying(@NotNullWhen(true) out underlying TypeSymbol?) bool {
        if this is NullableTypeSymbol nullable && NullableLifting.IsAnyValueTypeNullable(nullable) {
            underlying = nullable.UnderlyingType
            return true
        }
        underlying = nil
        return false
    }

    /// Returns `true` and extracts `T` when this type is an explicit `T?`
    /// (reference or value).
    /// @param underlying The unwrapped type `T`.
    /// @returns `true` for any (cref:NullableTypeSymbol).
    @NullabilityRepresentation("Unwraps an explicit nullable wrapper regardless of value or reference kind")
    internal func TryGetStatedNullableUnderlying(@NotNullWhen(true) out underlying TypeSymbol?) bool {
        if this is NullableTypeSymbol nullable {
            underlying = nullable.UnderlyingType
            return true
        }
        underlying = nil
        return false
    }

    /// Returns `true` and extracts `T` when this type is a reference-type
    /// `T?` (excluding value-type `Nullable<V>`).
    /// @param underlying The unwrapped reference type `T`.
    /// @returns `true` for a reference-type `T?`.
    @NullabilityRepresentation("Unwraps a reference-type nullable wrapper via NullableLifting.IsAnyValueTypeNullable")
    internal func TryGetReferenceNullableUnderlying(@NotNullWhen(true) out underlying TypeSymbol?) bool {
        if this is NullableTypeSymbol nullable && !NullableLifting.IsAnyValueTypeNullable(nullable) {
            underlying = nullable.UnderlyingType
            return true
        }
        underlying = nil
        return false
    }

    /// Returns `true` and extracts `T` when this type is a platform type `T!`.
    /// @param underlying The unwrapped reference type `T`.
    /// @returns `true` for a (cref:PlatformTypeSymbol).
    @NullabilityRepresentation("Unwraps a platform wrapper")
    internal func TryGetPlatformUnderlying(@NotNullWhen(true) out underlying TypeSymbol?) bool {
        if this is PlatformTypeSymbol platform {
            underlying = platform.UnderlyingType
            return true
        }
        underlying = nil
        return false
    }

    /// Returns `true` and extracts the base type when this type carries a
    /// (cref:NullabilityAnnotatedTypeSymbol) wrapper.
    /// @param baseType The unwrapped base type.
    /// @returns `true` for a (cref:NullabilityAnnotatedTypeSymbol).
    @NullabilityRepresentation("Unwraps a lazy nullability-annotation carrier")
    internal func TryGetNullabilityAnnotationBase(@NotNullWhen(true) out baseType TypeSymbol?) bool {
        if this is NullabilityAnnotatedTypeSymbol annotated {
            baseType = annotated.BaseType
            return true
        }
        baseType = nil
        return false
    }

    /// Returns `true` and extracts the generic type argument at
    /// [`argIndex`](paramref) when this type carries a
    /// (cref:NullabilityAnnotatedTypeSymbol) wrapper.
    /// @param argIndex 0-based generic type-argument index.
    /// @param argument The nullified argument symbol, when annotated.
    /// @returns `true` for a (cref:NullabilityAnnotatedTypeSymbol).
    @NullabilityRepresentation("Delegates lazy annotated type-argument lookup without exposing the wrapper type")
    internal func TryGetAnnotatedTypeArgument(argIndex int32, @NotNullWhen(true) out argument TypeSymbol?) bool {
        if this is NullabilityAnnotatedTypeSymbol annotated {
            argument = annotated.GetTypeArgumentSymbol(argIndex)
            return true
        }
        argument = nil
        return false
    }

    /// Returns `true` and extracts the generic type argument or array element
    /// matching [`targetClrType`](paramref) when this type carries a
    /// (cref:NullabilityAnnotatedTypeSymbol) wrapper.
    /// @param targetClrType The CLR element or argument type to locate.
    /// @param argument The nullified argument symbol, when annotated.
    /// @returns `true` for a (cref:NullabilityAnnotatedTypeSymbol).
    @NullabilityRepresentation("Delegates lazy annotated CLR element lookup without exposing the wrapper type")
    internal func TryGetAnnotatedTypeArgumentForClrType(
        targetClrType Type?,
        @NotNullWhen(true) out argument TypeSymbol?
    ) bool {
        if this is NullabilityAnnotatedTypeSymbol annotated {
            argument = annotated.GetTypeArgumentSymbolForClrType(targetClrType)
            return true
        }
        argument = nil
        return false
    }

    /// Returns `true` and extracts the lazy `[NullableAttribute]` flags when
    /// this type carries a (cref:NullabilityAnnotatedTypeSymbol) wrapper.
    /// @param flags The DFS byte array carried by the wrapper.
    /// @returns `true` for a (cref:NullabilityAnnotatedTypeSymbol).
    @NullabilityRepresentation("Reads lazy nullability flags without exposing the wrapper type")
    internal func TryGetAnnotatedNullableFlags(out flags ImmutableArray[uint8]) bool {
        if this is NullabilityAnnotatedTypeSymbol annotated {
            flags = annotated.NullableFlags
            return true
        }
        flags = default(ImmutableArray[uint8])
        return false
    }

    /// Returns `true` and extracts the unspliced element positions carried by a
    /// (cref:NullabilityAnnotatedTypeSymbol) wrapper.
    /// @param positions The unspliced element positions.
    /// @returns `true` for a (cref:NullabilityAnnotatedTypeSymbol).
    @NullabilityRepresentation("Exposes unspliced annotated element positions for tuple flattening")
    internal func TryGetAnnotatedElementPositions(out positions ImmutableArray[TypeSymbol]) bool {
        if this is NullabilityAnnotatedTypeSymbol annotated {
            positions = annotated.GetAnnotatedElementPositions()
            return true
        }
        positions = ImmutableArray[TypeSymbol].Empty
        return false
    }

    /// Returns this type's element and type-argument positions, each with the
    /// nullability the reader gave it, whichever Layer 3 representation holds
    /// it: nested wrapper types ((cref:ImportedTypeSymbol.TypeArguments),
    /// slice and array elements, map keys and values, tuple elements) or the
    /// lazily-decoded flags of a (cref:NullabilityAnnotatedTypeSymbol)
    /// (through (cref:NullabilityAnnotatedTypeSymbol.GetTypeArgumentSymbol)
    /// and (cref:NullabilityAnnotatedTypeSymbol.GetTypeArgumentSymbolForClrType),
    /// the accessors an element read uses).
    ///
    /// A top-level `?`, `!`, `Nullable<V>` or by-ref is
    /// transparent: its positions are its underlying type's, exactly as
    /// C# nullable metadata lays them out.
    /// @returns The immediate positions, in declaration order; empty for a leaf type.
    @NullabilityRepresentation("Projects element positions across wrapper and annotated-flags representations")
    internal func GetElementPositions() ImmutableArray[TypeSymbol] {
        switch this {
            case nullable is NullableTypeSymbol {
                return nullable.UnderlyingType.GetElementPositions()
            }
            case platform is PlatformTypeSymbol {
                return platform.UnderlyingType.GetElementPositions()
            }
            case byRef is ByRefTypeSymbol {
                return byRef.PointeeType.GetElementPositions()
            }
            case annotated is NullabilityAnnotatedTypeSymbol {
                if annotated.BaseType is ConstructedMetadataTypeSymbol && TupleTypeSymbol.TryGetTupleShape(
                    annotated,
                    out var flattenedAnnotatedTuple
                ) {
                    return flattenedAnnotatedTuple
                }
                return SpliceTupleRest(annotated.ClrType, annotated.GetAnnotatedElementPositions())
            }
            case ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}} imported {
                return SpliceTupleRest(imported.OpenDefinition ?? imported.ClrType, imported.TypeArguments)
            }
            case slice is SliceTypeSymbol {
                return ImmutableArray.Create(slice.ElementType)
            }
            case array is ArrayTypeSymbol {
                return ImmutableArray.Create(array.ElementType)
            }
            case rectangular is RectangularArrayTypeSymbol {
                return ImmutableArray.Create(rectangular.ElementType)
            }
            case metadataArray is MetadataArrayTypeSymbol {
                return ImmutableArray.Create(metadataArray.ElementType)
            }
            case modified is MetadataModifiedTypeSymbol {
                return modified.Unmodified.GetElementPositions()
            }
            case constructedMetadata is ConstructedMetadataTypeSymbol when !constructedMetadata
                .TypeArguments
                .IsDefaultOrEmpty {
                return SpliceMetadataTupleRest(constructedMetadata.Definition, constructedMetadata.TypeArguments)
            }
            case map_ is MapTypeSymbol {
                return ImmutableArray.Create(map_.KeyType, map_.ValueType)
            }
            case tuple is TupleTypeSymbol {
                return tuple.ElementTypes
            }
            case sequence_ is SequenceTypeSymbol {
                return ImmutableArray.Create(sequence_.ElementType)
            }
            case asyncSequence is AsyncSequenceTypeSymbol {
                return ImmutableArray.Create(asyncSequence.ElementType)
            }
            case channel is ChannelTypeSymbol {
                return ImmutableArray.Create(channel.ElementType)
            }
            case function is FunctionTypeSymbol {
                // The delegate shape `Func<T1, …, TResult>` lays its
                // parameters out before its return; an `Action<…>` has no
                // return position at all.
                return if object.ReferenceEquals(function.ReturnType, TypeSymbol.Void) {
                    function.ParameterTypes
                } else {
                    function.ParameterTypes.Add(function.ReturnType)
                }
            }
            case structure is StructSymbol {
                return GSharp.Core.CodeAnalysis.Binding.Conversion.GetEffectiveStructTypeArguments(structure)
            }
            case sourceInterface is InterfaceSymbol {
                return GSharp.Core.CodeAnalysis.Binding.Conversion.GetEffectiveInterfaceTypeArguments(sourceInterface)
            }
            case constructedDelegate is DelegateTypeSymbol when !constructedDelegate.TypeArguments.IsDefaultOrEmpty {
                return constructedDelegate.TypeArguments
            }
        }
        return GetClrElementPositions(ClrType)
    }

    /// ADR-0193 §2: removes reference `?`, platform `!`, and
    /// (cref:NullabilityAnnotatedTypeSymbol) wrappers without touching
    /// value-type `Nullable<V>`. When [`deep`](paramref) is `true`, recurses
    /// into element and type-argument positions of both Layer 3
    /// representations so nested reference nullability is stripped as well
    /// while preserving `Nullable<V>` wrappers themselves.
    /// @param deep When `true`, recursively strips nested positions.
    /// @returns The stripped type.
    @NullabilityRepresentation(
        "Strips reference nullability and annotation wrappers without touching value-type Nullable<V>"
    )
    internal func StripReferenceNullability(deep bool = false) TypeSymbol {
        var type = this
        var done = false
        while !done {
            switch type {
                case platform is PlatformTypeSymbol {
                    type = platform.UnderlyingType
                }
                case nullable is NullableTypeSymbol when !NullableLifting.IsAnyValueTypeNullable(nullable) {
                    type = nullable.UnderlyingType
                }
                case annotated is NullabilityAnnotatedTypeSymbol {
                    type = annotated.BaseType
                }
                default {
                    done = true
                }
            }
        }
        if !deep {
            return type
        }
        return StripReferenceNullabilityDeepCore(type)
    }

    /// ADR-0193 Phase 2 compatibility alias; migrated callers use
    /// (cref:StripReferenceNullability(bool)).
    internal func StripToBareShape() TypeSymbol -> StripReferenceNullability(deep: false)

    /// Removes a top-level reference `?` and platform `!`, repeatedly, and
    /// keeps every inner position. A value-type `Nullable<V>` stays. Issue #4321:
    /// a caller that rewraps the result must not lose inner nullability
    /// (`List[string?]?` becomes `List[string?]`).
    /// @returns The type without its top-level reference nullability.
    @NullabilityRepresentation("Strips top-level reference ? and ! while keeping lazy inner-position flags")
    internal func StripTopLevelReferenceNullability() TypeSymbol {
        var type = this
        while true {
            switch type {
                case platform is PlatformTypeSymbol {
                    type = platform.UnderlyingType
                    continue
                }
                case nullable is NullableTypeSymbol when !NullableLifting.IsAnyValueTypeNullable(nullable) {
                    type = nullable.UnderlyingType
                    continue
                }
                default {
                    return type
                }
            }
        }
    }

    /// Removes a top-level platform `!` wrapper, repeatedly, leaving `?` and
    /// annotation wrappers intact.
    /// @returns The type without a top-level platform wrapper.
    @NullabilityRepresentation("Strips top-level platform wrappers")
    internal func StripTopLevelPlatform() TypeSymbol {
        var type = this
        while type is PlatformTypeSymbol platform {
            type = platform.UnderlyingType
        }
        return type
    }

    /// Removes any top-level (cref:NullabilityAnnotatedTypeSymbol) carrier,
    /// leaving `?` and `!` wrappers intact.
    /// @returns The type without a top-level annotation carrier.
    @NullabilityRepresentation("Peels a top-level lazy nullability-annotation carrier")
    internal func StripNullabilityAnnotation() TypeSymbol {
        var type = this
        while type is NullabilityAnnotatedTypeSymbol annotated {
            type = annotated.BaseType
        }
        return type
    }

    /// ADR-0193 Phase 3: explicitly unwraps ALL top-level nullability wrappers
    /// — reference `?`, platform `!`, AND value-type `Nullable<V>` — for
    /// callers that genuinely need to see through `Nullable<V>` (such as `??`
    /// operand unwrapping and variance/narrowing checks). Keeps inner
    /// annotation carriers intact.
    /// @returns The unwrapped underlying type.
    @NullabilityRepresentation("Explicitly unwraps reference ?, platform !, and value-type Nullable<V>")
    internal func UnwrapAnyNullability() TypeSymbol {
        var type = this
        while true {
            switch type {
                case nullable is NullableTypeSymbol {
                    type = nullable.UnderlyingType
                    continue
                }
                case platform is PlatformTypeSymbol {
                    type = platform.UnderlyingType
                    continue
                }
                default {
                    return type
                }
            }
        }
    }

    /// Explicitly unwraps ALL top-level nullability wrappers (`?`, `!`,
    /// `Nullable<V>`) AND (cref:NullabilityAnnotatedTypeSymbol) carriers.
    /// @returns The unwrapped bare type.
    @NullabilityRepresentation(
        "Explicitly unwraps reference ?, platform !, value-type Nullable<V>, and annotation carriers"
    )
    internal func UnwrapAnyNullabilityAndAnnotation() TypeSymbol {
        var type = this
        while true {
            switch type {
                case nullable is NullableTypeSymbol {
                    type = nullable.UnderlyingType
                    continue
                }
                case platform is PlatformTypeSymbol {
                    type = platform.UnderlyingType
                    continue
                }
                case annotated is NullabilityAnnotatedTypeSymbol {
                    type = annotated.BaseType
                    continue
                }
                default {
                    return type
                }
            }
        }
    }

    /// Returns the declaration type for a known null constant.
    internal func ForNullConstant() TypeSymbol -> if ReferenceNullability == ReferenceNullabilityKind.NotNull {
        NullableTypeSymbol.Get(this)
    } else {
        this
    }

    shared {
        /// ADR-0193 §2 / ADR-0186 §3: joins reference nullability across two
        /// arms without enumerator allocation. An explicit `T?` arm wins
        /// outright; otherwise any `T!` arm keeps the result `T!`; otherwise
        /// `common` stays unchanged.
        /// @param common The unified common base type.
        /// @param left The first arm's original type.
        /// @param right The second arm's original type.
        /// @returns `common` with the joined nullability applied.
        internal func JoinReferenceNullability(common TypeSymbol, left TypeSymbol, right TypeSymbol) TypeSymbol {
            if common == Error || common == Never || common.IsStatedNullable {
                return common
            }
            if left.IsStatedNullable || right.IsStatedNullable {
                return NullableTypeSymbol.Get(common)
            }
            if common.ReferenceNullability != ReferenceNullabilityKind.Platform &&
                (
                    left.ReferenceNullability == ReferenceNullabilityKind.Platform ||
                        right.ReferenceNullability == ReferenceNullabilityKind.Platform
                ) {
                return PlatformTypeSymbol.Get(common)
            }
            return common
        }

        /// ADR-0193 §2 / ADR-0186 §3: joins reference nullability across any
        /// number of arms. An explicit `T?` arm wins outright; otherwise any
        /// `T!` arm keeps the result `T!`; otherwise `common` stays unchanged.
        /// @param common The unified common base type.
        /// @param arms The arms' original types.
        /// @returns `common` with the joined nullability applied.
        internal func JoinReferenceNullability(common TypeSymbol, arms IEnumerable[TypeSymbol]) TypeSymbol {
            if common == Error || common == Never || common.IsStatedNullable {
                return common
            }
            var hasPlatform = false
            for arm in arms {
                if arm.IsStatedNullable {
                    return NullableTypeSymbol.Get(common)
                }
                if arm.ReferenceNullability == ReferenceNullabilityKind.Platform {
                    hasPlatform = true
                }
            }
            if hasPlatform && common.ReferenceNullability != ReferenceNullabilityKind.Platform {
                return PlatformTypeSymbol.Get(common)
            }
            return common
        }

        /// ADR-0193 §2 / ADR-0186 §6 (issues #4364, #5955): computes the result
        /// nullability of `??` from the common stripped type and the original,
        /// unstripped fallback operand type. Returns `common?` when
        /// [`originalFallback`](paramref) is stated-nullable (`T?` or `V?`),
        /// `common!` when [`originalFallback`](paramref) is platform-typed
        /// (`T!`), and bare [`common`](paramref) otherwise.
        /// @param common The unified common type computed from stripped operands.
        /// @param originalFallback The unstripped right-hand operand type.
        /// @returns The coalesced result type.
        internal func CoalesceReferenceNullability(common TypeSymbol, originalFallback TypeSymbol) TypeSymbol {
            if common == Error || common == Never || common.IsStatedNullable {
                return common
            }
            if originalFallback.IsStatedNullable {
                return NullableTypeSymbol.Get(common)
            }
            if originalFallback.ReferenceNullability == ReferenceNullabilityKind.Platform &&
                common.ReferenceNullability != ReferenceNullabilityKind.Platform {
                return PlatformTypeSymbol.Get(common)
            }
            return common
        }

        @NullabilityRepresentation(
            "Recursively strips reference nullability through value-type Nullable<V> and nested shapes"
        )
        private func StripReferenceNullabilityDeepCore(type TypeSymbol) TypeSymbol {
            switch type {
                case valueNullable is NullableTypeSymbol {
                    let stripped = valueNullable.UnderlyingType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(stripped, valueNullable.UnderlyingType) {
                        type
                    } else {
                        cast[TypeSymbol](NullableTypeSymbol.Get(stripped))
                    }
                }
                case byRef is ByRefTypeSymbol {
                    let stripped = byRef.PointeeType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(stripped, byRef.PointeeType) {
                        type
                    } else {
                        cast[TypeSymbol](ByRefTypeSymbol.Get(stripped))
                    }
                }
                case slice is SliceTypeSymbol {
                    let stripped = slice.ElementType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(stripped, slice.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](SliceTypeSymbol.Get(stripped))
                    }
                }
                case array is ArrayTypeSymbol {
                    let stripped = array.ElementType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(stripped, array.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](ArrayTypeSymbol.Get(stripped, array.Length))
                    }
                }
                case rectangular is RectangularArrayTypeSymbol {
                    let stripped = rectangular.ElementType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(stripped, rectangular.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](RectangularArrayTypeSymbol.Get(stripped, rectangular.Rank))
                    }
                }
                case map_ is MapTypeSymbol {
                    let strippedKey = map_.KeyType.StripReferenceNullability(deep: true)
                    let strippedValue = map_.ValueType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(strippedKey, map_.KeyType) && object.ReferenceEquals(
                        strippedValue,
                        map_.ValueType
                    ) {
                        type
                    } else {
                        cast[TypeSymbol](MapTypeSymbol.Get(strippedKey, strippedValue))
                    }
                }
                case tuple is TupleTypeSymbol {
                    let stripped = StripArrayDeep(tuple.ElementTypes, out var changed)
                    return if changed {
                        cast[TypeSymbol](TupleTypeSymbol.Get(stripped, tuple.ElementNames))
                    } else {
                        type
                    }
                }
                case sequence_ is SequenceTypeSymbol {
                    let stripped = sequence_.ElementType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(stripped, sequence_.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](SequenceTypeSymbol.Get(stripped))
                    }
                }
                case asyncSequence is AsyncSequenceTypeSymbol {
                    let stripped = asyncSequence.ElementType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(stripped, asyncSequence.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](AsyncSequenceTypeSymbol.Get(stripped))
                    }
                }
                case channel is ChannelTypeSymbol {
                    let stripped = channel.ElementType.StripReferenceNullability(deep: true)
                    return if object.ReferenceEquals(stripped, channel.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](ChannelTypeSymbol.Get(stripped, channel.Direction))
                    }
                }
                case function is FunctionTypeSymbol {
                    let strippedParams = StripArrayDeep(function.ParameterTypes, out var paramsChanged)
                    let strippedReturn = function.ReturnType.StripReferenceNullability(deep: true)
                    return if !paramsChanged && object.ReferenceEquals(strippedReturn, function.ReturnType) {
                        type
                    } else {
                        cast[TypeSymbol](function.WithSignature(strippedParams, strippedReturn))
                    }
                }
                case ImportedTypeSymbol{
                    TypeArguments: {IsDefaultOrEmpty: false}
                } imported when imported.ClrType is {} importedClr {
                    let strippedArgs = StripArrayDeep(imported.TypeArguments, out var changed)
                    return if changed {
                        cast[TypeSymbol](
                            ImportedTypeSymbol.GetConstructed(importedClr, imported.OpenDefinition, strippedArgs)
                        )
                    } else {
                        type
                    }
                }
                case structure is StructSymbol when !structure.TypeArguments.IsDefaultOrEmpty ||
                    !structure.EnclosingTypeArguments.IsDefaultOrEmpty {
                    let strippedOwn = StripArrayDeep(structure.TypeArguments, out var ownChanged)
                    var enclosingChanged = false
                    let strippedEnclosing = if structure.EnclosingTypeArguments.IsDefaultOrEmpty {
                        structure.EnclosingTypeArguments
                    } else {
                        StripArrayDeep(structure.EnclosingTypeArguments, out enclosingChanged)
                    }
                    if !ownChanged && !enclosingChanged {
                        return type
                    }
                    let definition = structure.Definition ?? structure
                    return if !strippedEnclosing.IsDefaultOrEmpty {
                        StructSymbol.ConstructNestedGeneric(definition, strippedEnclosing, strippedOwn) ?? type
                    } else {
                        StructSymbol.Construct(definition, strippedOwn) ?? type
                    }
                }
                case iface is InterfaceSymbol when !iface.TypeArguments.IsDefaultOrEmpty ||
                    !iface.EnclosingTypeArguments.IsDefaultOrEmpty {
                    let strippedOwn = StripArrayDeep(iface.TypeArguments, out var ownChanged)
                    var enclosingChanged = false
                    let strippedEnclosing = if iface.EnclosingTypeArguments.IsDefaultOrEmpty {
                        iface.EnclosingTypeArguments
                    } else {
                        StripArrayDeep(iface.EnclosingTypeArguments, out enclosingChanged)
                    }
                    if !ownChanged && !enclosingChanged {
                        return type
                    }
                    let definition = iface.Definition ?? iface
                    return if !strippedEnclosing.IsDefaultOrEmpty {
                        InterfaceSymbol.ConstructNestedGeneric(definition, strippedEnclosing, strippedOwn) ?? type
                    } else {
                        InterfaceSymbol.Construct(definition, strippedOwn) ?? type
                    }
                }
                case del is DelegateTypeSymbol when !del.TypeArguments.IsDefaultOrEmpty && del.Definition != nil {
                    let strippedArgs = StripArrayDeep(del.TypeArguments, out var changed)
                    return if changed {
                        DelegateTypeSymbol.Construct(del.Definition, strippedArgs) ?? type
                    } else {
                        type
                    }
                }
                default {
                    return type
                }
            }
        }

        private func StripArrayDeep(types ImmutableArray[TypeSymbol], out changed bool) ImmutableArray[TypeSymbol] {
            changed = false
            if types.IsDefaultOrEmpty {
                return types
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](types.Length)
            for item in types {
                let stripped = item.StripReferenceNullability(deep: true)
                changed |= !object.ReferenceEquals(stripped, item)
                builder.Add(stripped)
            }
            return if changed {
                builder.MoveToImmutable()
            } else {
                types
            }
        }

        /// An eight-argument `ValueTuple` nests elements eight
        /// onward in its `TRest` argument. (cref:TupleTypeSymbol) — what
        /// (cref:FromClrType) builds — is already flat (issue #2750), so the
        /// other representations splice their rest in too: the positions of a
        /// tuple are its elements, however it is held.
        /// @param shape The CLR definition or closed type of the holder.
        /// @param positions The holder's own positions.
        /// @returns The flattened positions.
        private func SpliceTupleRest(shape Type?, positions ImmutableArray[TypeSymbol]) ImmutableArray[TypeSymbol] {
            if positions.Length != 8 || !(shape != nil && shape.IsGenericType == true) {
                return positions
            }
            let definition = if shape.IsGenericTypeDefinition {
                shape
            } else {
                shape.GetGenericTypeDefinition()
            }
            if definition.FullName != "System.ValueTuple`8" {
                return positions
            }
            // Only a canonical rest — itself a tuple — nests elements. A
            // non-canonical `ValueTuple<…, int>` is eight elements, exactly as
            // FromClrType reads it.
            let rest = positions[7]
            let restShape = if rest is ImportedTypeSymbol restImported {
                restImported.OpenDefinition ?? rest.ClrType
            } else {
                rest.ClrType
            }
            let restIsTuple = rest is TupleTypeSymbol ||
                (
                    restShape is {IsGenericType: true} restGeneric &&
                        (
                            if restGeneric.IsGenericTypeDefinition {
                                restGeneric
                            } else {
                                restGeneric.GetGenericTypeDefinition()
                            }
                        ).FullName is {} restName &&
                        restName.StartsWith("System.ValueTuple`", StringComparison.Ordinal)
                )
            return if restIsTuple {
                positions.RemoveAt(7).AddRange(rest.GetElementPositions())
            } else {
                positions
            }
        }

        private func SpliceMetadataTupleRest(
            definition MetadataTypeSymbol,
            positions ImmutableArray[TypeSymbol]
        ) ImmutableArray[TypeSymbol] {
            if positions.Length != 8 || !MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                definition,
                "System.ValueTuple`8"
            ) {
                return positions
            }
            let rest = positions[7]
            if TupleTypeSymbol.TryGetTupleShape(rest, out var restElements) {
                return positions.RemoveAt(7).AddRange(restElements)
            }
            let restBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(rest)
            let restIsSingleElementTuple = restBare is ConstructedMetadataTypeSymbol restCon &&
                restCon.TypeArguments.Length == 1 &&
                MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(restCon.Definition, "System.ValueTuple`1")
            return if restIsSingleElementTuple {
                positions.RemoveAt(7).AddRange(rest.GetElementPositions())
            } else {
                positions
            }
        }

        /// The positions of a type that carries no symbolic arguments: its CLR
        /// shape is all there is, and a CLR type states no reference nullability
        /// of its own, so each position is (cref:FromClrType)'s bare answer.
        /// @param clrType The CLR shape.
        /// @returns The positions.
        private func GetClrElementPositions(clrType Type?) ImmutableArray[TypeSymbol] {
            if clrType == nil {
                return ImmutableArray[TypeSymbol].Empty
            }
            if clrType.IsArray {
                return if clrType.GetElementType() is {} element {
                    ImmutableArray.Create(FromClrTypeWithoutNullability(element, NullabilityFreeReason.TypeStructure))
                } else {
                    ImmutableArray[TypeSymbol].Empty
                }
            }
            if !clrType.IsGenericType || clrType.IsGenericTypeDefinition {
                return ImmutableArray[TypeSymbol].Empty
            }
            let arguments = clrType.GetGenericArguments()
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](arguments.Length)
            for argument in arguments {
                builder.Add(FromClrTypeWithoutNullability(argument, NullabilityFreeReason.TypeStructure))
            }
            return builder.MoveToImmutable()
        }
    }
}
