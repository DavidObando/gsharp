// <copyright file="TypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Emit

/// Represents a type symbol in the language.
open partial class TypeSymbol : Symbol {
    private var ownerImageSet ReferenceImageSet?
    private let isBuiltInSingleton bool
    private let isBuiltInOnlyOwnership bool
    private var isPermanentForOwnerSet bool

    internal init(name string) : base(name) { }

    internal init(name string, clrType Type?) : base(name) {
        ClrType = clrType
    }

    internal init(
        name string,
        clrType Type?,
        ownerImageSet ReferenceImageSet?,
        isBuiltInOnly bool,
        isPermanentForOwnerSet bool
    ) : base(name) {
        ClrType = clrType
        this.ownerImageSet = ownerImageSet
        this.isBuiltInOnlyOwnership = isBuiltInOnly
        this.isPermanentForOwnerSet = isPermanentForOwnerSet
    }

    private init(name string, clrType Type?, isBuiltInSingleton bool) : base(name) {
        ClrType = clrType
        this.isBuiltInSingleton = isBuiltInSingleton
        this.isBuiltInOnlyOwnership = isBuiltInSingleton
    }

    /// Gets or sets the (cref:ReferenceImageSet) that owns and interns this symbol, or `null` when
    /// not owned by a single set (ADR-0209 sections 5 and 7c, #5228).
    internal prop OwnerImageSet ReferenceImageSet? {
        get -> ownerImageSet
        set {
            ownerImageSet = value
            isPermanentForOwnerSet = value != nil
        }
    }

    /// Gets whether this symbol is one of the permanent process-wide built-in singletons.
    internal prop IsBuiltInSingleton bool -> isBuiltInSingleton

    /// Gets whether this symbol is a built-in singleton or a wrapper composed solely of built-ins.
    internal prop IsBuiltInOnlyOwnership bool -> isBuiltInOnlyOwnership

    /// Gets whether this symbol is permanently owned by (cref:OwnerImageSet) and never cleared by static `ClearCache()`.
    internal prop IsPermanentForOwnerSet bool -> isPermanentForOwnerSet

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    open override prop Kind SymbolKind -> SymbolKind.Type

    /// Gets the underlying CLR type for this symbol, if any.
    prop ClrType Type? {
        get;
    }

    /// Gets the type arguments this generic instantiation was constructed
    /// with — the Roslyn `INamedTypeSymbol.TypeArguments` analogue
    /// (ADR-0169; distinct from (cref:ImportedTypeSymbol.TypeArguments),
    /// which carries only symbolic arguments). Empty for non-generic types.
    open prop ConstructedTypeArguments ImmutableArray[TypeSymbol] {
        get {
            if ClrType is not{IsGenericType: true} generic {
                return ImmutableArray[TypeSymbol].Empty
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](generic.GenericTypeArguments.Length)
            for argument in generic.GenericTypeArguments {
                builder.Add(FromClrTypeWithoutNullability(argument, NullabilityFreeReason.TypeStructure))
            }
            return builder.MoveToImmutable()
        }
    }

    /// Gets the open generic definition this instantiation was constructed
    /// from, or this symbol itself for non-generic types — the Roslyn
    /// `ConstructedFrom` analogue (ADR-0169).
    open prop ConstructedFrom TypeSymbol -> if ClrType is {
        IsGenericType: true,
        IsGenericTypeDefinition: false
    } generic {
        FromClrTypeWithoutNullability(generic.GetGenericTypeDefinition(), NullabilityFreeReason.TypeStructure)
    } else {
        this
    }

    /// Gets a value indicating whether this type is a value type — the
    /// Roslyn `IsValueType` analogue (ADR-0169).
    open prop IsValueType bool -> ClrTypeUtilities.SafeIsValueType(ClrType)

    /// Gets a value indicating whether this is a tuple type — the Roslyn
    /// `IsTupleType` analogue (ADR-0169).
    open prop IsTupleType bool -> false

    /// Gets the positional tuple elements as field symbols
    /// (`Item1..ItemN`) — the Roslyn `TupleElements` analogue
    /// (ADR-0169). Empty for non-tuple types.
    open prop TupleElements ImmutableArray[FieldSymbol] -> ImmutableArray[FieldSymbol].Empty

    /// Gets the immediate base type, or `null` when none exists.
    open prop BaseType TypeSymbol? -> if ClrTypeUtilities.SafeGetBaseType(ClrType) is {} baseType {
        FromClrTypeWithoutNullability(baseType, NullabilityFreeReason.TypeStructure)
    } else {
        default(TypeSymbol?)
    }

    /// Gets the members declared on this type — the Roslyn
    /// `GetMembers()` analogue (ADR-0169). Empty by default; user-defined
    /// aggregates surface their fields, properties, methods, and events.
    /// @returns The declared members.
    open func GetMembers() ImmutableArray[Symbol] -> ImmutableArray[Symbol].Empty

    /// Gets the constructor callables declared on this type. Constructors stay
    /// outside (cref:GetMembers) because G# models them separately from
    /// ordinary functions.
    /// @returns The declared constructor callables.
    open func GetConstructors() ImmutableArray[FunctionSymbol] -> ImmutableArray[FunctionSymbol].Empty

    /// Renders CLR-backed types the way Roslyn's fully-qualified format does
    /// — `global::Ns.Name<T1, T2>` with type-parameter names on
    /// open definitions — so string comparisons in migrated analyzers (e.g.
    /// against `"global::System.Collections.Generic.Dictionary<TKey, TValue>"`)
    /// carry over verbatim (ADR-0169). Non-CLR-backed types fall back to the
    /// base rendering.
    /// @param format The rendering format.
    /// @returns The rendered type name.
    open override func ToDisplayString(format DisplayFormat) string -> if ClrType is {} clrType {
        RenderClrType(clrType, format)
    } else {
        base.ToDisplayString(format)
    }

    shared {
        /// The type error symbol.
        let Error TypeSymbol = TypeSymbol("?", nil, isBuiltInSingleton: true)

        /// The `bool` symbol.
        let Bool TypeSymbol = TypeSymbol("bool", typeof(bool), isBuiltInSingleton: true)

        /// The `uint8` symbol (8-bit unsigned integer, `System.Byte`). Renamed from `byte` by ADR-0049.
        let UInt8 TypeSymbol = TypeSymbol("uint8", typeof(uint8), isBuiltInSingleton: true)

        /// The `int8` symbol (8-bit signed integer, `System.SByte`). Renamed from `sbyte` by ADR-0049.
        let Int8 TypeSymbol = TypeSymbol("int8", typeof(int8), isBuiltInSingleton: true)

        /// The `int16` symbol (16-bit signed integer, `System.Int16`). Renamed from `short` by ADR-0049.
        let Int16 TypeSymbol = TypeSymbol("int16", typeof(int16), isBuiltInSingleton: true)

        /// The `uint16` symbol (16-bit unsigned integer, `System.UInt16`). Renamed from `ushort` by ADR-0049.
        let UInt16 TypeSymbol = TypeSymbol("uint16", typeof(uint16), isBuiltInSingleton: true)

        /// The `int32` symbol (32-bit signed integer, `System.Int32`). Renamed from `int` by ADR-0049.
        let Int32 TypeSymbol = TypeSymbol("int32", typeof(int32), isBuiltInSingleton: true)

        /// The `uint32` symbol (32-bit unsigned integer, `System.UInt32`). Renamed from `uint` by ADR-0049.
        let UInt32 TypeSymbol = TypeSymbol("uint32", typeof(uint32), isBuiltInSingleton: true)

        /// The `int64` symbol (64-bit signed integer, `System.Int64`). Renamed from `long` by ADR-0049.
        let Int64 TypeSymbol = TypeSymbol("int64", typeof(int64), isBuiltInSingleton: true)

        /// The `uint64` symbol (64-bit unsigned integer, `System.UInt64`). Renamed from `ulong` by ADR-0049.
        let UInt64 TypeSymbol = TypeSymbol("uint64", typeof(uint64), isBuiltInSingleton: true)

        /// The `nint` symbol (native-width signed integer, `System.IntPtr`). Added by ADR-0044.
        let NInt TypeSymbol = TypeSymbol("nint", typeof(nint), isBuiltInSingleton: true)

        /// The `nuint` symbol (native-width unsigned integer, `System.UIntPtr`). Added by ADR-0044.
        let NUInt TypeSymbol = TypeSymbol("nuint", typeof(nuint), isBuiltInSingleton: true)

        /// The `float32` symbol (IEEE 754 binary32, `System.Single`). Added by ADR-0044.
        let Float32 TypeSymbol = TypeSymbol("float32", typeof(float32), isBuiltInSingleton: true)

        /// The `float64` symbol (IEEE 754 binary64, `System.Double`). Added by ADR-0044.
        let Float64 TypeSymbol = TypeSymbol("float64", typeof(float64), isBuiltInSingleton: true)

        /// The `decimal` symbol (128-bit base-10, `System.Decimal`). Added by ADR-0044.
        let Decimal TypeSymbol = TypeSymbol("decimal", typeof(decimal), isBuiltInSingleton: true)

        /// The `char` symbol (UTF-16 code unit, `System.Char`). Added by ADR-0044.
        let Char TypeSymbol = TypeSymbol("char", typeof(char), isBuiltInSingleton: true)

        /// The `string` symbol.
        let String TypeSymbol = TypeSymbol("string", typeof(string), isBuiltInSingleton: true)

        /// The `object` symbol (universal upper bound, `System.Object`). Added by ADR-0044 / ADR-0045.
        let Object TypeSymbol = TypeSymbol("object", typeof(object), isBuiltInSingleton: true)

        /// The void type symbol.
        let Void TypeSymbol = TypeSymbol("void", typeof(Void), isBuiltInSingleton: true)

        /// The static type of the `nil` literal (Phase 3.C.2 / ADR-0001). Implicitly convertible to any
        /// (cref:NullableTypeSymbol); not assignable to a non-nullable type.
        let Null TypeSymbol = TypeSymbol("nil", nil, isBuiltInSingleton: true)

        /// Issue #1018: the bottom ("never") type of a `throw` expression. A
        /// throw-expression never produces a value (it always transfers control via
        /// CIL `throw`), so its static type is implicitly convertible to ANY
        /// target type. `Conversion.Classify` treats it as an implicit
        /// conversion source, and the conditional/null-coalesce common-type logic
        /// resolves to the sibling operand's type.
        let Never TypeSymbol = TypeSymbol("never", nil, isBuiltInSingleton: true)

        /// Combines immediate ownership of two child types in O(1) without recursion (ADR-0209 §7c, #5228).
        internal func CombineOwnership(first TypeSymbol, second TypeSymbol)(
            OwnerSet ReferenceImageSet?,
            IsBuiltInOnly bool
        ) {
            let firstOwner = first.OwnerImageSet
            let secondOwner = second.OwnerImageSet
            if firstOwner != nil {
                if second.IsBuiltInOnlyOwnership || object.ReferenceEquals(secondOwner, firstOwner) {
                    return (firstOwner, false)
                }
                return (nil, false)
            }
            if secondOwner != nil {
                if first.IsBuiltInOnlyOwnership {
                    return (secondOwner, false)
                }
                return (nil, false)
            }
            return (nil, first.IsBuiltInOnlyOwnership && second.IsBuiltInOnlyOwnership)
        }

        /// Combines immediate ownership of child types in O(parts.Length) without recursion (ADR-0209 §7c, #5228).
        /// Returns a non-null owner set when at least one part belongs to that single set and every other
        /// part belongs to the same set or is built-in-only.
        internal func CombineOwnership(parts ImmutableArray[TypeSymbol], extraPart TypeSymbol? = nil)(
            OwnerSet ReferenceImageSet?,
            IsBuiltInOnly bool
        ) {
            var owner ReferenceImageSet? = nil
            var allBuiltInOnly = true
            var singleSetEligible = true
            if extraPart != nil {
                if extraPart.OwnerImageSet is {} extraOwner {
                    owner = extraOwner
                    allBuiltInOnly = false
                } else if !extraPart.IsBuiltInOnlyOwnership {
                    return (nil, false)
                }
            }
            if !parts.IsDefaultOrEmpty {
                for part in parts {
                    if part.OwnerImageSet is {} partOwner {
                        allBuiltInOnly = false
                        if owner == nil {
                            owner = partOwner
                        } else if !object.ReferenceEquals(owner, partOwner) {
                            singleSetEligible = false
                            break
                        }
                    } else if !part.IsBuiltInOnlyOwnership {
                        return (nil, false)
                    }
                }
            }
            return if singleSetEligible && owner != nil { (owner, false) } else { (nil, allBuiltInOnly) }
        }

        /// Maps a CLR (cref:Type) to the corresponding built-in (cref:TypeSymbol),
        /// or wraps it in an (cref:ImportedTypeSymbol) if it is not built-in.
        /// @param clrType The CLR type to map.
        /// @returns The corresponding (cref:TypeSymbol).
        /// @remarks ADR-0193 §3: this is a conversion <em>door</em>. It reads no declaration
        /// nullability, so GSA0007 reports a call to it outside a
        /// (cref:NullabilityFunnelAttribute) member. Signature positions go
        /// through the funnel readers ((cref:ClrNullability)'s
        /// `Get*TypeSymbol`, `MemberLookup.GetClr*TypeSymbol`); a type
        /// with no declaration nullability to lose goes through
        /// (cref:FromClrTypeWithoutNullability), which names why.
        @NullabilityFunnel
        func FromClrType(clrType Type?) TypeSymbol {
            if clrType == nil {
                return TypeSymbol.Void
            }
            if clrType.IsFunctionPointer {
                return FunctionPointerTypeSymbol.FromClrSignature(clrType, FromClrType)
            }
            if clrType.IsPointer {
                return PointerTypeSymbol.Get(FromClrType(clrType.GetElementType()))
            }
            let currentClrType = clrType.UnderlyingSystemType
            // Phase 3.C.5 / ADR-0001: surface CLR value-type nullability
            // (`Nullable<T>` aka `T?` in C#) as a GSharp `NullableTypeSymbol`
            // wrapping the underlying. Reference-type nullability driven by
            // `[NullableAttribute]` byte arrays is a follow-up.
            if NullableLifting.GetValueTypeNullableUnderlyingClr(clrType) is {} nullableUnderlying {
                return NullableLifting.WrapValueTypeNullable(FromClrType(nullableUnderlying))
            }
            if currentClrType.IsArray && currentClrType.GetArrayRank() > 1 {
                return RectangularArrayTypeSymbol.Get(
                    FromClrType(clrType.GetElementType()),
                    currentClrType.GetArrayRank()
                )
            }
            if currentClrType.IsSZArray && ClrNullability.ContainsFunctionPointer(clrType) {
                return SliceTypeSymbol.Get(FromClrType(clrType.GetElementType()))
            }
            // Issue #1922 / #4401: a `System.ValueTuple<...>` CLR type
            // reaching here (e.g. the element type of `for x in list` over an
            // imported `List[(T1, T2)]`, resolved via reflection rather than
            // parsed from G# tuple-literal syntax) must map back onto GSharp's own
            // `TupleTypeSymbol` — not a plain `ImportedTypeSymbol` — so downstream
            // binders (deconstruction, member access) recognize it as a tuple.
            // `System.Tuple<...>` is a reference type and stays an `ImportedTypeSymbol`.
            // Issue #2750: canonical Rest-chained arity-8+ shapes are flattened
            // back into the source-level positional tuple symbol.
            if TryGetTupleTypeSymbol(clrType, out var tupleTypeSymbol) {
                return tupleTypeSymbol
            }
            if currentClrType.IsConstructedGenericType && ClrNullability.ContainsFunctionPointer(clrType) {
                let arguments = ImmutableArray.CreateBuilder[TypeSymbol]()
                for argument in clrType.GetGenericArguments() {
                    arguments.Add(FromClrType(argument))
                }
                return ImportedTypeSymbol.GetConstructed(
                    currentClrType,
                    currentClrType.GetGenericTypeDefinition(),
                    arguments.ToImmutable()
                )
            }
            // Compare by FullName so types loaded from a MetadataLoadContext (carrying the
            // target framework's identity) still map onto the built-in primitive symbols.
            let fullName = currentClrType.FullName
            switch fullName {
                case "System.Boolean" {
                    return Bool
                }
                case "System.Byte" {
                    return UInt8
                }
                case "System.SByte" {
                    return Int8
                }
                case "System.Int16" {
                    return TypeSymbol.Int16
                }
                case "System.UInt16" {
                    return TypeSymbol.UInt16
                }
                case "System.Int32" {
                    return TypeSymbol.Int32
                }
                case "System.UInt32" {
                    return TypeSymbol.UInt32
                }
                case "System.Int64" {
                    return TypeSymbol.Int64
                }
                case "System.UInt64" {
                    return TypeSymbol.UInt64
                }
                case "System.IntPtr" {
                    return NInt
                }
                case "System.UIntPtr" {
                    return NUInt
                }
                case "System.Single" {
                    return Float32
                }
                case "System.Double" {
                    return Float64
                }
                case "System.Decimal" {
                    return TypeSymbol.Decimal
                }
                case "System.Char" {
                    return TypeSymbol.Char
                }
                case "System.String" {
                    return TypeSymbol.String
                }
                case "System.Object" {
                    return TypeSymbol.Object
                }
                case "System.Void" {
                    return TypeSymbol.Void
                }
            }
            // Delegated declarations retain their metadata providers; CLR modified signatures require their underlying identity.
            return ImportedTypeSymbol.Get(
                if clrType is System.Reflection.TypeDelegator { clrType } else { currentClrType }
            )
        }

        /// Issue #367: returns `true` when [`type`](paramref) denotes a
        /// by-ref-like (`ref struct`) type. This covers both imported CLR types
        /// such as `Span[T]`, `ReadOnlySpan[T]`, or
        /// `DefaultInterpolatedStringHandler` (detected via
        /// `System.Runtime.CompilerServices.IsByRefLikeAttribute`) and
        /// user-declared `ref struct` types ((cref:StructSymbol.IsRefStruct))
        /// that have no CLR type yet because they are being compiled. These values are
        /// stack-only and may not escape to the heap (no boxing, no field of a
        /// non-ref-struct, no closure capture, no async/iterator hoisting, and no use
        /// as a generic type argument). A (cref:NullableTypeSymbol) wrapper is
        /// unwrapped first so `Span[T]?` is still recognised.
        /// @param type The type to inspect.
        /// @returns `true` if the type is by-ref-like.
        func IsByRefLike(type TypeSymbol?) bool {
            let unwrapped = if type != nil && type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                nullableUnderlying
            } else {
                type
            }
            if unwrapped is StructSymbol && unwrapped.IsRefStruct == true {
                return true
            }
            if unwrapped is MetadataTypeSymbol metadataType {
                return metadataType.IsByRefLike
            }
            if unwrapped is ConstructedMetadataTypeSymbol constructedMetadata {
                return constructedMetadata.Definition.IsByRefLike
            }
            if unwrapped is MetadataModifiedTypeSymbol modified {
                return IsByRefLike(modified.Unmodified)
            }
            return unwrapped?.ClrType != nil && ClrTypeUtilities.IsByRefLike(unwrapped.ClrType)
        }

