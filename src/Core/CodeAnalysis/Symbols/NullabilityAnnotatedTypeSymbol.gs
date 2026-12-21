// <copyright file="NullabilityAnnotatedTypeSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Emit
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// A (cref:TypeSymbol) that wraps an imported CLR generic or array type
/// and carries the full `[NullableAttribute]` byte array so that
/// inner-position nullability (issue #209) can be recovered when the type is
/// later used as a collection element, dictionary value, etc.
/// @remarks The (cref:NullableFlags) array follows the C# compiler's DFS pre-order
/// layout: byte 0 belongs to the outer reference/array position or is the
/// leading zero placeholder for a closed generic value type. Subsequent bytes
/// belong to array elements and generic arguments in DFS order; non-generic
/// value types contribute no position, and `Nullable<T>` is
/// transparent.
///
/// Example — `Dictionary<string, string?>`:<br />
/// flags = { 1 (Dictionary non-null), 1 (string key non-null), 2 (string? value nullable) }.
class NullabilityAnnotatedTypeSymbol : TypeSymbol {
    internal init(baseType TypeSymbol, nullableFlags ImmutableArray[uint8]) : base(
        baseType.Name,
        MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(baseType)
    ) {
        _baseType = baseType
        NullableFlags = nullableFlags
    }

    /// Gets the underlying non-annotated type symbol.
    private var _baseType TypeSymbol

    override prop BaseType TypeSymbol -> _baseType

    /// Gets the full `[NullableAttribute]` byte array for this type, starting
    /// at the outer type's own byte (index 0).
    prop NullableFlags ImmutableArray[uint8] {
        get;
    }