        /// ADR-0122 / issue #1014. Returns the pointee (element) type when
        /// [`type`](paramref) is either a managed by-ref pointer
        /// ((cref:ByRefTypeSymbol), `T&`) or an unmanaged raw pointer
        /// ((cref:PointerTypeSymbol), `T*`). Several pointer operations
        /// (dereference, indirect assignment, indexing, address-of) share an IL
        /// shape across both pointer kinds; this helper lets them treat the two
        /// uniformly while the type system keeps them distinct.
        /// @param type The candidate pointer type.
        /// @param pointee The pointee type when the method returns `true`.
        /// @returns `true` when [`type`](paramref) is a managed or unmanaged pointer.
        func TryGetPointeeType(type TypeSymbol, @NotNullWhen(true) out pointee TypeSymbol?) bool {
            switch type {
                case byRef is ByRefTypeSymbol {
                    pointee = byRef.PointeeType
                    return true
                }
                case ptr is PointerTypeSymbol {
                    pointee = ptr.PointeeType
                    return true
                }
                default {
                    pointee = nil
                    return false
                }
            }
        }

        /// ADR-0122 / issue #1014. Returns whether [`type`](paramref) is an
        /// unmanaged raw pointer ((cref:PointerTypeSymbol), CLR
        /// `ELEMENT_TYPE_PTR`).
        /// @param type The type to inspect.
        /// @returns `true` when the type is an unmanaged pointer.
        func IsUnmanagedPointer(type TypeSymbol) bool -> type is PointerTypeSymbol

        /// ADR-0122 §3 / issue #1033. Returns whether [`type`](paramref) is a
        /// true `void`-element unmanaged pointer (`*void`, CLR
        /// `ELEMENT_TYPE_PTR` over `ELEMENT_TYPE_VOID`) — the faithful
        /// mapping of C# `void*`, distinct from the byte pointer `*uint8`.
        /// A `*void` carries no element type: it may be round-tripped through
        /// `nint`/`IntPtr` and cast to/from a typed pointer `*T`, but
        /// it may not be directly dereferenced, indexed, or used in pointer
        /// arithmetic (those require a cast to a typed pointer first).
        /// @param type The type to inspect.
        /// @returns `true` when the type is the void-element pointer `*void`.
        func IsVoidPointer(type TypeSymbol) bool -> type is PointerTypeSymbol{PointeeType: var pointee} &&
            pointee == TypeSymbol.Void

        /// ADR-0122 / issue #1014. Returns whether [`type`](paramref) is a
        /// legal pointee for an unmanaged pointer in the supported core subset: a
        /// blittable primitive (`int8`…`int64`, `uint8`…`uint64`,
        /// `nint`/`nuint`, `float32`/`float64`) or another
        /// unmanaged pointer (pointer-to-pointer). Pointers to arbitrary managed
        /// types are out of scope and rejected by the binder.
        /// @param type The candidate pointee type.
        /// @returns `true` when the type is a legal unmanaged pointee.
        func IsLegalPointeeType(type TypeSymbol) bool {
            if type is PointerTypeSymbol {
                return true
            }
            return type == Int8 ||
                type == UInt8 ||
                type == TypeSymbol.Int16 ||
                type == TypeSymbol.UInt16 ||
                type == TypeSymbol.Int32 ||
                type == TypeSymbol.UInt32 ||
                type == TypeSymbol.Int64 ||
                type == TypeSymbol.UInt64 ||
                type == NInt ||
                type == NUInt ||
                type == Float32 ||
                type == Float64 ||
                type == Bool ||
                type == TypeSymbol.Char
        }

        /// Issue #1481: the single canonical structural walk over the
        /// (cref:TypeSymbol) lattice, parameterized by a leaf predicate.
        /// Returns `true` when any (cref:TypeParameterSymbol) reachable
        /// from [`type`](paramref) (directly or nested inside any composite
        /// type-kind that can structurally carry one) satisfies
        /// [`match`](paramref).
        ///
        /// This replaces three previously hand-copied, divergent recursions —
        /// the canonical (cref:ContainsTypeParameter) and two emit-layer
        /// copies (`MethodBodyPlanner.ContainsTypeParameter` and
        /// `StateMachineEmitter.ContainsOuterMethodTypeParameter`) — which had
        /// drifted apart in which kinds they descended into (the emit copies
        /// omitted (cref:MapTypeSymbol) / (cref:FunctionTypeSymbol),
        /// erasing generic iterator element types to the `<object>`
        /// shape). Every composite kind is now handled here in exactly one place;
        /// the public wrappers differ only in their leaf predicate.
        /// @param type The type to inspect (may be `null`).
        /// @param match Leaf predicate applied to each referenced type parameter.
        /// @returns `true` if some referenced type parameter satisfies [`match`](paramref).
        func AnyTypeParameter(type TypeSymbol, match(TypeParameterSymbol) -> bool) bool ->
        AnyTypeParameter(type, match, nil)

        /// The same walk for a caller that also decides about other types. A separate overload keeps the signature of the
        /// public one, which compiled analyzers call.
        /// @param decide The answer for a visited type that replaces the walk into it; `nil` walks on.
        internal func AnyTypeParameter(
            type TypeSymbol,
            match(TypeParameterSymbol) -> bool,
            decide((TypeSymbol) -> bool?)?
        ) bool {
            let originalMatch = match
            var visitedDelegates HashSet[(Definition DelegateTypeSymbol, BoundParameters int32)]? = nil
            let AnyTypeParameter = func(type TypeSymbol, match(TypeParameterSymbol) -> bool) bool {
                if type == nil {
                    return false
                }
                if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    return AnyTypeParameter(nullableUnderlying, match)
                }
                if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                    // ADR-0186 §1: `T!` wraps exactly as `T?` does.
                    return AnyTypeParameter(platformUnderlying, match)
                }
                if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                    return AnyTypeParameter(annotatedBase, match)
                }
                if decide?(type) is {} decided {
                    return decided
                }
                switch type {
                    case tp is TypeParameterSymbol {
                        return match(tp)
                    }
                    case s is SliceTypeSymbol {
                        return AnyTypeParameter(s.ElementType, match)
                    }
                    case a is ArrayTypeSymbol {
                        return AnyTypeParameter(a.ElementType, match)
                    }
                    case a is RectangularArrayTypeSymbol {
                        return AnyTypeParameter(a.ElementType, match)
                    }
                    case pinned is PinnedTypeSymbol {
                        return AnyTypeParameter(pinned.UnderlyingType, match)
                    }
                    case seq is SequenceTypeSymbol {
                        return AnyTypeParameter(seq.ElementType, match)
                    }
                    case aseq is AsyncSequenceTypeSymbol {
                        return AnyTypeParameter(aseq.ElementType, match)
                    }
                    case channel is ChannelTypeSymbol {
                        return AnyTypeParameter(channel.ElementType, match)
                    }
                    case m is MapTypeSymbol {
                        return AnyTypeParameter(m.KeyType, match) || AnyTypeParameter(m.ValueType, match)
                    }
                    case fn is FunctionTypeSymbol {
                        for param in fn.ParameterTypes {
                            if AnyTypeParameter(param, match) {
                                return true
                            }
                        }
                        return AnyTypeParameter(fn.ReturnType, match)
                    }
                    case tup is TupleTypeSymbol {
                        // Issue #813: value-tuple element types must propagate
                        // "contains type parameter" so callers like
                        // `ImportedTypeSymbol.HasTypeParameterArgument` route a
                        // wrapping `IEnumerable[(int32, T)]` through the
                        // type-spec encoder instead of falling back to the
                        // type-erased `IEnumerable<object>` shape.
                        for elem in tup.ElementTypes {
                            if AnyTypeParameter(elem, match) {
                                return true
                            }
                        }
                        return false
                    }
                    case br is ByRefTypeSymbol {
                        return AnyTypeParameter(br.PointeeType, match)
                    }
                    case pointer is PointerTypeSymbol {
                        return AnyTypeParameter(pointer.PointeeType, match)
                    }
                    case functionPointer is FunctionPointerTypeSymbol {
                        for parameterType in functionPointer.ParameterTypes {
                            if AnyTypeParameter(parameterType, match) {
                                return true
                            }
                        }
                        return AnyTypeParameter(functionPointer.ReturnType, match)
                    }
                    case en is EnumSymbol when !en.EnclosingTypeArguments.IsDefaultOrEmpty {
                        for arg in en.EnclosingTypeArguments {
                            if AnyTypeParameter(arg, match) {
                                return true
                            }
                        }
                        return false
                    }
                    case st is StructSymbol when !st.EnclosingTypeArguments.IsDefaultOrEmpty ||
                        !st.TypeArguments.IsDefaultOrEmpty {
                        for arg in GSharp.Core.CodeAnalysis.Binding.Conversion.GetEffectiveStructTypeArguments(st) {
                            if AnyTypeParameter(arg, match) {
                                return true
                            }
                        }
                        return false
                    }
                    case iface is InterfaceSymbol when !iface.EnclosingTypeArguments.IsDefaultOrEmpty ||
                        !iface.TypeArguments.IsDefaultOrEmpty {
                        for arg in GSharp
                            .Core
                            .CodeAnalysis
                            .Binding
                            .Conversion
                            .GetEffectiveInterfaceTypeArguments(iface) {
                            if AnyTypeParameter(arg, match) {
                                return true
                            }
                        }
                        return false
                    }
                    case del is DelegateTypeSymbol {
                        for arg in del.TypeArguments {
                            if AnyTypeParameter(arg, match) {
                                return true
                            }
                        }
                        // Read declaration signatures, never force constructed projection:
                        // wrapper builders can call this query during that same projection.
                        // Bound formal slots are covered by actual arguments above.
                        let definition = del.Definition ?? del
                        let boundParameters = Math.Min(definition.TypeParameters.Length, del.TypeArguments.Length)
                        // An unbound definition can still expose used formal slots.
                        visitedDelegates ??= HashSet[(DelegateTypeSymbol, int32)]()
                        if !visitedDelegates.Add((definition, boundParameters)) {
                            return false
                        }
                        let MatchSignatureParameter = func(parameter TypeParameterSymbol) bool {
                            let index = definition.TypeParameters.IndexOf(parameter)
                            return (index < 0 || index >= boundParameters) && originalMatch(parameter)
                        }
                        for param in definition.Parameters {
                            if AnyTypeParameter(param.Type, MatchSignatureParameter) {
                                return true
                            }
                        }
                        return AnyTypeParameter(definition.ReturnType, MatchSignatureParameter)
                    }
                    case it is ImportedTypeSymbol when !it.TypeArguments.IsDefaultOrEmpty {
                        for arg in it.TypeArguments {
                            if AnyTypeParameter(arg, match) {
                                return true
                            }
                        }
                        return false
                    }
                    case cmt is ConstructedMetadataTypeSymbol {
                        for arg in cmt.TypeArguments {
                            if AnyTypeParameter(arg, match) {
                                return true
                            }
                        }
                        return false
                    }
                    case ma is MetadataArrayTypeSymbol {
                        return AnyTypeParameter(ma.ElementType, match)
                    }
                    case mm is MetadataModifiedTypeSymbol {
                        return AnyTypeParameter(mm.Unmodified, match)
                    }
                    case mfp is MetadataFunctionPointerTypeSymbol {
                        for parameterType in mfp.ParameterTypes {
                            if AnyTypeParameter(parameterType, match) {
                                return true
                            }
                        }
                        return AnyTypeParameter(mfp.ReturnType, match)
                    }
                    default {
                        return false
                    }
                }
            }
            return AnyTypeParameter(type, match)
        }

        /// #313: returns `true` if [`type`](paramref) is, or structurally
        /// contains, an in-scope generic (cref:TypeParameterSymbol) (e.g.
        /// `T`, `T?`, `[]T`, or `List[T]`). Such a type is an
        /// open/partially-constructed generic whose emit form is type-erased to
        /// `System.Object` under the type-erased generic model (ADR-0004).
        /// @param type The type to inspect.
        /// @returns `true` if the type references an in-scope type parameter.
        func ContainsTypeParameter(type TypeSymbol) bool -> AnyTypeParameter(
            type,
            (_ TypeParameterSymbol) -> {
                return true
            }
        )

        /// Returns `true` when [`type`](paramref) contains an unresolved CLR
        /// generic parameter from an uninferred CLR generic type/method
        /// definition, distinct from an already-known in-scope G#
        /// (cref:TypeParameterSymbol).
        internal func ContainsUnresolvedClrGenericParameter(type TypeSymbol?) bool {
            var visited HashSet[TypeSymbol]? = nil
            var visitedClr HashSet[Type]? = nil
            return ContainsUnresolvedClrGenericParameterCore(type, ref visited, ref visitedClr)
        }

        private func ContainsUnresolvedClrGenericParameterCore(
            type TypeSymbol?,
            ref visited HashSet[TypeSymbol]?,
            ref visitedClr HashSet[Type]?
        ) bool {
            if type == nil {
                return false
            }
            CompilerEventSource.Log.Count("types.unresolved-generic-visits")
            let bare = type.StripReferenceNullability(deep: false)
            if bare == nil || bare is TypeParameterSymbol {
                return false
            }
            if bare.TryGetValueNullableUnderlying(out var valueUnderlying) {
                return ContainsUnresolvedClrGenericParameterCore(valueUnderlying, ref visited, ref visitedClr)
            }
            if bare is ByRefTypeSymbol byRef {
                return ContainsUnresolvedClrGenericParameterCore(byRef.PointeeType, ref visited, ref visitedClr)
            }
            if bare is PointerTypeSymbol ptr {
                return ContainsUnresolvedClrGenericParameterCore(ptr.PointeeType, ref visited, ref visitedClr)
            }
            if bare is ImportedTypeSymbol imported && imported.TypeArguments.IsDefaultOrEmpty {
                return ClrTypeContainsGenericParameter(imported.ClrType, ref visitedClr)
            }
            if bare is FunctionPointerTypeSymbol fp {
                let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                visited = seen
                if !seen.Add(bare) {
                    return false
                }
                for p in fp.ParameterTypes {
                    if ContainsUnresolvedClrGenericParameterCore(p, ref visited, ref visitedClr) {
                        return true
                    }
                }
                return ContainsUnresolvedClrGenericParameterCore(fp.ReturnType, ref visited, ref visitedClr)
            }
            let elements = bare.GetElementPositions()
            if !elements.IsDefaultOrEmpty {
                let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                visited = seen
                if !seen.Add(bare) {
                    return false
                }
                for elem in elements {
                    if ContainsUnresolvedClrGenericParameterCore(elem, ref visited, ref visitedClr) {
                        return true
                    }
                }
                return false
            }
            if bare is StructSymbol or InterfaceSymbol or DelegateTypeSymbol {
                return false
            }
            return ClrTypeContainsGenericParameter(bare.ClrType, ref visitedClr)
        }

        private func ClrTypeContainsGenericParameter(clrType Type?, ref visitedClr HashSet[Type]?) bool {
            if clrType == nil {
                return false
            }
            CompilerEventSource.Log.Count("types.clr-generic-parameter-visits")
            if clrType.IsGenericParameter || clrType.IsGenericTypeDefinition {
                return true
            }
            if !clrType.HasElementType && !clrType.IsGenericType && !clrType.IsFunctionPointer {
                return false
            }
            let seen = visitedClr ?? HashSet[Type](ReferenceEqualityComparer.Instance)
            visitedClr = seen
            if !seen.Add(clrType) {
                return false
            }
            if clrType.HasElementType {
                return ClrTypeContainsGenericParameter(clrType.GetElementType(), ref visitedClr)
            }
            if clrType.IsFunctionPointer {
                for p in clrType.GetFunctionPointerParameterTypes() {
                    if ClrTypeContainsGenericParameter(p, ref visitedClr) {
                        return true
                    }
                }
                return ClrTypeContainsGenericParameter(clrType.GetFunctionPointerReturnType(), ref visitedClr)
            }
            if clrType.IsGenericType {
                for arg in clrType.GetGenericArguments() {
                    if ClrTypeContainsGenericParameter(arg, ref visitedClr) {
                        return true
                    }
                }
            }
            return false
        }

        /// Issue #4095: returns `true` when [`type`](paramref)
        /// denotes a CLR unbound generic definition rather than a construction
        /// whose identity depends on an in-scope type parameter.
        /// @remarks Source nested types can be unbound definitions because of generic
        /// containing types even when they declare no parameters themselves
        /// (`Outer[_].Inner`). Constructed symbols are excluded by their
        /// explicit argument vectors before the containing-type chain is checked.
        /// @param type The candidate type.
        /// @returns `true` for a representable unbound generic definition.
        func IsUnboundGenericDefinition(type TypeSymbol) bool {
            if type.ClrType is {IsGenericTypeDefinition: true} {
                return true
            }
            let isUnconstructedSourceType = switch type {
                case structType is StructSymbol: structType.EnclosingTypeArguments.IsDefaultOrEmpty &&
                    structType.TypeArguments.IsDefaultOrEmpty
                case enumType is EnumSymbol: enumType.EnclosingTypeArguments.IsDefaultOrEmpty
                case interfaceType is InterfaceSymbol: interfaceType.EnclosingTypeArguments.IsDefaultOrEmpty &&
                    interfaceType.TypeArguments.IsDefaultOrEmpty
                case delegateType is DelegateTypeSymbol: delegateType.TypeArguments.IsDefaultOrEmpty
                default: false
            }
            if !isUnconstructedSourceType {
                return false
            }
            let declaresTypeParameters = switch type {
                case structType is StructSymbol: !structType.TypeParameters.IsDefaultOrEmpty
                case enumType is EnumSymbol: !enumType.TypeParameters.IsDefaultOrEmpty
                case interfaceType is InterfaceSymbol: !interfaceType.TypeParameters.IsDefaultOrEmpty
                case delegateType is DelegateTypeSymbol: !delegateType.TypeParameters.IsDefaultOrEmpty
                default: false
            }
            return declaresTypeParameters ||
                (type.ContainingType is {} containingType && IsUnboundGenericDefinition(containingType))
        }

        /// ADR-0172: returns `true` when [`type`](paramref)
        /// structurally contains a tuple with declared element names. Named
        /// tuples share their CLR backing with the unnamed shape, so CLR-driven
        /// re-derivation (member projection, imported-call return mapping) erases
        /// the names; gates that decide between "keep the symbolic projection"
        /// and "fall back to the CLR shape" must treat named-tuple content like
        /// symbolically-required content.
        /// @param type The type to inspect.
        /// @returns `true` when any tuple position declares a name.
        func ContainsNamedTupleElements(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                return ContainsNamedTupleElements(nullableUnderlying)
            }
            return switch type {
                case tuple is TupleTypeSymbol: tuple.HasNames || tuple.ElementTypes.Any(ContainsNamedTupleElements)
                case array is ArrayTypeSymbol: ContainsNamedTupleElements(array.ElementType)
                case slice is SliceTypeSymbol: ContainsNamedTupleElements(slice.ElementType)
                case rectangular is RectangularArrayTypeSymbol: ContainsNamedTupleElements(rectangular.ElementType)
                case map_ is MapTypeSymbol: ContainsNamedTupleElements(map_.KeyType) ||
                    ContainsNamedTupleElements(map_.ValueType)
                case sequence_ is SequenceTypeSymbol: ContainsNamedTupleElements(sequence_.ElementType)
                case asyncSequence is AsyncSequenceTypeSymbol: ContainsNamedTupleElements(asyncSequence.ElementType)
                case channel is ChannelTypeSymbol: ContainsNamedTupleElements(channel.ElementType)
                case byRef is ByRefTypeSymbol: ContainsNamedTupleElements(byRef.PointeeType)
                case function is FunctionTypeSymbol: function.ParameterTypes.Any(ContainsNamedTupleElements) ||
                    ContainsNamedTupleElements(function.ReturnType)
                case ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}} imported: imported.TypeArguments.Any(
                    ContainsNamedTupleElements
                )
                default: false
            }
        }

        /// Tests for source tuple identity, including unnamed tuples inside generic arguments.
        /// @param type The type to inspect.
        /// @returns Whether CLR reconstruction would discard a source tuple symbol.
        internal func ContainsTupleType(type TypeSymbol?) bool {
            var visits = 0
            var visited HashSet[TypeSymbol]? = nil
            return ContainsTupleTypeCore(type, &visits, &visited)
        }

        private func ContainsTupleTypeCore(type TypeSymbol?, ref visits int32, ref visited HashSet[TypeSymbol]?) bool {
            if type is TupleTypeSymbol {
                return true
            }
            if type == nil {
                return false
            }
            if visited != nil && !visited.Add(type) {
                return false
            }
            visits++
            if visited == nil && visits > 16 {
                let set = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                set.Add(type)
                visited = set
            }
            for inner in GetWrappedTypes(type) {
                if ContainsTupleTypeCore(inner, &visits, &visited) {
                    return true
                }
            }
            return false
        }

        /// Issue #3962: returns `true` when [`type`](paramref)
        /// structurally contains a fixed-length array `[N]T`.
        ///
        /// `[N]T` is the one G# type whose CLR projection is LOSSY. An
        /// (cref:ArrayTypeSymbol) is backed by the plain SZ-array
        /// `T[]` — the very same (cref:Type) as the slice `[]T`
        /// and as an array of every other length — so the declared length lives
        /// ONLY in the symbol. Every other structural wrapper's CLR type is
        /// injective: a channel's direction selects a different BCL type, a
        /// rectangular array's rank is part of its (cref:Type), and
        /// `seq[T]` / `map[K,V]` / `T?` / `T&` / `T*`
        /// each map to a distinct shape.
        ///
        /// Gates that decide between "keep the symbolic projection" and
        /// "fall back to the CLR shape" must therefore treat a fixed array like
        /// symbolically-required content — exactly as
        /// (cref:ContainsNamedTupleElements) does for a named tuple, and
        /// for the same reason. Without that, `List[[3]int32]` and
        /// `List[[4]int32]` both bind to the one cached symbol for
        /// `List<System.Int32[]>` and become the same type.
        /// @param type The type to inspect.
        /// @returns `true` when a fixed-length array appears at any depth.
        func ContainsFixedLengthArray(type TypeSymbol?) bool {
            if type is ArrayTypeSymbol {
                return true
            }
            if type == nil {
                return false
            }
            for inner in GetWrappedTypes(type) {
                if ContainsFixedLengthArray(inner) {
                    return true
                }
            }
            return false
        }

        /// Issue #4024: returns `true` when [`type`](paramref)
        /// structurally contains EITHER G#-native array spelling — a fixed-length
        /// `[N]T` or a slice `[]T`.
        ///
        /// This is the RETENTION predicate, and it is deliberately wider than
        /// (cref:ContainsFixedLengthArray), which stays the COMPARISON
        /// predicate. The one SZ-array CLR type `T[]` backs `[]T` and
        /// `[N]T` at every length alike, so a generic type argument written in
        /// either spelling projects onto the same closed CLR shape. #3962 retained
        /// only `[N]T`, which made `List[[3]int32]` and
        /// `List[[4]int32]` distinct but left `List[[]int32]` carrying no
        /// symbolic argument at all — and a constructed generic with an EMPTY
        /// symbolic argument vector is exactly what a metadata-recovered
        /// `List<int[]>` looks like, so
        /// (cref:ContainsMetadataRecoveredArray) correctly declared the
        /// shape unknowable and kept the lenient CLR comparison. Retaining the
        /// slice is therefore not an optimisation: it is the only thing that makes
        /// a source-spelled `[]T` argument DISTINGUISHABLE from a reflected
        /// one, and so comparable against a retained `[N]T` at all.
        ///
        /// Retention alone is a representation change, not a rule change. A
        /// (cref:SliceTypeSymbol) has a real, non-null
        /// (cref:TypeSymbol.ClrType) and satisfies neither
        /// (cref:RequiresSymbolicProjection) nor the nested-generic or
        /// named-tuple arms of
        /// `ImportedTypeSymbol.HasSubstitutableTypeArgument`, so that property
        /// stays `false` for `List[[]T]`, so the member
        /// projection sites that CONSULT it — parameters, indexers, iteration —
        /// are untouched, exactly as they were for `List[[N]T]` after #3962.
        /// A method RETURN is the exception, and is the one place retention is
        /// observable beyond type identity: `GetClrMethodReturnTypeSymbol`
        /// projects on a nonempty symbolic vector without consulting that
        /// property, so `Stack[[]T]().Pop()` surfaces the retained
        /// `[]T`. Deliberate and pinned; see
        /// `Issue4024SliceTypeArgumentRetentionTests`.
        /// @param type The type to inspect.
        /// @returns `true` when a slice or fixed-length array appears at any depth.
        func ContainsSourceArrayShape(type TypeSymbol?) bool {
            if (type is ArrayTypeSymbol or SliceTypeSymbol) {
                return true
            }
            if type == nil {
                return false
            }
            for inner in GetWrappedTypes(type) {
                if ContainsSourceArrayShape(inner) {
                    return true
                }
            }
            return false
        }

        /// Issue #3962: returns `true` when [`type`](paramref)
        /// structurally contains an array that came back through REFLECTION —
        /// an (cref:ImportedTypeSymbol) whose (cref:TypeSymbol.ClrType)
        /// is an array — rather than as a G#-native `[N]T`/`[]T` symbol.
        ///
        /// Such an array's length is not merely unread but GONE: metadata
        /// records only `T[]`, so no downstream comparison can reconstruct
        /// whether the author wrote `[3]T`, `[4]T` or `[]T`. A
        /// comparison with such a side must therefore stay LENIENT rather than
        /// reject on information neither side has — the same line
        /// `Conversion.AreSameRuntimeChannelElement` draws for a
        /// metadata-recovered channel element.
        /// @param type The type to inspect.
        /// @returns `true` when a reflection-recovered array appears at any depth.
        func ContainsMetadataRecoveredArray(type TypeSymbol?) bool {
            let ClrTypeContainsArray = func(clr Type?) bool {
                if clr == nil {
                    return false
                }
                if clr.IsArray {
                    return true
                }
                var arguments []Type
                try {
                    if !clr.IsGenericType || clr.IsGenericTypeDefinition {
                        return false
                    }
                    arguments = clr.GetGenericArguments()
                } catch (NotSupportedException) {
                    // A TypeBuilder instantiation cannot be reflected over mid-emit.
                    return false
                }
                for argument in arguments {
                    if ClrTypeContainsArray(argument) {
                        return true
                    }
                }
                return false
            }
            if type is ImportedTypeSymbol imported {
                if imported.ClrType is {IsArray: true} {
                    return true
                }
                // A CONSTRUCTED generic recovered from metadata carries no
                // symbolic type-argument vector at all, so
                // <see cref="GetWrappedTypes"/> yields nothing for it and a nested
                // array would be missed — `List<List<int[]>>` is exactly as
                // length-less as the bare `int[]` one level up, and must be treated
                // the same way. Its CLR arguments are the only description it has,
                // so read those.
                if imported.TypeArguments.IsDefaultOrEmpty && ClrTypeContainsArray(imported.ClrType) {
                    return true
                }
            }
            if type == nil {
                return false
            }
            for inner in GetWrappedTypes(type) {
                if ContainsMetadataRecoveredArray(inner) {
                    return true
                }
            }
            return false
        }

        /// Issue #810 / #1481: returns `true` when
        /// [`type`](paramref) structurally references any of the supplied
        /// [`outerMethodTypeParameters`](paramref). Used by the iterator
        /// state-machine emitter to decide whether the `GetEnumerator` return
        /// and the SM's `IEnumerable<…>` / `IEnumerator<…>`
        /// interface rows need a symbolic (TypeSpec-encoded) strongly-typed shape
        /// rather than the CLR-erased `<object>` form. Shares the single
        /// (cref:AnyTypeParameter) walker with
        /// (cref:ContainsTypeParameter); only the leaf predicate differs.
        /// @param type The type to inspect.
        /// @param outerMethodTypeParameters The outer method's in-scope type parameters.
        /// @returns `true` if the type references one of the outer-method type parameters.
        func ContainsOuterMethodTypeParameter(
            type TypeSymbol,
            outerMethodTypeParameters ImmutableArray[TypeParameterSymbol]
        ) bool {
            if outerMethodTypeParameters.IsDefaultOrEmpty {
                return false
            }
            return AnyTypeParameter(
                type,
                (parameter TypeParameterSymbol) -> {
                    return outerMethodTypeParameters.Contains(parameter)
                }
            )
        }

        /// Issue #1477: collects, in stable first-seen order, every distinct
        /// (cref:TypeParameterSymbol) structurally referenced by
        /// [`type`](paramref) — recursing through nullable / slice / array /
        /// map / function / tuple wrappers and the type arguments of constructed
        /// user ((cref:StructSymbol) / (cref:InterfaceSymbol) /
        /// (cref:DelegateTypeSymbol)) and imported generic types. Used by
        /// the closure / capture-box emitter to discover which enclosing type
        /// parameters a synthesized display class must be made generic over.
        /// @param type The type to inspect (may be `null`).
        /// @param sink The ordered set to add referenced type parameters to.
        func CollectReferencedTypeParameters(
            type TypeSymbol?,
            sink List[TypeParameterSymbol]
        ) -> CollectReferencedTypeParameters(type, sink, nil)

        /// Issue #903: returns `true` when [`type`](paramref) is, or
        /// structurally contains, a user-defined type declared in the
        /// <em>current compilation</em> that has no CLR backing yet (its
        /// (cref:ClrType) is `null` because the type is
        /// still being compiled) — a (cref:StructSymbol) (struct or class),
        /// (cref:EnumSymbol), (cref:InterfaceSymbol), or
        /// (cref:DelegateTypeSymbol).
        ///
        /// Such a type is erased to `System.Object` (or its CLR ride-through)
        /// during reflection-based overload resolution, which loses its symbolic
        /// identity. This predicate is the same-compilation sibling of
        /// (cref:ContainsTypeParameter): it lets the binder recognise when a
        /// symbolic projection (recovered from a receiver's
        /// (cref:ImportedTypeSymbol.TypeArguments)) carries information the
        /// type-erased closed CLR shape cannot represent, so the projection must be
        /// surfaced instead of the erased reflection result. This is what makes
        /// `List[Check].Single((c) -> c.Id == "x")` and
        /// `List[Check].Select((c) -> c.Id)` recover the real
        /// `Check` element type for both the lambda parameter and the call's
        /// return type.
        ///
        /// In-scope generic (cref:TypeParameterSymbol)s (already covered by
        /// (cref:ContainsTypeParameter)) are intentionally excluded here.
        /// @param type The type to inspect.
        /// @returns `true` if the type references a same-compilation user type without CLR backing.
        func ContainsSameCompilationUserType(type TypeSymbol) bool {
            switch type {
                case nil, TypeParameterSymbol {
                    return false
                }
                case StructSymbol, EnumSymbol, InterfaceSymbol, DelegateTypeSymbol {
                    return type.ClrType == nil
                }
            }
            // Issue #1790: every other kind is a wrapper/constructed type — recurse
            // through its immediate inner type(s) via the single canonical
            // enumerator below instead of hand-copying a per-wrapper switch here.
            // This is what previously let Sequence/AsyncSequence/Channel/ByRef/
            // Pointer (whose CLR shape collapses to null when their element/
            // pointee is a same-compilation user type) fall through to the
            // "default: false" arm and alias across compilations (see
            // <see cref="FunctionTypeSymbol.AppendIdentityKey"/>).
            for inner in GetWrappedTypes(type) {
                if ContainsSameCompilationUserType(inner) {
                    return true
                }
            }
            return false
        }

        /// Issue #2498: returns `true` when [`type`](paramref) carries a
        /// nullable-reference annotation at any structural position. Unlike CLR
        /// `Nullable<T>`, reference nullability has no distinct runtime
        /// (cref:Type) shape, so reflection-only generic substitution cannot
        /// reproduce it after inference.
        /// @param type The type to inspect.
        /// @returns `true` when a nullable-reference wrapper is present.
        func ContainsReferenceNullableAnnotation(type TypeSymbol) bool {
            if type.ReferenceNullability == ReferenceNullabilityKind.Platform {
                // ADR-0186 §1: `T!` is reference-nullability information with no
                // distinct runtime `Type`, which is exactly the property this
                // predicate tests for. A gate that answered `false` here would let
                // reflection-only substitution re-derive `string` from a
                // `string!`, silently erasing the platform-ness.
                return true
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                if !type.IsValueTypeNullable {
                    return true
                }
                return ContainsReferenceNullableAnnotation(nullableUnderlying)
            }
            for inner in GetWrappedTypes(type) {
                if ContainsReferenceNullableAnnotation(inner) {
                    return true
                }
            }
            return false
        }

        /// Returns whether a type contains the open `nil`-literal type.
        /// @param type The type to inspect.
        /// @returns `true` when [`type`](paramref) contains (cref:Null).
        func ContainsNullLiteralType(type TypeSymbol) bool {
            if type == Null {
                return true
            }
            for inner in GetWrappedTypes(type) {
                if ContainsNullLiteralType(inner) {
                    return true
                }
            }
            return false
        }

        /// Returns whether a type structurally contains a non-emittable `never` slot.
        /// @param type The type to inspect.
        /// @returns `true` when any wrapped type is (cref:Never).
        internal func ContainsNeverType(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            if type == Never {
                return true
            }
            for inner in GetWrappedTypes(type) {
                if ContainsNeverType(inner) {
                    return true
                }
            }
            return false
        }

        /// Replaces any `never` function return slot in [`type`](paramref) with `void`.
        /// @param type The inferred type to materialize.
        /// @returns The type with targetless `never` function returns materialized as `void`.
        internal func MaterializeNeverFunctionReturns(type TypeSymbol) TypeSymbol {
            if !ContainsNeverType(type) {
                return type
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                let underlying = MaterializeNeverFunctionReturns(nullableUnderlying)
                return if !object.ReferenceEquals(underlying, nullableUnderlying) {
                    cast[TypeSymbol](NullableTypeSymbol.Get(underlying))
                } else {
                    type
                }
            }
            if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                let underlying = MaterializeNeverFunctionReturns(platformUnderlying)
                return if !object.ReferenceEquals(underlying, platformUnderlying) {
                    PlatformTypeSymbol.Get(underlying)
                } else {
                    type
                }
            }
            switch type {
                case fn is FunctionTypeSymbol {
                    let materializedReturn = if fn.ReturnType == Never {
                        Void
                    } else {
                        MaterializeNeverFunctionReturns(fn.ReturnType)
                    }
                    var changed = !object.ReferenceEquals(materializedReturn, fn.ReturnType)
                    let parameters = ImmutableArray.CreateBuilder[TypeSymbol](fn.ParameterTypes.Length)
                    for parameter in fn.ParameterTypes {
                        let materializedParameter = MaterializeNeverFunctionReturns(parameter)
                        changed |= !object.ReferenceEquals(materializedParameter, parameter)
                        parameters.Add(materializedParameter)
                    }
                    return if changed {
                        cast[TypeSymbol](fn.WithSignature(parameters.MoveToImmutable(), materializedReturn))
                    } else {
                        type
                    }
                }
                case tuple is TupleTypeSymbol {
                    var changed = false
                    let elements = ImmutableArray.CreateBuilder[TypeSymbol](tuple.ElementTypes.Length)
                    for element in tuple.ElementTypes {
                        let materializedElement = MaterializeNeverFunctionReturns(element)
                        changed |= !object.ReferenceEquals(materializedElement, element)
                        elements.Add(materializedElement)
                    }
                    return if changed {
                        cast[TypeSymbol](TupleTypeSymbol.Get(elements.MoveToImmutable(), tuple.ElementNames))
                    } else {
                        type
                    }
                }
                case slice is SliceTypeSymbol {
                    let element = MaterializeNeverFunctionReturns(slice.ElementType)
                    return if !object.ReferenceEquals(element, slice.ElementType) {
                        cast[TypeSymbol](SliceTypeSymbol.Get(element))
                    } else {
                        type
                    }
                }
                case array is ArrayTypeSymbol {
                    let element = MaterializeNeverFunctionReturns(array.ElementType)
                    return if !object.ReferenceEquals(element, array.ElementType) {
                        cast[TypeSymbol](ArrayTypeSymbol.Get(element, array.Length))
                    } else {
                        type
                    }
                }
                case rectangular is RectangularArrayTypeSymbol {
                    let element = MaterializeNeverFunctionReturns(rectangular.ElementType)
                    return if !object.ReferenceEquals(element, rectangular.ElementType) {
                        cast[TypeSymbol](RectangularArrayTypeSymbol.Get(element, rectangular.Rank))
                    } else {
                        type
                    }
                }
                default {
                    return type
                }
            }
        }

        /// Compares runtime type identity while ignoring nullable-reference
        /// annotations, which are metadata-only and do not change a CLR signature.
        /// Nullable value types and every other structural distinction remain
        /// significant.
        /// @param left The first type.
        /// @param right The second type.
        /// @returns `true` when the runtime signatures are equivalent.
        func AreRuntimeEquivalentIgnoringReferenceNullability(left TypeSymbol?, right TypeSymbol?) bool {
            var left = left
            var right = right
            let AreSameConstructedUserTypeCore = func(
                leftDefinition TypeSymbol,
                leftArguments ImmutableArray[TypeSymbol],
                rightDefinition TypeSymbol,
                rightArguments ImmutableArray[TypeSymbol]
            ) bool {
                if (
                    !object.ReferenceEquals(leftDefinition, rightDefinition) &&
                        !(
                            leftDefinition.ClrType != nil &&
                                rightDefinition.ClrType != nil &&
                                TypeIdentityComparer.Instance.Equals(leftDefinition.ClrType, rightDefinition.ClrType)
                        )
                ) ||
                    leftArguments.Length != rightArguments.Length {
                    return false
                }
                for var i = 0; i < leftArguments.Length; i++ {
                    if !AreRuntimeEquivalentIgnoringReferenceNullability(leftArguments[i], rightArguments[i]) {
                        return false
                    }
                }
                return true
            }
            left = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left)
            right = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right)
            if object.ReferenceEquals(left, right) {
                return true
            }
            if left == nil || right == nil {
                return false
            }
            if (left is FunctionTypeSymbol && MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(right, out _)) ||
                (right is FunctionTypeSymbol && MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(left, out _)) {
                return false
            }
            if left is FunctionPointerTypeSymbol || right is FunctionPointerTypeSymbol {
                return left is FunctionPointerTypeSymbol leftPointer &&
                    right is FunctionPointerTypeSymbol rightPointer &&
                    leftPointer.SignatureEquals(rightPointer, AreRuntimeEquivalentIgnoringReferenceNullability)
            }
            let leftIsSequence = SequenceTypeSymbol.TryGetEnumerableInterfaceShape(
                left,
                out var leftSequenceDefinition,
                out var leftSequenceElement
            )
            let rightIsSequence = SequenceTypeSymbol.TryGetEnumerableInterfaceShape(
                right,
                out var rightSequenceDefinition,
                out var rightSequenceElement
            )
            if leftIsSequence || rightIsSequence {
                return leftIsSequence &&
                    rightIsSequence &&
                    ClrTypeUtilities.AreSame(leftSequenceDefinition, rightSequenceDefinition) &&
                    AreRuntimeEquivalentIgnoringReferenceNullability(leftSequenceElement, rightSequenceElement)
            }
            let leftIsMap = MapTypeSymbol.TryGetMapShape(left, out var leftKeyType, out var leftValueType)
            let rightIsMap = MapTypeSymbol.TryGetMapShape(right, out var rightKeyType, out var rightValueType)
            if leftIsMap || rightIsMap {
                return leftIsMap &&
                    rightIsMap &&
                    AreRuntimeEquivalentIgnoringReferenceNullability(leftKeyType, rightKeyType) &&
                    AreRuntimeEquivalentIgnoringReferenceNullability(leftValueType, rightValueType)
            }
            let TryGetNullableShape = func(symbol TypeSymbol, out underlying TypeSymbol?) bool {
                if symbol.TryGetStatedNullableUnderlying(out var stated) {
                    underlying = stated
                    return true
                }
                if symbol is ConstructedMetadataTypeSymbol con &&
                    con.TypeArguments.Length == 1 &&
                    con
                        .Definition
                        .Module
                        .Set
                        .IsWellKnown(con.Definition.Module, con.Definition.Handle, SpecialType.Nullable) {
                    underlying = con.TypeArguments[0]
                    return true
                }
                underlying = nil
                return false
            }
            let leftIsNullable = TryGetNullableShape(left, out var leftUnderlying)
            let rightIsNullable = TryGetNullableShape(right, out var rightUnderlying)
            if leftIsNullable || rightIsNullable {
                return leftIsNullable &&
                    rightIsNullable &&
                    AreRuntimeEquivalentIgnoringReferenceNullability(leftUnderlying, rightUnderlying)
            }
            if (left is TupleTypeSymbol || right is TupleTypeSymbol) &&
                TupleTypeSymbol.TryGetTupleShape(left, out var leftTupleElements) &&
                TupleTypeSymbol.TryGetTupleShape(right, out var rightTupleElements) {
                if leftTupleElements.Length != rightTupleElements.Length {
                    return false
                }
                for var i = 0; i < leftTupleElements.Length; i++ {
                    if !AreRuntimeEquivalentIgnoringReferenceNullability(leftTupleElements[i], rightTupleElements[i]) {
                        return false
                    }
                }
                return true
            }
            // Compare the complete CLR identity, including nested arguments' assemblies.
            // Compare semantic arguments too: CLR erasure must not collapse distinct constructions.
            if (left is StructSymbol{ClrType: not nil} && right is ImportedTypeSymbol) ||
                (right is StructSymbol{ClrType: not nil} && left is ImportedTypeSymbol) {
                return AreSameConstructedUserTypeCore(
                    left,
                    left.ConstructedTypeArguments,
                    right,
                    right.ConstructedTypeArguments
                )
            }
            if left is StructSymbol leftStruct && right is StructSymbol rightStruct {
                return AreSameConstructedUserTypeCore(
                    leftStruct.Definition ?? leftStruct,
                    Conversion.GetEffectiveStructTypeArguments(leftStruct),
                    rightStruct.Definition ?? rightStruct,
                    Conversion.GetEffectiveStructTypeArguments(rightStruct)
                )
            }
            if left is EnumSymbol leftEnum && right is EnumSymbol rightEnum {
                return AreSameConstructedUserTypeCore(
                    leftEnum.Definition ?? leftEnum,
                    leftEnum.EnclosingTypeArguments,
                    rightEnum.Definition ?? rightEnum,
                    rightEnum.EnclosingTypeArguments
                )
            }
            if left is InterfaceSymbol leftInterface && right is InterfaceSymbol rightInterface {
                return AreSameConstructedUserTypeCore(
                    leftInterface.Definition ?? leftInterface,
                    Conversion.GetEffectiveInterfaceTypeArguments(leftInterface),
                    rightInterface.Definition ?? rightInterface,
                    Conversion.GetEffectiveInterfaceTypeArguments(rightInterface)
                )
            }
            if left is DelegateTypeSymbol leftDelegate && right is DelegateTypeSymbol rightDelegate {
                return AreSameConstructedUserTypeCore(
                    leftDelegate.Definition ?? leftDelegate,
                    leftDelegate.TypeArguments,
                    rightDelegate.Definition ?? rightDelegate,
                    rightDelegate.TypeArguments
                )
            }
            let leftIsNonSzRankOne = DeclarationBinder.TryGetRankOneNonSzArrayElementType(
                left,
                out var leftNonSzElement
            )
            let rightIsNonSzRankOne = DeclarationBinder.TryGetRankOneNonSzArrayElementType(
                right,
                out var rightNonSzElement
            )
            if leftIsNonSzRankOne || rightIsNonSzRankOne {
                return leftIsNonSzRankOne &&
                    rightIsNonSzRankOne &&
                    AreRuntimeEquivalentIgnoringReferenceNullability(leftNonSzElement, rightNonSzElement)
            }
            if left is MetadataTypeSymbol leftMeta && right is MetadataTypeSymbol rightMeta {
                return MetadataTypeSymbolQueries.AreSameDefinition(leftMeta, rightMeta)
            }
            if left is MetadataTypeSymbol leftBuiltInMeta {
                let leftSpecial = MetadataTypeSubstitution.TryGetSpecialType(
                    leftBuiltInMeta.Module.Set,
                    leftBuiltInMeta
                )
                if leftSpecial != SpecialType.None &&
                    leftSpecial == MetadataTypeSubstitution.TryGetBuiltInSpecialType(right) {
                    return true
                }
            }
            if right is MetadataTypeSymbol rightBuiltInMeta {
                let rightSpecial = MetadataTypeSubstitution.TryGetSpecialType(
                    rightBuiltInMeta.Module.Set,
                    rightBuiltInMeta
                )
                if rightSpecial != SpecialType.None &&
                    rightSpecial == MetadataTypeSubstitution.TryGetBuiltInSpecialType(left) {
                    return true
                }
            }
            if left is ConstructedMetadataTypeSymbol leftCon && right is ConstructedMetadataTypeSymbol rightCon {
                return MetadataTypeSymbolQueries.AreSameDefinition(leftCon.Definition, rightCon.Definition) &&
                    leftCon.TypeArguments.Length == rightCon.TypeArguments.Length &&
                    leftCon
                        .TypeArguments
                        .Zip(rightCon.TypeArguments)
                        .All(
                            (
                                pair(First TypeSymbol, Second TypeSymbol)
                            ) -> AreRuntimeEquivalentIgnoringReferenceNullability(pair.First, pair.Second)
                        )
            }
            if left is MetadataArrayTypeSymbol leftMetaArr && right is MetadataArrayTypeSymbol rightMetaArr {
                return leftMetaArr.IsVector == rightMetaArr.IsVector &&
                    AreRuntimeEquivalentIgnoringReferenceNullability(leftMetaArr.ElementType, rightMetaArr.ElementType)
            }
            if left is MetadataFunctionPointerTypeSymbol leftMetaFp &&
                right is MetadataFunctionPointerTypeSymbol rightMetaFp {
                if leftMetaFp.Header.RawValue != rightMetaFp.Header.RawValue ||
                    leftMetaFp.RequiredParameterCount != rightMetaFp.RequiredParameterCount ||
                    leftMetaFp.ParameterTypes.Length != rightMetaFp.ParameterTypes.Length {
                    return false
                }
                let leftConvs = leftMetaFp.UnmanagedConventions
                let rightConvs = rightMetaFp.UnmanagedConventions
                if leftConvs.Length != rightConvs.Length {
                    return false
                }
                for var i = 0; i < leftConvs.Length; i++ {
                    if !AreRuntimeEquivalentIgnoringReferenceNullability(leftConvs[i], rightConvs[i]) {
                        return false
                    }
                }
                return AreRuntimeEquivalentIgnoringReferenceNullability(
                    leftMetaFp.ReturnType,
                    rightMetaFp.ReturnType
                ) &&
                    leftMetaFp
                        .ParameterTypes
                        .Zip(rightMetaFp.ParameterTypes)
                        .All(
                            (
                                pair(First TypeSymbol, Second TypeSymbol)
                            ) -> AreRuntimeEquivalentIgnoringReferenceNullability(pair.First, pair.Second)
                        )
            }
            if left is ImportedTypeSymbol{OpenDefinition: not nil} leftImported &&
                !leftImported.TypeArguments.IsDefaultOrEmpty &&
                right is ImportedTypeSymbol{OpenDefinition: not nil} rightImported &&
                !rightImported.TypeArguments.IsDefaultOrEmpty {
                return ClrTypeUtilities.AreSame(leftImported.OpenDefinition, rightImported.OpenDefinition) &&
                    leftImported.TypeArguments.Length == rightImported.TypeArguments.Length &&
                    leftImported
                        .TypeArguments
                        .Zip(rightImported.TypeArguments)
                        .All(
                            (
                                pair(First TypeSymbol, Second TypeSymbol)
                            ) -> AreRuntimeEquivalentIgnoringReferenceNullability(pair.First, pair.Second)
                        )
            }
            // Issue #6395: `List[string]` binds to the closed metadata type, which has
            // no symbolic type arguments, and `List[string?]` binds to a symbolic
            // construction of the same definition. The two differ only in the
            // annotations that the CLR type erases. When the symbolic side has no
            // type parameter, same-compilation user type, function pointer or
            // optional contract, its arguments are matched against the closed CLR
            // arguments (see (cref:MatchesClosedClrType)): reference `?` erases and
            // a value-type `T?` must be `Nullable<T>`.
            if left is ImportedTypeSymbol leftMixed &&
                right is ImportedTypeSymbol rightMixed &&
                leftMixed.TypeArguments.IsDefaultOrEmpty != rightMixed.TypeArguments.IsDefaultOrEmpty {
                let closed = if leftMixed.TypeArguments.IsDefaultOrEmpty { leftMixed } else { rightMixed }
                let symbolic = if leftMixed.TypeArguments.IsDefaultOrEmpty { rightMixed } else { leftMixed }
                return closed.ClrType is {} closedClr &&
                    closedClr.IsConstructedGenericType &&
                    !closedClr.ContainsGenericParameters &&
                    !ContainsTypeParameter(symbolic) &&
                    !ContainsSameCompilationUserType(symbolic) &&
                    !ContainsFunctionPointer(symbolic) &&
                    !FunctionTypeSymbol.ContainsOptionalContract(symbolic) &&
                    MatchesClosedClrType(symbolic, closedClr)
            }
            if left is ImportedTypeSymbol &&
                right is ImportedTypeSymbol &&
                left.ClrType != nil &&
                right.ClrType != nil &&
                (
                    ManagedReferenceTypes.IsDefinition(left.ClrType, out _) ||
                        NativeSliceTypes.IsDefinition(left.ClrType, out _)
                ) &&
                !RequiresSymbolicProjection(left) &&
                !RequiresSymbolicProjection(right) {
                return ClrTypeUtilities.AreSame(left.ClrType, right.ClrType)
            }
            if left.GetType() != right.GetType() {
                return MemberLookup.IsNaturalStructuralDelegateTarget(left, right) ||
                    MemberLookup.IsNaturalStructuralDelegateTarget(right, left)
            }
            if left is ChannelTypeSymbol leftChannel &&
                right is ChannelTypeSymbol rightChannel &&
                leftChannel.Direction != rightChannel.Direction {
                return false
            }
            if left is ArrayTypeSymbol leftArray &&
                right is ArrayTypeSymbol rightArray &&
                leftArray.Length != rightArray.Length {
                return false
            }
            if left is RectangularArrayTypeSymbol leftRectangular &&
                right is RectangularArrayTypeSymbol rightRectangular &&
                leftRectangular.Rank != rightRectangular.Rank {
                return false
            }
            if left is FunctionTypeSymbol leftFunction &&
                right is FunctionTypeSymbol rightFunction &&
                !leftFunction.IsVariadic.SequenceEqual(rightFunction.IsVariadic) {
                return false
            }
            let leftParts = GetWrappedTypes(left).ToArray()
            let rightParts = GetWrappedTypes(right).ToArray()
            if leftParts.Length > 0 || rightParts.Length > 0 {
                if leftParts.Length != rightParts.Length ||
                    (
                        left.ClrType != nil &&
                            right.ClrType != nil &&
                            !ClrTypeUtilities.AreSame(left.ClrType, right.ClrType)
                    ) {
                    return false
                }
                for var i = 0; i < leftParts.Length; i++ {
                    if !AreRuntimeEquivalentIgnoringReferenceNullability(leftParts[i], rightParts[i]) {
                        return false
                    }
                }
                return true
            }
            return left.ClrType != nil && right.ClrType != nil && ClrTypeUtilities.AreSame(left.ClrType, right.ClrType)
        }

        /// Returns `true` when [`clr`](paramref) is exactly the CLR type of
        /// [`symbolic`](paramref), position by position (issue #6395). One structural
        /// rule covers every shape:
        /// - Platform and reference-nullability wrappers erase, so they are removed first
        ///   (see (cref:StripToBareShape)).
        /// - A value-type `T?` must be `Nullable<T>`, because a symbolic CLR type can erase
        ///   a substituted `T?` to `T` while G# keeps `int32?` and `int32` distinct.
        /// - A tuple matches its `System.ValueTuple` arguments, through the `TRest` chain
        ///   past seven elements.
        /// - A shape with component types (see (cref:GetClrComponentTypes)) must have the
        ///   same CLR form as [`clr`](paramref): the same generic definition, or the same
        ///   array, by-ref or pointer kind and rank. Its components are then matched
        ///   against the CLR arguments or element, so no component is judged by a CLR
        ///   type that may have erased it.
        /// - A leaf matches by its own CLR type.
        /// @param symbolicType The symbolic type.
        /// @param clr The closed CLR type.
        /// @returns `true` when the two describe one runtime type.
        private func MatchesClosedClrType(symbolicType TypeSymbol, clr Type) bool {
            let symbolic = symbolicType.StripReferenceNullability(deep: false)
            if symbolic.TryGetValueNullableUnderlying(out var underlying) {
                return clr.IsConstructedGenericType &&
                    string.Equals(
                        clr.GetGenericTypeDefinition().FullName,
                        "System.Nullable`1",
                        StringComparison.Ordinal
                    ) &&
                    MatchesClosedClrType(underlying, clr.GetGenericArguments()[0])
            }
            if symbolic is TupleTypeSymbol tuple {
                return MatchClosedClrTuple(tuple.ElementTypes, 0, clr)
            }
            let components = GetClrComponentTypes(symbolic)
            if components.IsEmpty {
                return symbolic.ClrType is {} leafClr && ClrTypeUtilities.AreSame(clr, leafClr)
            }
            if clr.IsConstructedGenericType {
                let definition = if symbolic is ImportedTypeSymbol{OpenDefinition: {} openDefinition} {
                    openDefinition
                } else if symbolic.ClrType is {IsConstructedGenericType: true} shapeClr {
                    shapeClr.GetGenericTypeDefinition()
                } else {
                    nil
                }
                return definition != nil &&
                    ClrTypeUtilities.AreSame(definition, clr.GetGenericTypeDefinition()) &&
                    MatchClosedClrArguments(components, clr.GetGenericArguments())
            }
            if clr.HasElementType && components.Length == 1 && symbolic.ClrType is {HasElementType: true} shape {
                return clr.IsArray == shape.IsArray &&
                    clr.IsSZArray == shape.IsSZArray &&
                    clr.IsByRef == shape.IsByRef &&
                    clr.IsPointer == shape.IsPointer &&
                    (!clr.IsArray || clr.GetArrayRank() == shape.GetArrayRank()) &&
                    MatchesClosedClrType(components[0], clr.GetElementType()!!)
            }
            return false
        }

        /// The component types of [`type`](paramref) in the order of its CLR generic
        /// arguments or element (issue #6395): (cref:GetWrappedTypes), without the `void`
        /// return of a function type, which `System.Action` does not carry.
        /// @param type A shape with its wrappers removed.
        /// @returns The component types.
        private func GetClrComponentTypes(type TypeSymbol) ImmutableArray[TypeSymbol] {
            if type is FunctionTypeSymbol function && FunctionTypeSymbol.IsVoidReturn(function.ReturnType) {
                return function.ParameterTypes
            }
            return GetWrappedTypes(type).ToImmutableArray()
        }

        /// Matches the tuple elements from [`start`](paramref) on against the closed
        /// `System.ValueTuple` [`clr`](paramref) (issue #6395). Up to seven elements are
        /// the type's own arguments; past seven, the eighth argument is `TRest`, the
        /// `System.ValueTuple` of the remaining elements.
        /// @param elements The symbolic tuple elements.
        /// @param start The first element to match.
        /// @param clr The closed CLR tuple type.
        /// @returns `true` when the elements describe the CLR tuple.
        private func MatchClosedClrTuple(elements ImmutableArray[TypeSymbol], start int32, clr Type) bool {
            if !clr.IsConstructedGenericType ||
                !(
                    clr
                        .GetGenericTypeDefinition()
                        .FullName
                        ?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) ??
                        false
                ) {
                return false
            }
            let arguments = clr.GetGenericArguments()
            let remaining = elements.Length - start
            if remaining <= 7 {
                return MatchClosedClrArguments(elements.RemoveRange(0, start), arguments)
            }
            if arguments.Length != 8 {
                return false
            }
            for var i = 0; i < 7; i++ {
                if !MatchesClosedClrType(elements[start + i], arguments[i]) {
                    return false
                }
            }
            return MatchClosedClrTuple(elements, start + 7, arguments[7])
        }

        private func MatchClosedClrArguments(symbolic ImmutableArray[TypeSymbol], clr []Type) bool {
            if symbolic.Length != clr.Length {
                return false
            }
            for var i = 0; i < clr.Length; i++ {
                if !MatchesClosedClrType(symbolic[i], clr[i]) {
                    return false
                }
            }
            return true
        }

        /// Returns `true` when a symbolic type projection contains information
        /// that its CLR (cref:Type) cannot faithfully represent.
        /// @param type The type to inspect.
        /// @returns `true` when symbolic substitution must be retained.
        func RequiresSymbolicProjection(type TypeSymbol) bool -> ContainsTypeParameter(type) ||
            ContainsSameCompilationUserType(type) ||
            ContainsReferenceNullableAnnotation(type) ||
            ContainsFunctionPointer(type) ||
            FunctionTypeSymbol.ContainsOptionalContract(type)

        internal func ContainsFunctionPointer(type TypeSymbol) bool {
            var visited HashSet[TypeSymbol]? = nil
            return ContainsFunctionPointerCore(type, &visited)
        }

        private func ContainsFunctionPointerCore(type TypeSymbol, ref visited HashSet[TypeSymbol]?) bool {
            if type is FunctionPointerTypeSymbol || type is MetadataFunctionPointerTypeSymbol {
                return true
            }
            let aggregateArgs = switch type {
                case s is StructSymbol: GSharp.Core.CodeAnalysis.Binding.Conversion.GetEffectiveStructTypeArguments(s)
                case i is InterfaceSymbol: GSharp
                    .Core
                    .CodeAnalysis
                    .Binding
                    .Conversion
                    .GetEffectiveInterfaceTypeArguments(i)
                case d is DelegateTypeSymbol: d.TypeArguments
                default: ImmutableArray[TypeSymbol].Empty
            }
            if !aggregateArgs.IsDefaultOrEmpty {
                for arg in aggregateArgs {
                    visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                    if !visited!!.Add(arg) {
                        continue
                    }
                    if ContainsFunctionPointerCore(arg, &visited) {
                        return true
                    }
                }
                return false
            }
            for inner in GetWrappedTypes(type) {
                visited ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
                if !visited!!.Add(inner) {
                    continue
                }
                if ContainsFunctionPointerCore(inner, &visited) {
                    return true
                }
            }
            return false
        }

        /// Issue #3746 / ADR-0172: returns `true` when [`type`](paramref)
        /// carries tuple element names at any structural position. Like reference
        /// nullability, element names are metadata over the positional shape and
        /// have no distinct runtime (cref:Type), so any projection that
        /// round-trips a type through its CLR (cref:Type) silently erases
        /// them. Callers that rebuild a type from reflection must consult this and
        /// take their symbolic path instead.
        /// @remarks This deliberately is <em>not</em> folded into
        /// (cref:RequiresSymbolicProjection(TypeSymbol)): that predicate also
        /// gates (cref:TupleTypeSymbol)'s own CLR backing, and a named tuple
        /// must keep its `ValueTuple<…>` (cref:ClrType) — names
        /// never change the runtime type (ADR-0172).
        /// @param type The type to inspect.
        /// @returns `true` when a named tuple appears anywhere in the type.
        func ContainsNamedTupleElement(type TypeSymbol) bool {
            if type is TupleTypeSymbol && type.HasNames == true {
                return true
            }
            for inner in GetWrappedTypes(type) {
                if ContainsNamedTupleElement(inner) {
                    return true
                }
            }
            return false
        }

        /// Returns true when [`type`](paramref) — after unwrapping nullable,
        /// slice and array wrappers — is itself a same-compilation user-defined
        /// type (struct/class/enum/interface/delegate with a null `ClrType`).
        /// Unlike (cref:ContainsSameCompilationUserType), this does NOT
        /// recurse into the type arguments of a constructed imported generic: a
        /// constructed generic over a user element (e.g. `ChannelWriter[Entry]`)
        /// is NOT a top-level user type, because method/extension lookup on such a
        /// non-interned constructed generic is not yet supported (#1305).
        /// @param type The type to inspect.
        /// @returns `true` if the unwrapped top-level type is a same-compilation
        /// user-defined type; otherwise `false`.
        func IsSameCompilationUserTypeTopLevel(type TypeSymbol) bool {
            if type == nil {
                return false
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                return IsSameCompilationUserTypeTopLevel(nullableUnderlying)
            }
            if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                // ADR-0186 §1: `T!` unwraps here for the same reason `T?` does.
                return IsSameCompilationUserTypeTopLevel(platformUnderlying)
            }
            switch type {
                case s is SliceTypeSymbol {
                    return IsSameCompilationUserTypeTopLevel(s.ElementType)
                }
                case a is ArrayTypeSymbol {
                    return IsSameCompilationUserTypeTopLevel(a.ElementType)
                }
                case a is RectangularArrayTypeSymbol {
                    return IsSameCompilationUserTypeTopLevel(a.ElementType)
                }
                case StructSymbol, EnumSymbol, InterfaceSymbol, DelegateTypeSymbol {
                    return type.ClrType == nil
                }
                default {
                    return false
                }
            }
        }

        /// Recursively substitutes immediate children of built-in composite types.
        /// Construction-specific callers remain responsible for user/imported
        /// generic symbols, while every shared wrapper shape is rebuilt here.
        /// @param type Potential composite type.
        /// @param substitute Recursive substitution callback.
        /// @param result Rebuilt type, or [`type`](paramref) when unchanged/unrecognized.
        /// @returns Whether [`type`](paramref) is a handled composite shape.
        internal func TrySubstituteCompositeType(
            type TypeSymbol,
            substitute(TypeSymbol) -> TypeSymbol,
            out result TypeSymbol
        ) bool {
            result = type
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                let nullableInner = substitute(nullableUnderlying)
                result = if object.ReferenceEquals(nullableInner, nullableUnderlying) {
                    type
                } else {
                    cast[TypeSymbol](NullableTypeSymbol.Get(nullableInner))
                }
                return true
            }
            if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                let platformInner = substitute(platformUnderlying)
                result = if object.ReferenceEquals(platformInner, platformUnderlying) {
                    type
                } else {
                    PlatformTypeSymbol.Get(platformInner)
                }
                return true
            }
            if type.TryGetNullabilityAnnotationBase(out var annotatedBase) &&
                type.TryGetAnnotatedNullableFlags(out var annotatedFlags) {
                let substitutedBase = substitute(annotatedBase)
                result = if object.ReferenceEquals(substitutedBase, annotatedBase) {
                    type
                } else {
                    cast[TypeSymbol](NullabilityAnnotatedTypeSymbol(substitutedBase, annotatedFlags))
                }
                return true
            }
            switch type {
                case slice is SliceTypeSymbol {
                    let sliceElement = substitute(slice.ElementType)
                    result = if object.ReferenceEquals(sliceElement, slice.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](SliceTypeSymbol.Get(sliceElement))
                    }
                    return true
                }
                case array is ArrayTypeSymbol {
                    let arrayElement = substitute(array.ElementType)
                    result = if object.ReferenceEquals(arrayElement, array.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](ArrayTypeSymbol.Get(arrayElement, array.Length))
                    }
                    return true
                }
                case rectangular is RectangularArrayTypeSymbol {
                    let rectangularElement = substitute(rectangular.ElementType)
                    result = if object.ReferenceEquals(rectangularElement, rectangular.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](RectangularArrayTypeSymbol.Get(rectangularElement, rectangular.Rank))
                    }
                    return true
                }
                case pinned is PinnedTypeSymbol {
                    let pinnedInner = substitute(pinned.UnderlyingType)
                    result = if object.ReferenceEquals(pinnedInner, pinned.UnderlyingType) {
                        type
                    } else {
                        cast[TypeSymbol](PinnedTypeSymbol(pinnedInner))
                    }
                    return true
                }
                case ImportedTypeSymbol{
                    OpenDefinition: nil,
                    ClrType: {IsArray: true} importedArrayClr,
                    TypeArguments: {Length: 1} importedArrayArgs
                } {
                    let substitutedElement = substitute(importedArrayArgs[0])
                    if object.ReferenceEquals(substitutedElement, importedArrayArgs[0]) {
                        result = type
                    } else if importedArrayClr.IsSZArray {
                        let effectiveElementClr = NullableLifting.GetEffectiveClrType(substitutedElement)
                        let arrayClr = if effectiveElementClr != nil && !effectiveElementClr.ContainsGenericParameters {
                            effectiveElementClr.MakeArrayType()
                        } else {
                            importedArrayClr
                        }
                        result = ImportedTypeSymbol.GetConstructed(
                            arrayClr,
                            openDefinition: nil,
                            ImmutableArray.Create(substitutedElement)
                        )
                    } else {
                        result = MemberLookup.ConstructRankOneNonSzArray(substitutedElement, importedArrayClr)
                    }
                    return true
                }
                case sequence_ is SequenceTypeSymbol {
                    let sequenceElement = substitute(sequence_.ElementType)
                    result = if object.ReferenceEquals(sequenceElement, sequence_.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](SequenceTypeSymbol.Get(sequenceElement))
                    }
                    return true
                }
                case asyncSequence is AsyncSequenceTypeSymbol {
                    let asyncSequenceElement = substitute(asyncSequence.ElementType)
                    result = if object.ReferenceEquals(asyncSequenceElement, asyncSequence.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](AsyncSequenceTypeSymbol.Get(asyncSequenceElement))
                    }
                    return true
                }
                case channel is ChannelTypeSymbol {
                    let channelElement = substitute(channel.ElementType)
                    result = if object.ReferenceEquals(channelElement, channel.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](ChannelTypeSymbol.Get(channelElement, channel.Direction))
                    }
                    return true
                }
                case map_ is MapTypeSymbol {
                    let mapKey = substitute(map_.KeyType)
                    let mapValue = substitute(map_.ValueType)
                    result = if object.ReferenceEquals(mapKey, map_.KeyType) &&
                        object.ReferenceEquals(mapValue, map_.ValueType) {
                        type
                    } else {
                        cast[TypeSymbol](MapTypeSymbol.Get(mapKey, mapValue))
                    }
                    return true
                }
                case tuple is TupleTypeSymbol {
                    let tupleElements = ImmutableArray.CreateBuilder[TypeSymbol](tuple.ElementTypes.Length)
                    var tupleChanged = false
                    for elementType in tuple.ElementTypes {
                        let substitutedElement = substitute(elementType)
                        tupleElements.Add(substitutedElement)
                        tupleChanged |= !object.ReferenceEquals(substitutedElement, elementType)
                    }
                    result = if tupleChanged {
                        cast[TypeSymbol](TupleTypeSymbol.Get(tupleElements.MoveToImmutable(), tuple.ElementNames))
                    } else {
                        type
                    }
                    return true
                }
                case byRef is ByRefTypeSymbol {
                    let byRefPointee = substitute(byRef.PointeeType)
                    result = if object.ReferenceEquals(byRefPointee, byRef.PointeeType) {
                        type
                    } else {
                        cast[TypeSymbol](ByRefTypeSymbol.Get(byRefPointee))
                    }
                    return true
                }
                case pointer is PointerTypeSymbol {
                    let pointerPointee = substitute(pointer.PointeeType)
                    result = if object.ReferenceEquals(pointerPointee, pointer.PointeeType) {
                        type
                    } else {
                        cast[TypeSymbol](PointerTypeSymbol.Get(pointerPointee))
                    }
                    return true
                }
                case function is FunctionTypeSymbol {
                    let functionParameters = ImmutableArray.CreateBuilder[TypeSymbol](function.ParameterTypes.Length)
                    var functionChanged = false
                    for parameterType in function.ParameterTypes {
                        let substitutedParameter = substitute(parameterType)
                        functionParameters.Add(substitutedParameter)
                        functionChanged |= !object.ReferenceEquals(substitutedParameter, parameterType)
                    }
                    let functionReturn = substitute(function.ReturnType)
                    functionChanged |= !object.ReferenceEquals(functionReturn, function.ReturnType)
                    result = if functionChanged {
                        cast[TypeSymbol](function.WithSignature(functionParameters.MoveToImmutable(), functionReturn))
                    } else {
                        type
                    }
                    return true
                }
                case functionPointer is FunctionPointerTypeSymbol {
                    result = functionPointer.Substitute(substitute)
                    return true
                }
                default {
                    return false
                }
            }
        }

        /// Issue #1790: the single canonical enumeration of a wrapper/constructed
        /// (cref:TypeSymbol)'s immediate inner type(s) — the element,
        /// pointee, key/value, parameter/return, or type-argument slot(s) the
        /// composite type structurally carries. Every generic/wrapper kind that
        /// can carry another type is listed here exactly once so callers such as
        /// (cref:ContainsSameCompilationUserType) recurse uniformly rather
        /// than each maintaining its own divergent switch (the class of bug that
        /// let several wrapper kinds silently fall through as "no inner type").
        /// Leaf kinds (primitives, same-compilation user types, type parameters)
        /// are not wrappers and yield nothing here; their callers handle them
        /// directly. Each yielded type is a strict substructure of
        /// [`type`](paramref) (types form a DAG built during binding, never
        /// a cycle back to themselves), so recursive callers always terminate.
        /// @param type The wrapper/constructed type to unwrap.
        /// @returns The type's immediate inner type(s); empty for a leaf kind.
        internal func GetWrappedTypes(type TypeSymbol) sequence[TypeSymbol] {
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                yield nullableUnderlying
                return
            }
            if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                yield platformUnderlying
                return
            }
            if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                yield annotatedBase
                return
            }
            switch type {
                case s is SliceTypeSymbol {
                    yield s.ElementType
                }
                case a is ArrayTypeSymbol {
                    yield a.ElementType
                }
                case a is RectangularArrayTypeSymbol {
                    yield a.ElementType
                }
                case p is PinnedTypeSymbol {
                    yield p.UnderlyingType
                }
                case seq is SequenceTypeSymbol {
                    yield seq.ElementType
                }
                case aseq is AsyncSequenceTypeSymbol {
                    yield aseq.ElementType
                }
                case ch is ChannelTypeSymbol {
                    yield ch.ElementType
                }
                case br is ByRefTypeSymbol {
                    yield br.PointeeType
                }
                case ptr is PointerTypeSymbol {
                    yield ptr.PointeeType
                }
                case m is MapTypeSymbol {
                    yield m.KeyType
                    yield m.ValueType
                }
                case fn is FunctionTypeSymbol {
                    for param in fn.ParameterTypes {
                        yield Invariant.Required(param, "a function parameter has a type", expression: "param")
                    }
                    yield Invariant.Required(fn.ReturnType, "a function has a return type", expression: "fn.ReturnType")
                }
                case fp is FunctionPointerTypeSymbol {
                    for param in fp.ParameterTypes {
                        yield Invariant.Required(param, "a function-pointer parameter has a type", expression: "param")
                    }
                    yield Invariant.Required(
                        fp.ReturnType,
                        "a function pointer has a return type",
                        expression: "fp.ReturnType"
                    )
                }
                case tup is TupleTypeSymbol {
                    for elem in tup.ElementTypes {
                        yield Invariant.Required(elem, "a tuple element has a type", expression: "elem")
                    }
                }
                case it is ImportedTypeSymbol when !it.TypeArguments.IsDefaultOrEmpty {
                    for arg in it.TypeArguments {
                        yield Invariant.Required(arg, "an imported generic type argument has a type", expression: "arg")
                    }
                }
                case cm is ConstructedMetadataTypeSymbol when !cm.TypeArguments.IsDefaultOrEmpty {
                    for arg in cm.TypeArguments {
                        yield Invariant.Required(arg, "a metadata generic type argument has a type", expression: "arg")
                    }
                }
                case ma is MetadataArrayTypeSymbol {
                    yield ma.ElementType
                }
                case mm is MetadataModifiedTypeSymbol {
                    yield mm.Unmodified
                }
                case mfp is MetadataFunctionPointerTypeSymbol {
                    for param in mfp.ParameterTypes {
                        yield Invariant.Required(
                            param,
                            "a metadata function-pointer parameter has a type",
                            expression: "param"
                        )
                    }
                    yield Invariant.Required(
                        mfp.ReturnType,
                        "a metadata function pointer has a return type",
                        expression: "mfp.ReturnType"
                    )
                }
            }
        }

        /// Collects referenced parameters with an optional delegate traversal observer.
        /// @param type The type to inspect.
        /// @param sink The ordered set to add referenced type parameters to.
        /// @param onDelegateVisit Observes each actual delegate walk.
        internal func CollectReferencedTypeParameters(
            type TypeSymbol?,
            sink List[TypeParameterSymbol],
            onDelegateVisit((DelegateTypeSymbol) -> void)?
        ) {
            let AddParameter = func(parameter TypeParameterSymbol) {
                if !sink.Contains(parameter) {
                    sink.Add(parameter)
                }
            }
            let CollectReferencedTypeParameters = func(
                type TypeSymbol?,
                visitParameter((TypeParameterSymbol) -> void)?,
                signaturePath ImmutableHashSet[(Definition DelegateTypeSymbol, BoundParameters int32)]
            ) {
                if type == nil {
                    return
                }
                if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    CollectReferencedTypeParameters(nullableUnderlying, visitParameter, signaturePath)
                    return
                }
                if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                    CollectReferencedTypeParameters(platformUnderlying, visitParameter, signaturePath)
                    return
                }
                switch type {
                    case tp is TypeParameterSymbol {
                        if visitParameter is {} visit {
                            visit(tp)
                        } else {
                            AddParameter(tp)
                        }
                        return
                    }
                    case s is SliceTypeSymbol {
                        CollectReferencedTypeParameters(s.ElementType, visitParameter, signaturePath)
                        return
                    }
                    case a is ArrayTypeSymbol {
                        CollectReferencedTypeParameters(a.ElementType, visitParameter, signaturePath)
                        return
                    }
                    case a is RectangularArrayTypeSymbol {
                        CollectReferencedTypeParameters(a.ElementType, visitParameter, signaturePath)
                        return
                    }
                    case sq is SequenceTypeSymbol {
                        CollectReferencedTypeParameters(sq.ElementType, visitParameter, signaturePath)
                        return
                    }
                    case asq is AsyncSequenceTypeSymbol {
                        CollectReferencedTypeParameters(asq.ElementType, visitParameter, signaturePath)
                        return
                    }
                    case channel is ChannelTypeSymbol {
                        CollectReferencedTypeParameters(channel.ElementType, visitParameter, signaturePath)
                        return
                    }
                    case m is MapTypeSymbol {
                        CollectReferencedTypeParameters(m.KeyType, visitParameter, signaturePath)
                        CollectReferencedTypeParameters(m.ValueType, visitParameter, signaturePath)
                        return
                    }
                    case fn is FunctionTypeSymbol {
                        for param in fn.ParameterTypes {
                            CollectReferencedTypeParameters(param, visitParameter, signaturePath)
                        }
                        CollectReferencedTypeParameters(fn.ReturnType, visitParameter, signaturePath)
                        return
                    }
                    case fp is FunctionPointerTypeSymbol {
                        for param in fp.ParameterTypes {
                            CollectReferencedTypeParameters(param, visitParameter, signaturePath)
                        }
                        CollectReferencedTypeParameters(fp.ReturnType, visitParameter, signaturePath)
                        return
                    }
                    case ptr is PointerTypeSymbol {
                        CollectReferencedTypeParameters(ptr.PointeeType, visitParameter, signaturePath)
                        return
                    }
                    case tup is TupleTypeSymbol {
                        for elem in tup.ElementTypes {
                            CollectReferencedTypeParameters(elem, visitParameter, signaturePath)
                        }
                        return
                    }
                    case br is ByRefTypeSymbol {
                        CollectReferencedTypeParameters(br.PointeeType, visitParameter, signaturePath)
                        return
                    }
                    case es is EnumSymbol when !es.EnclosingTypeArguments.IsDefaultOrEmpty {
                        for arg in es.EnclosingTypeArguments {
                            CollectReferencedTypeParameters(arg, visitParameter, signaturePath)
                        }
                        return
                    }
                    case ss is StructSymbol {
                        if !ss.EnclosingTypeArguments.IsDefaultOrEmpty {
                            for arg in ss.EnclosingTypeArguments {
                                CollectReferencedTypeParameters(arg, visitParameter, signaturePath)
                            }
                        } else {
                            for tp in StructSymbol.CollectEnclosingTypeParameters(ss) {
                                CollectReferencedTypeParameters(tp, visitParameter, signaturePath)
                            }
                        }
                        for arg in ss.TypeArguments {
                            CollectReferencedTypeParameters(arg, visitParameter, signaturePath)
                        }
                        if ss.TypeArguments.IsDefaultOrEmpty {
                            for tp in ss.TypeParameters {
                                CollectReferencedTypeParameters(tp, visitParameter, signaturePath)
                            }
                        }
                        return
                    }
                    case iface is InterfaceSymbol {
                        if !iface.EnclosingTypeArguments.IsDefaultOrEmpty {
                            for arg in iface.EnclosingTypeArguments {
                                CollectReferencedTypeParameters(arg, visitParameter, signaturePath)
                            }
                        } else {
                            for tp in StructSymbol.CollectEnclosingTypeParameters(iface) {
                                CollectReferencedTypeParameters(tp, visitParameter, signaturePath)
                            }
                        }
                        for arg in iface.TypeArguments {
                            CollectReferencedTypeParameters(arg, visitParameter, signaturePath)
                        }
                        if iface.TypeArguments.IsDefaultOrEmpty {
                            for tp in iface.TypeParameters {
                                CollectReferencedTypeParameters(tp, visitParameter, signaturePath)
                            }
                        }
                        return
                    }
                    case del is DelegateTypeSymbol {
                        onDelegateVisit?(del)
                        let definition = del.Definition ?? del
                        let boundParameters = Math.Min(definition.TypeParameters.Length, del.TypeArguments.Length)
                        let signatureKey = (definition, boundParameters)
                        let visitedArguments = [del.TypeArguments.Length]bool
                        // Signature uses and unused-argument fallback share one slot walk.
                        // Mark before descending, retaining its first signature position.
                        let VisitArgumentSlot = func(index int32) {
                            if (visitedArguments[index]) {
                                return
                            }
                            visitedArguments[index] = true
                            CollectReferencedTypeParameters(del.TypeArguments[index], visitParameter, signaturePath)
                        }
                        if !signaturePath.Contains(signatureKey) {
                            let declarationPath = signaturePath.Add(signatureKey)
                            // Resolve only formal leaves, retaining signature order without
                            // constructing types. An argument uses its containing mapping;
                            // its declaration path also belongs to that containing context.
                            // A definition's free parameter does not inherit the mapping.
                            let VisitSignatureParameter = func(parameter TypeParameterSymbol) {
                                let index = definition.TypeParameters.IndexOf(parameter)
                                if index >= 0 && index < boundParameters {
                                    VisitArgumentSlot(index)
                                } else {
                                    AddParameter(parameter)
                                }
                            }
                            for param in definition.Parameters {
                                CollectReferencedTypeParameters(param.Type, VisitSignatureParameter, declarationPath)
                            }
                            CollectReferencedTypeParameters(
                                definition.ReturnType,
                                VisitSignatureParameter,
                                declarationPath
                            )
                        }
                        for var index = 0; index < del.TypeArguments.Length; index++ {
                            VisitArgumentSlot(index)
                        }
                        return
                    }
                    case it is ImportedTypeSymbol when !it.TypeArguments.IsDefaultOrEmpty {
                        for arg in it.TypeArguments {
                            CollectReferencedTypeParameters(arg, visitParameter, signaturePath)
                        }
                        return
                    }
                    default {
                        return
                    }
                }
            }
            CollectReferencedTypeParameters(type, nil, ImmutableHashSet[(DelegateTypeSymbol, int32)].Empty)
        }

        /// ADR-0172 Phase B: internal surface of the #1922 CLR-tuple recognizer
        /// for (cref:TupleElementNamesReader) — an imported generic type
        /// argument surfaces as an imported `System.ValueTuple<…>`
        /// rather than a (cref:TupleTypeSymbol), and must be flattened
        /// before element names can be applied to it.
        /// @param clrType The candidate CLR type.
        /// @param tupleTypeSymbol The resulting tuple symbol, if matched.
        /// @returns `true` if [`clrType`](paramref) is a supported tuple shape.
        internal func TryGetTupleTypeSymbolFromClr(
            clrType Type,
            @NotNullWhen(true) out tupleTypeSymbol TupleTypeSymbol?
        ) bool -> TryGetTupleTypeSymbol(clrType, out tupleTypeSymbol)

        /// Issue #1922 / #4401: recognizes a closed generic `System.ValueTuple<...>`
        /// CLR type and maps it onto the equivalent
        /// flat (cref:TupleTypeSymbol), including canonical arity-8+
        /// `TRest` nesting. `System.Tuple<...>` is a reference type and stays an
        /// (cref:ImportedTypeSymbol).
        /// @param clrType The candidate CLR type.
        /// @param tupleTypeSymbol The resulting tuple symbol, if matched.
        /// @returns `true` if [`clrType`](paramref) is a supported tuple shape.
        private func TryGetTupleTypeSymbol(clrType Type, @NotNullWhen(true) out tupleTypeSymbol TupleTypeSymbol?) bool {
            tupleTypeSymbol = nil
            if !clrType.IsGenericType || clrType.IsGenericTypeDefinition {
                return false
            }
            let elementTypes = ImmutableArray.CreateBuilder[TypeSymbol]()
            if !TryCollectTupleElements(clrType, elementTypes, allowSingleElementRest: false) {
                return false
            }
            tupleTypeSymbol = TupleTypeSymbol.Get(elementTypes.ToImmutable())
            return true
        }

        private func TryCollectTupleElements(
            clrType Type,
            elementTypes ImmutableArray[TypeSymbol].Builder,
            allowSingleElementRest bool
        ) bool {
            if !clrType.IsGenericType || clrType.IsGenericTypeDefinition {
                return false
            }
            let definitionName = clrType.UnderlyingSystemType.GetGenericTypeDefinition().FullName
            if definitionName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) != true {
                return false
            }
            let arguments = clrType.GetGenericArguments()
            if arguments.Length == 1 {
                if !allowSingleElementRest {
                    return false
                }
                elementTypes.Add(FromClrTypeWithoutNullability(arguments[0], NullabilityFreeReason.TypeStructure))
                return true
            }
            if (arguments.Length is < 2 or > 8) {
                return false
            }
            let directCount = if arguments.Length == 8 { 7 } else { arguments.Length }
            for var i = 0; i < directCount; i++ {
                elementTypes.Add(FromClrTypeWithoutNullability(arguments[i], NullabilityFreeReason.TypeStructure))
            }
            return arguments.Length != 8 ||
                TryCollectTupleElements(arguments[7], elementTypes, allowSingleElementRest: true)
        }

        private func RenderClrType(type Type, format DisplayFormat) string {
            if type.IsGenericParameter {
                return type.Name
            }
            var name = type.Name
            let backtick = name.IndexOf('`')
            if backtick >= 0 {
                name = name.Substring(0, backtick)
            }
            var qualified = if format == DisplayFormat.FullyQualified && type.Namespace is {Length: > 0} ns {
                "global::$ns.$name"
            } else {
                name
            }
            if type.IsGenericType {
                let arguments = type.GetGenericArguments()
                let rendered = [arguments.Length]string
                for var i = 0; i < arguments.Length; i++ {
                    rendered[i] = RenderClrType(arguments[i], format)
                }
                qualified += "<" + string.Join(", ", rendered) + ">"
            }
            return qualified
        }
    }
}