    /// Returns the (cref:TypeSymbol) for the generic type argument at
    /// [`argIndex`](paramref) (0-based), with reference nullability applied
    /// from (cref:NullableFlags).
    /// @param argIndex 0-based index into the outer CLR type's generic arguments.
    /// @returns The properly-nullified symbol, or (cref:TypeSymbol.Error) when the
    /// outer CLR type is not a closed generic.
    @NullabilityFunnel
    func GetTypeArgumentSymbol(argIndex int32) TypeSymbol {
        if BaseType is ConstructedMetadataTypeSymbol constructed {
            let args = constructed.TypeArguments
            if uint32(argIndex) >= uint32(args.Length) {
                return TypeSymbol.Error
            }
            if NullableFlags.IsDefaultOrEmpty {
                return args[argIndex]
            }
            let position = args[argIndex]
            // Fast O(1) path for uniform scalar flags (e.g. `[2]` or `[1]`): never expand child subgraphs!
            if NullableFlags.Length == 1 {
                if position is NullableTypeSymbol or PlatformTypeSymbol {
                    return position
                }
                let hasNested = HasNestedNullabilityPositions(position)
                let isValue = MetadataTypeSymbolQueries.IsValueType(position)
                if isValue && !hasNested {
                    return position
                }
                let core = if hasNested {
                    cast[TypeSymbol](NullabilityAnnotatedTypeSymbol(position, NullableFlags))
                } else {
                    position
                }
                return if isValue {
                    core
                } else {
                    ClrNullability.SymbolForState(core, ClrNullability.ClassifyPosition(NullableFlags, 0))
                }
            }
            let maxCount = NullableFlags.Length + 1
            var memo Dictionary[TypeSymbol, int32]? = nil
            var offset = GetSymbolicBaseHeaderWidth(constructed)
            for var i = 0; i < argIndex; i++ {
                if offset < maxCount {
                    let w = CountNullabilityWidthBounded(args[i], maxCount, depth: 0, &memo)
                    let remaining = maxCount - offset
                    offset += if w >= remaining {
                        remaining
                    } else {
                        w
                    }
                }
            }
            let width = CountNullabilityWidthBounded(position, maxCount, depth: 0, &memo)
            if width == 0 || (position is NullableTypeSymbol or PlatformTypeSymbol) {
                return position
            }
            let slice = SliceFlagsBounded(offset, width)
            let core = if width > 1 && !slice.IsEmpty {
                cast[TypeSymbol](NullabilityAnnotatedTypeSymbol(position, slice))
            } else {
                position
            }
            return if MetadataTypeSymbolQueries.IsValueType(position) {
                core
            } else {
                ClrNullability.SymbolForState(core, ClrNullability.ClassifyPosition(NullableFlags, offset))
            }
        }
        let clr Type? = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(this)
        if clr == nil || !clr.IsGenericType || clr.IsGenericTypeDefinition {
            return TypeSymbol.Error
        }
        let args = clr.GetGenericArguments()
        if uint32(argIndex) >= uint32(args.Length) {
            return TypeSymbol.Error
        }
        // Byte 0 belongs to the outer type itself (a reference type).
        var offset = 1
        for var i = 0; i < argIndex; i++ {
            offset += ClrNullability.CountNullabilityBytes(args[i])
        }
        // ADR-0172: the flags-derived argument is rebuilt from the CLR shape,
        // which cannot carry tuple element names. When the wrapped symbolic
        // base holds a named tuple at this position, transfer its names.
        if BaseType is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}} symbolicBase &&
            uint32(argIndex) < uint32(symbolicBase.TypeArguments.Length) {
            let symbolicArgument = symbolicBase.TypeArguments[argIndex]
            return NullableFlagsBuilder.MergeDeclarationNullability(
                symbolicArgument,
                args[argIndex],
                ClrNullability.GetNullableFlagsForSubtree(args[argIndex], NullableFlags, offset)
            )
        }
        return ClrNullability.SymbolFromFlagsOffset(args[argIndex], NullableFlags, offset)
    }

    /// Searches the outer type's generic arguments or array element for one whose
    /// resolved CLR type matches [`targetClrType`](paramref) and returns a
    /// properly-nullified (cref:TypeSymbol) for it. Falls back to a plain
    /// (cref:TypeSymbol.FromClrType) result when no matching argument is found.
    /// @param targetClrType The CLR element type to locate.
    /// @returns The nullified symbol for the first matching argument.
    @NullabilityFunnel
    func GetTypeArgumentSymbolForClrType(targetClrType Type?) TypeSymbol {
        if targetClrType == nil {
            return TypeSymbol.Error
        }
        let clr Type? = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(this)
        if clr?.IsArray == true {
            let elementType Type? = clr.GetElementType()
            return if elementType != nil &&
                (
                    elementType == targetClrType ||
                        (!elementType.IsGenericParameter && elementType.FullName == targetClrType.FullName)
                ) {
                if BaseType is ImportedTypeSymbol{TypeArguments: {Length: 1} symbolicArrayArgs} {
                    NullableFlagsBuilder.MergeDeclarationNullability(
                        symbolicArrayArgs[0],
                        elementType,
                        ClrNullability.GetNullableFlagsForSubtree(elementType, NullableFlags, 1)
                    )
                } else {
                    ClrNullability.SymbolFromFlagsOffset(elementType, NullableFlags, 1)
                }
            } else {
                TypeSymbol.FromClrType(targetClrType)
            }
        }
        if clr == nil || !clr.IsGenericType || clr.IsGenericTypeDefinition {
            return TypeSymbol.FromClrType(targetClrType)
        }
        let args = clr.GetGenericArguments()
        if targetClrType.IsGenericParameter && uint32(targetClrType.GenericParameterPosition) < uint32(args.Length) {
            return GetTypeArgumentSymbol(targetClrType.GenericParameterPosition)
        }
        // Issue #4159 (Copilot review finding on this PR): matching by
        // CLOSED CLR type alone is ambiguous for a custom awaitable — this
        // method is reached from ANY type with a conforming duck-typed
        // GetAwaiter/GetResult (see AwaitableShape.Resolve, C# spec
        // §12.9.8), not just Task[T]/ValueTask[T], which only ever have ONE
        // outer type argument — whenever two or more of the outer type's
        // own generic arguments happen to close over the exact same CLR
        // type (e.g. `Awaitable[string, string?]`, where `GetResult()`
        // returns the SECOND parameter): the first (by position) match
        // would silently recover the WRONG argument's nullability. Scan
        // every argument before deciding, and refuse to guess — falling
        // back to the unannotated result, same as a genuine no-match — the
        // instant more than one argument could be the answer, rather than
        // ever return a nullability annotation that might belong to a
        // different type parameter.
        var matchIndex = -1
        var ambiguous = false
        for var i = 0; i < args.Length; i++ {
            let arg = args[i]
            // Compare by FullName so MetadataLoadContext types match runtime types.
            if arg == targetClrType || (!arg.IsGenericParameter && arg.FullName == targetClrType.FullName) {
                if matchIndex >= 0 {
                    ambiguous = true
                } else {
                    matchIndex = i
                }
            }
        }
        if matchIndex >= 0 && !ambiguous {
            // ADR-0193 §4: one lazy accessor, reached by index or by CLR
            // type. This arm used to decode the flags itself and, over a
            // symbolic base, only transferred tuple names — so it never
            // merged the base's own argument, and `IEnumerable[string?]`'s
            // element read `string` here and `string?` through
            // `GetTypeArgumentSymbol`. The reader-agreement test found the
            // two disagreeing. Over a non-symbolic base the two computed the
            // same thing, so delegating changes nothing there.
            return GetTypeArgumentSymbol(matchIndex)
        }
        return TypeSymbol.FromClrType(targetClrType)
    }

    /// ADR-0193 §2: this representation's half of
    /// (cref:TypeSymbol.GetElementPositions) — every position decoded
    /// through the same lazy accessors an element read uses, so a query and a
    /// read cannot disagree.
    /// @returns The element / type-argument positions.
    internal func GetAnnotatedElementPositions() ImmutableArray[TypeSymbol] {
        // A symbolic array shape (a slice over `T`, say) has an erased or no
        // CLR type, so its element is the symbolic one, not the CLR one.
        if (BaseType is SliceTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol) {
            return DecodeSymbolicPositions()
        }
        if BaseType is MetadataArrayTypeSymbol || BaseType is ConstructedMetadataTypeSymbol {
            return DecodeSymbolicPositions()
        }
        let clr Type? = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(this)
        if clr?.IsArray == true && clr.GetElementType() is {} element {
            return ImmutableArray.Create(GetTypeArgumentSymbolForClrType(element))
        }
        if clr == nil || !clr.IsGenericType || clr.IsGenericTypeDefinition {
            // Only the array shapes above have a layout this type can decode
            // symbolically without re-deriving NullableFlagsBuilder's (a
            // tuple's interleaved TRest placeholders, a nested type's
            // enclosing arguments). Other symbolic bases keep their own
            // positions; ADR-0193 Phase 3's query API owns the general case.
            return BaseType.GetElementPositions()
        }
        let count = clr.GetGenericArguments().Length
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](count)
        for var i = 0; i < count; i++ {
            builder.Add(GetTypeArgumentSymbol(i))
        }
        return builder.MoveToImmutable()
    }

    /// Decodes (cref:NullableFlags) against the base's SYMBOLIC
    /// positions, for a base with no CLR shape to lay the bytes out against. The
    /// layout is the one (cref:NullableFlagsBuilder.Build) writes for
    /// that same base, so each position's slice of the flags is found by the
    /// byte count the builder gives it; a position whose declared state says
    /// `?` or `!` gets it through the import rule
    /// ((cref:ClrNullability.SymbolForState)), and one with further
    /// positions of its own keeps its slice lazily, like a CLR-decoded one.
    /// @returns The decoded positions.
    @NullabilityFunnel
    private func DecodeSymbolicPositions() ImmutableArray[TypeSymbol] {
        let positions = switch BaseType {
            case constructed is ConstructedMetadataTypeSymbol: constructed.TypeArguments
            case metaArray is MetadataArrayTypeSymbol: ImmutableArray.Create(metaArray.ElementType)
            default: BaseType.GetElementPositions()
        }
        if positions.IsDefaultOrEmpty || NullableFlags.IsDefaultOrEmpty {
            return positions
        }
        // O(positions.Length) fast path for scalar flags: no child graph traversal or width counting!
        if NullableFlags.Length == 1 {
            let scalarBuilder = ImmutableArray.CreateBuilder[TypeSymbol](positions.Length)
            for position in positions {
                if position is NullableTypeSymbol or PlatformTypeSymbol {
                    scalarBuilder.Add(position)
                    continue
                }
                let hasNested = HasNestedNullabilityPositions(position)
                let isValue = MetadataTypeSymbolQueries.IsValueType(position)
                if isValue && !hasNested {
                    scalarBuilder.Add(position)
                    continue
                }
                let core = if hasNested {
                    cast[TypeSymbol](NullabilityAnnotatedTypeSymbol(position, NullableFlags))
                } else {
                    position
                }
                scalarBuilder.Add(
                    if isValue {
                        core
                    } else {
                        ClrNullability.SymbolForState(core, ClrNullability.ClassifyPosition(NullableFlags, 0))
                    }
                )
            }
            return scalarBuilder.MoveToImmutable()
        }
        let maxCount = NullableFlags.Length + 1
        var memo Dictionary[TypeSymbol, int32]? = nil
        var offset = GetSymbolicBaseHeaderWidth(BaseType)
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](positions.Length)
        for var i = 0; i < positions.Length; i++ {
            let position = positions[i]
            let width = CountNullabilityWidthBounded(position, maxCount, depth: 0, &memo)
            if width == 0 || (position is NullableTypeSymbol or PlatformTypeSymbol) {
                builder.Add(position)
            } else {
                let slice = SliceFlagsBounded(offset, width)
                let core = if width > 1 && !slice.IsEmpty {
                    cast[TypeSymbol](NullabilityAnnotatedTypeSymbol(position, slice))
                } else {
                    position
                }
                builder.Add(
                    if MetadataTypeSymbolQueries.IsValueType(position) {
                        core
                    } else {
                        ClrNullability.SymbolForState(core, ClrNullability.ClassifyPosition(NullableFlags, offset))
                    }
                )
            }
            if offset < maxCount {
                let remaining = maxCount - offset
                offset += if width >= remaining {
                    remaining
                } else {
                    width
                }
            }
        }
        return builder.MoveToImmutable()
    }

    private func SliceFlagsBounded(offset int32, width int32) ImmutableArray[uint8] {
        if offset >= NullableFlags.Length {
            return ImmutableArray[uint8].Empty
        }
        let available = NullableFlags.Length - offset
        let take = if width < available {
            width
        } else {
            available
        }
        return ImmutableArray.CreateRange(NullableFlags.Skip(offset).Take(take))
    }

    private func GetSymbolicBaseHeaderWidth(baseType TypeSymbol) int32 {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(baseType) ?? baseType
        if bare is ConstructedMetadataTypeSymbol con &&
            con.TypeArguments.Length == 1 &&
            MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(con.Definition, "System.Nullable`1") {
            return 0
        }
        return 1
    }

    private func HasNestedNullabilityPositions(type TypeSymbol) bool {
        var current = type
        while current is MetadataModifiedTypeSymbol modified {
            current = modified.Unmodified
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return HasNestedNullabilityPositions(nullableUnderlying)
        }
        if current.TryGetPlatformUnderlying(out var platformUnderlying) {
            return HasNestedNullabilityPositions(platformUnderlying)
        }
        return switch current {
            case ConstructedMetadataTypeSymbol _: true
            case MetadataArrayTypeSymbol _: true
            case MetadataFunctionPointerTypeSymbol _: true
            case SliceTypeSymbol _: true
            case ArrayTypeSymbol _: true
            case RectangularArrayTypeSymbol _: true
            case MapTypeSymbol _: true
            case SequenceTypeSymbol _: true
            case AsyncSequenceTypeSymbol _: true
            case ChannelTypeSymbol _: true
            case TupleTypeSymbol _: true
            case FunctionTypeSymbol _: true
            case FunctionPointerTypeSymbol _: true
            case PointerTypeSymbol _: true
            case ByRefTypeSymbol _: true
            case ImportedTypeSymbol imp: !imp.TypeArguments.IsDefaultOrEmpty ||
                imp.Type.IsArray ||
                (imp.Type.IsGenericType && !imp.Type.IsGenericTypeDefinition)
            case s is StructSymbol: !s.TypeArguments.IsDefaultOrEmpty || !s.EnclosingTypeArguments.IsDefaultOrEmpty
            case i is InterfaceSymbol: !i.TypeArguments.IsDefaultOrEmpty || !i.EnclosingTypeArguments.IsDefaultOrEmpty
            case d is DelegateTypeSymbol: !d.TypeArguments.IsDefaultOrEmpty
            default: false
        }
    }

    private func CountNullabilityWidthBounded(
        type TypeSymbol,
        maxCount int32,
        depth int32,
        ref memo Dictionary[TypeSymbol, int32]?
    ) int32 {
        if depth >= MetadataTypeSymbolQueries.MaxExactProjectionDepth {
            return maxCount
        }
        if memo != nil && memo.TryGetValue(type, out var cached) {
            return cached
        }
        let width = CountNullabilityWidthUncached(type, maxCount, depth, &memo)
        let activeMemo = memo ?? Dictionary[TypeSymbol, int32](ReferenceEqualityComparer.Instance)
        memo = activeMemo
        activeMemo[type] = width
        return width
    }

    private func CountNullabilityWidthUncached(
        type TypeSymbol,
        maxCount int32,
        depth int32,
        ref memo Dictionary[TypeSymbol, int32]?
    ) int32 {
        var current = type
        while current is MetadataModifiedTypeSymbol modified {
            current = modified.Unmodified
        }
        if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return CountNullabilityWidthBounded(annotatedBase, maxCount, depth + 1, &memo)
        }
        if current.TryGetPlatformUnderlying(out var platformUnderlying) {
            return CountNullabilityWidthBounded(platformUnderlying, maxCount, depth + 1, &memo)
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return CountNullabilityWidthBounded(nullableUnderlying, maxCount, depth + 1, &memo)
        }
        if current is PinnedTypeSymbol pinned {
            return CountNullabilityWidthBounded(pinned.UnderlyingType, maxCount, depth + 1, &memo)
        }
        if current is ByRefTypeSymbol byRef {
            return CountNullabilityWidthBounded(byRef.PointeeType, maxCount, depth + 1, &memo)
        }
        if current is PointerTypeSymbol ptr {
            // C# nullable metadata emits an explicit oblivious (`0`) placeholder byte for every pointer position.
            let pointee = CountNullabilityWidthBounded(ptr.PointeeType, maxCount, depth + 1, &memo)
            return if pointee >= maxCount - 1 {
                maxCount
            } else {
                1 + pointee
            }
        }
        if current is FunctionPointerTypeSymbol fp {
            // Function pointers occupy an explicit oblivious (`0`) placeholder byte followed by return & parameter positions.
            var total = 1
            if total >= maxCount {
                return maxCount
            }
            let retWidth = CountNullabilityWidthBounded(fp.ReturnType, maxCount, depth + 1, &memo)
            total = if retWidth >= maxCount - total {
                maxCount
            } else {
                total + retWidth
            }
            for p in fp.ParameterTypes {
                if total >= maxCount {
                    return maxCount
                }
                let child = CountNullabilityWidthBounded(p, maxCount, depth + 1, &memo)
                total = if child >= maxCount - total {
                    maxCount
                } else {
                    total + child
                }
            }
            return total
        }
        if current is ConstructedMetadataTypeSymbol con {
            if con.TypeArguments.Length == 1 && MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                con.Definition,
                "System.Nullable`1"
            ) {
                return CountNullabilityWidthBounded(con.TypeArguments[0], maxCount, depth + 1, &memo)
            }
            var total = 1
            for arg in con.TypeArguments {
                if total >= maxCount {
                    return maxCount
                }
                let child = CountNullabilityWidthBounded(arg, maxCount, depth + 1, &memo)
                total = if child >= maxCount - total {
                    maxCount
                } else {
                    total + child
                }
            }
            return total
        }
        if current is MetadataArrayTypeSymbol metaArr {
            let elem = CountNullabilityWidthBounded(metaArr.ElementType, maxCount, depth + 1, &memo)
            return if elem >= maxCount - 1 {
                maxCount
            } else {
                1 + elem
            }
        }
        if current is MetadataFunctionPointerTypeSymbol metaFp {
            // Function pointers occupy an explicit oblivious (`0`) placeholder byte followed by return & parameter positions.
            var total = 1
            if total >= maxCount {
                return maxCount
            }
            let retWidth = CountNullabilityWidthBounded(metaFp.ReturnType, maxCount, depth + 1, &memo)
            total = if retWidth >= maxCount - total {
                maxCount
            } else {
                total + retWidth
            }
            for p in metaFp.ParameterTypes {
                if total >= maxCount {
                    return maxCount
                }
                let child = CountNullabilityWidthBounded(p, maxCount, depth + 1, &memo)
                total = if child >= maxCount - total {
                    maxCount
                } else {
                    total + child
                }
            }
            return total
        }
        if current is SliceTypeSymbol slice {
            let elem = CountNullabilityWidthBounded(slice.ElementType, maxCount, depth + 1, &memo)
            return if elem >= maxCount - 1 {
                maxCount
            } else {
                1 + elem
            }
        }
        if current is ArrayTypeSymbol arr {
            let elem = CountNullabilityWidthBounded(arr.ElementType, maxCount, depth + 1, &memo)
            return if elem >= maxCount - 1 {
                maxCount
            } else {
                1 + elem
            }
        }
        if current is RectangularArrayTypeSymbol rect {
            let elem = CountNullabilityWidthBounded(rect.ElementType, maxCount, depth + 1, &memo)
            return if elem >= maxCount - 1 {
                maxCount
            } else {
                1 + elem
            }
        }
        if current is SequenceTypeSymbol seq {
            let elem = CountNullabilityWidthBounded(seq.ElementType, maxCount, depth + 1, &memo)
            return if elem >= maxCount - 1 {
                maxCount
            } else {
                1 + elem
            }
        }
        if current is AsyncSequenceTypeSymbol aseq {
            let elem = CountNullabilityWidthBounded(aseq.ElementType, maxCount, depth + 1, &memo)
            return if elem >= maxCount - 1 {
                maxCount
            } else {
                1 + elem
            }
        }
        if current is ChannelTypeSymbol ch {
            let elem = CountNullabilityWidthBounded(ch.ElementType, maxCount, depth + 1, &memo)
            return if elem >= maxCount - 1 {
                maxCount
            } else {
                1 + elem
            }
        }
        if current is MapTypeSymbol map_ {
            var total = 1
            let kw = CountNullabilityWidthBounded(map_.KeyType, maxCount, depth + 1, &memo)
            total = if kw >= maxCount - total {
                maxCount
            } else {
                total + kw
            }
            if total >= maxCount {
                return maxCount
            }
            let vw = CountNullabilityWidthBounded(map_.ValueType, maxCount, depth + 1, &memo)
            return if vw >= maxCount - total {
                maxCount
            } else {
                total + vw
            }
        }
        if current is TupleTypeSymbol tuple {
            // Each 7-element ValueTuple chunk contributes 1 leading 0-placeholder byte plus its elements.
            if tuple.ElementTypes.IsDefaultOrEmpty {
                return 1
            }
            var total = 0
            for var i = 0; i < tuple.ElementTypes.Length; i++ {
                if i % 7 == 0 {
                    total++
                    if total >= maxCount {
                        return maxCount
                    }
                }
                let ew = CountNullabilityWidthBounded(tuple.ElementTypes[i], maxCount, depth + 1, &memo)
                total = if ew >= maxCount - total {
                    maxCount
                } else {
                    total + ew
                }
                if total >= maxCount {
                    return maxCount
                }
            }
            return total
        }
        if current is FunctionTypeSymbol fn {
            var total = 1
            for p in fn.ParameterTypes {
                if total >= maxCount {
                    return maxCount
                }
                let pw = CountNullabilityWidthBounded(p, maxCount, depth + 1, &memo)
                total = if pw >= maxCount - total {
                    maxCount
                } else {
                    total + pw
                }
            }
            if total < maxCount && !MetadataTypeSymbolQueries.IsVoidType(fn.ReturnType) {
                let rw = CountNullabilityWidthBounded(fn.ReturnType, maxCount, depth + 1, &memo)
                total = if rw >= maxCount - total {
                    maxCount
                } else {
                    total + rw
                }
            }
            return total
        }
        if current is MetadataTypeSymbol metaLeaf {
            return if metaLeaf.Kinds.IsValueType {
                0
            } else {
                1
            }
        }
        if current is TypeParameterSymbol {
            // Every generic parameter (including `struct`-constrained ones) occupies 1 metadata flag slot.
            return 1
        }
        if current is StructSymbol s {
            let isGeneric = !s.TypeArguments.IsDefaultOrEmpty || !s.TypeParameters.IsDefaultOrEmpty
            var total = if s.IsClass || isGeneric {
                1
            } else {
                0
            }
            if !s.TypeArguments.IsDefaultOrEmpty {
                for arg in s.TypeArguments {
                    if total >= maxCount {
                        return maxCount
                    }
                    let aw = CountNullabilityWidthBounded(arg, maxCount, depth + 1, &memo)
                    total = if aw >= maxCount - total {
                        maxCount
                    } else {
                        total + aw
                    }
                }
            } else if !s.TypeParameters.IsDefaultOrEmpty {
                for tp in s.TypeParameters {
                    if total >= maxCount {
                        return maxCount
                    }
                    let tw = CountNullabilityWidthBounded(tp, maxCount, depth + 1, &memo)
                    total = if tw >= maxCount - total {
                        maxCount
                    } else {
                        total + tw
                    }
                }
            }
            return total
        }
        if current is InterfaceSymbol iface {
            var total = 1
            let ifaceArgs = GSharp.Core.CodeAnalysis.Binding.Conversion.GetEffectiveInterfaceTypeArguments(iface)
            for arg in ifaceArgs {
                if total >= maxCount {
                    return maxCount
                }
                let aw = CountNullabilityWidthBounded(arg, maxCount, depth + 1, &memo)
                total = if aw >= maxCount - total {
                    maxCount
                } else {
                    total + aw
                }
            }
            return total
        }
        if current is DelegateTypeSymbol del {
            var total = 1
            if !del.TypeArguments.IsDefaultOrEmpty {
                for arg in del.TypeArguments {
                    if total >= maxCount {
                        return maxCount
                    }
                    let aw = CountNullabilityWidthBounded(arg, maxCount, depth + 1, &memo)
                    total = if aw >= maxCount - total {
                        maxCount
                    } else {
                        total + aw
                    }
                }
            }
            return total
        }
        if current is ImportedTypeSymbol imp {
            let clr = imp.Type
            if clr.IsGenericParameter {
                return 1
            }
            if !imp.TypeArguments.IsDefaultOrEmpty {
                var total = 1
                for arg in imp.TypeArguments {
                    if total >= maxCount {
                        return maxCount
                    }
                    let aw = CountNullabilityWidthBounded(arg, maxCount, depth + 1, &memo)
                    total = if aw >= maxCount - total {
                        maxCount
                    } else {
                        total + aw
                    }
                }
                return total
            }
            let clrCount = ClrNullability.CountNullabilityBytes(clr)
            return if clrCount >= maxCount {
                maxCount
            } else {
                clrCount
            }
        }
        if current is EnumSymbol {
            return 0
        }
        if MetadataTypeSymbolQueries.IsVoidType(current) {
            return 0
        }
        if LayoutHostTypes.TryGetSpecialType(current) != SpecialType.None {
            return if MetadataTypeSymbolQueries.IsValueType(current) {
                0
            } else {
                1
            }
        }
        let fallback = NullableFlagsBuilder.Build(current).Length
        return if fallback >= maxCount {
            maxCount
        } else {
            fallback
        }
    }

    shared {
        /// Issue #4159: grafts tuple element names from [`source`](paramref)
        /// (the naive, name-bearing symbolic type — see
        /// (cref:TypeSymbol.ContainsNamedTupleElements)) onto
        /// [`target`](paramref) (the flags-derived, nullability-correct but
        /// unnamed type built by (cref:ClrNullability.SymbolFromFlagsOffset)),
        /// recursing through every shape the CLR-import symbol tree can produce.
        ///
        /// A prior version of this method only matched a tuple sitting DIRECTLY at
        /// the top of the position being merged (optionally under one
        /// `Nullable` wrapper) — so a named tuple nested one level deeper,
        /// e.g. `IReadOnlyList[(string Key, string? Value)]` reached through
        /// an `async Task[...]` return, was silently left unnamed: this
        /// method returned [`target`](paramref) unchanged because the
        /// top-level shape ((cref:ImportedTypeSymbol)) didn't match either
        /// pattern, even though (cref:TypeSymbol.ContainsNamedTupleElements)
        /// (which recurses) correctly said "yes, look deeper" to the caller.
        /// @param source The naive, name-bearing symbolic type at this position.
        /// @param target The flags-derived, correctly-nullable but unnamed type at this position.
        /// @returns [`target`](paramref)'s shape with tuple names grafted in wherever [`source`](paramref) has
        /// them.
        private func TransferTupleNames(source TypeSymbol, target TypeSymbol) TypeSymbol {
            // Issue #4159 (Copilot review finding on this PR): `target` alone
            // decides whether this position is nullable — `source` is the
            // naive, pre-flags symbolic tree and, unlike `target`, does NOT
            // reliably wrap a nullable REFERENCE type (e.g. an argument typed
            // `IReadOnlyList[...]?`) in `NullableTypeSymbol`, since determining
            // reference nullability is exactly the flags-based job `target`'s
            // own construction (`ClrNullability.SymbolFromFlagsOffset`) does
            // that `source`'s construction does not. Requiring BOTH sides
            // wrapped — the previous condition — only ever fired for a
            // genuine value-type `Nullable[T]` (where raw CLR reflection alone
            // already makes `source` nullable-wrapped too) and silently
            // skipped grafting whenever `target` was nullable-wrapped ONLY
            // because of `[NullableAttribute]` metadata, dropping tuple names
            // one level under a nullable reference generic argument (e.g.
            // `Task[IReadOnlyList[(...)]?]`). Unwrap `source` too when it
            // happens to also be wrapped (preserves the original value-type
            // behavior exactly); otherwise recurse with `source` itself
            // against `target`'s underlying type.
            if target is NullableTypeSymbol targetNullable {
                let sourceForUnderlying = if source is NullableTypeSymbol namedNullable {
                    namedNullable.UnderlyingType
                } else {
                    source
                }
                return NullableTypeSymbol.Get(TransferTupleNames(sourceForUnderlying, targetNullable.UnderlyingType))
            }
            if source is TupleTypeSymbol namedTuple &&
                target is TupleTypeSymbol unnamedTuple &&
                namedTuple.Arity == unnamedTuple.Arity {
                let elements = ImmutableArray.CreateBuilder[TypeSymbol](unnamedTuple.ElementTypes.Length)
                for var i = 0; i < unnamedTuple.ElementTypes.Length; i++ {
                    elements.Add(TransferTupleNames(namedTuple.ElementTypes[i], unnamedTuple.ElementTypes[i]))
                }
                return if unnamedTuple.HasNames {
                    TupleTypeSymbol.Get(elements.MoveToImmutable(), unnamedTuple.ElementNames)
                } else {
                    TupleTypeSymbol.Get(elements.MoveToImmutable(), namedTuple.ElementNames)
                }
            }
            if source is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}} namedImported &&
                target is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}} unnamedImported &&
                unnamedImported.Type is Type unnamedImportedClr &&
                namedImported.TypeArguments.Length == unnamedImported.TypeArguments.Length &&
                TypeSymbol.ContainsNamedTupleElements(namedImported) {
                let arguments = ImmutableArray.CreateBuilder[TypeSymbol](unnamedImported.TypeArguments.Length)
                for var i = 0; i < unnamedImported.TypeArguments.Length; i++ {
                    arguments.Add(TransferTupleNames(namedImported.TypeArguments[i], unnamedImported.TypeArguments[i]))
                }
                return ImportedTypeSymbol.GetConstructed(
                    unnamedImportedClr,
                    unnamedImported.OpenDefinition ?? namedImported.OpenDefinition,
                    arguments.MoveToImmutable()
                )
            }
            // Issue #4159: `target` at a NESTED generic position (e.g. the
            // `IReadOnlyList[...]` argument of `Task[IReadOnlyList[...]]`) is
            // usually LAZY — `ClrNullability.SymbolFromFlagsOffset` wraps a
            // "plain" (`ImportedTypeSymbol.Get`, EMPTY `TypeArguments`) symbol in
            // a `NullabilityAnnotatedTypeSymbol` carrying only a sliced flags
            // array, deferring each argument's own nullability/name derivation
            // to `GetTypeArgumentSymbol`/`GetTypeArgumentSymbolForClrType` rather
            // than eagerly rebuilding the whole subtree. The two `ImportedTypeSymbol`
            // cases above never fire here because `target` isn't directly an
            // `ImportedTypeSymbol` — it's this wrapper — and neither `source`
            // (the eagerly name-rebuilt symbolic argument) is lazy the same way.
            // Materialize `target` into a fully eager `ImportedTypeSymbol` by
            // deriving each of ITS generic arguments (nullability-correct, via
            // its own accessor) and grafting `source`'s corresponding argument's
            // names onto each, one recursive level at a time.
            if target is NullabilityAnnotatedTypeSymbol annotatedTarget &&
                source is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}} namedSourceGeneric &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(annotatedTarget, out var annotatedTargetClr) &&
                annotatedTargetClr.IsGenericType &&
                !annotatedTargetClr.IsGenericTypeDefinition &&
                TypeSymbol.ContainsNamedTupleElements(namedSourceGeneric) {
                let clrArguments = annotatedTargetClr.GetGenericArguments()
                if namedSourceGeneric.TypeArguments.Length == clrArguments.Length {
                    let openDefinition = (annotatedTarget.BaseType as ImportedTypeSymbol)?.OpenDefinition ??
                        annotatedTargetClr.GetGenericTypeDefinition()
                    let arguments = ImmutableArray.CreateBuilder[TypeSymbol](clrArguments.Length)
                    for var i = 0; i < clrArguments.Length; i++ {
                        let materialized = annotatedTarget.GetTypeArgumentSymbol(i)
                        arguments.Add(TransferTupleNames(namedSourceGeneric.TypeArguments[i], materialized))
                    }
                    return ImportedTypeSymbol.GetConstructed(
                        annotatedTargetClr,
                        openDefinition,
                        arguments.MoveToImmutable()
                    )
                }
            }
            if source is SliceTypeSymbol namedSlice && target is SliceTypeSymbol unnamedSlice {
                return SliceTypeSymbol.Get(TransferTupleNames(namedSlice.ElementType, unnamedSlice.ElementType))
            }
            if source is ArrayTypeSymbol namedArray &&
                target is ArrayTypeSymbol unnamedArray &&
                namedArray.Length == unnamedArray.Length {
                return ArrayTypeSymbol.Get(
                    TransferTupleNames(namedArray.ElementType, unnamedArray.ElementType),
                    unnamedArray.Length
                )
            }
            if source is RectangularArrayTypeSymbol namedRectangular &&
                target is RectangularArrayTypeSymbol unnamedRectangular &&
                namedRectangular.Rank == unnamedRectangular.Rank {
                return RectangularArrayTypeSymbol.Get(
                    TransferTupleNames(namedRectangular.ElementType, unnamedRectangular.ElementType),
                    unnamedRectangular.Rank
                )
            }
            return target
        }
    }
}
