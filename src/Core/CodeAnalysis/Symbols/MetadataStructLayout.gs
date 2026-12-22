// <copyright file="MetadataStructLayout.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

/// Compact representation of one or more uniformly strided byte intervals inside a struct layout (ADR-0209 Q30).
internal class MetadataByteRange {
    internal init(start int64, length int64, stride int64, count int32) {
        Start = start
        Length = length
        Stride = stride
        Count = count
    }

    internal prop Start int64

    internal prop Length int64

    internal prop Stride int64

    internal prop Count int32

    internal prop End int64 -> Start + int64(Count - 1) * Stride + Length

    internal func Shift(offset int32) MetadataByteRange -> MetadataByteRange(
        Start + int64(offset),
        Length,
        Stride,
        Count
    )

    internal func IsAlignedTo(pointerSize int32) bool -> Start % int64(pointerSize) == 0 &&
        (Count <= 1 || Stride % int64(pointerSize) == 0)

    shared {
        private const MaxOverlapIterations int32 = 4096
        private const MaxAggregateOverlapSteps int32 = 65536
        internal const MaxNormalizedRanges int32 = 4096

        /// Tests whether any range in [`gcRanges`](paramref) overlaps any range in [`nonRefRanges`](paramref).
        /// Uses an O(R + N) sorted two-pointer sweep for single intervals and a bounded aggregate step budget
        /// for strided pairs, failing closed (`false`) if the budget is exceeded.
        internal func TryAnyOverlap(
            gcRanges ImmutableArray[MetadataByteRange],
            nonRefRanges ImmutableArray[MetadataByteRange],
            out hasOverlap bool
        ) bool {
            hasOverlap = false
            if gcRanges.IsEmpty || nonRefRanges.IsEmpty {
                return true
            }
            // Normalize places all Count == 1 ranges first (sorted and disjoint), followed by strided ranges.
            var gcSingleCount = 0
            while gcSingleCount < gcRanges.Length && gcRanges[gcSingleCount].Count == 1 {
                gcSingleCount++
            }
            var nrSingleCount = 0
            while nrSingleCount < nonRefRanges.Length && nonRefRanges[nrSingleCount].Count == 1 {
                nrSingleCount++
            }

            // O(R + N) two-pointer sweep across sorted disjoint single intervals.
            var gi = 0
            var ni = 0
            while gi < gcSingleCount && ni < nrSingleCount {
                let g = gcRanges[gi]
                let n = nonRefRanges[ni]
                if g.End <= n.Start {
                    gi++
                } else if n.End <= g.Start {
                    ni++
                } else {
                    hasOverlap = true
                    return true
                }
            }

            // Bounded checks involving any strided ranges (strided GC vs all non-ref, single GC vs strided non-ref).
            var remainingBudget = MaxAggregateOverlapSteps
            for var gIdx = gcSingleCount; gIdx < gcRanges.Length; gIdx++ {
                for var nIdx = 0; nIdx < nonRefRanges.Length; nIdx++ {
                    if !TryOverlapsWithBudget(gcRanges[gIdx], nonRefRanges[nIdx], &remainingBudget, out var overlaps) {
                        return false
                    }
                    if overlaps {
                        hasOverlap = true
                        return true
                    }
                }
            }
            for var gIdx = 0; gIdx < gcSingleCount; gIdx++ {
                for var nIdx = nrSingleCount; nIdx < nonRefRanges.Length; nIdx++ {
                    if !TryOverlapsWithBudget(gcRanges[gIdx], nonRefRanges[nIdx], &remainingBudget, out var overlaps) {
                        return false
                    }
                    if overlaps {
                        hasOverlap = true
                        return true
                    }
                }
            }
            return true
        }

        /// Tests whether two byte ranges overlap. Returns `false` (fail closed) only when an unequal-stride
        /// check exceeds the bounded step budget; equal-stride and single-interval checks are exact in O(1).
        internal func TryOverlaps(left MetadataByteRange, right MetadataByteRange, out overlaps bool) bool {
            var budget = MaxOverlapIterations
            return TryOverlapsWithBudget(left, right, &budget, out overlaps)
        }

        private func TryOverlapsWithBudget(
            left MetadataByteRange,
            right MetadataByteRange,
            ref remainingBudget int32,
            out overlaps bool
        ) bool {
            overlaps = false
            if remainingBudget <= 0 {
                return false
            }
            remainingBudget--
            if left.End <= right.Start || right.End <= left.Start {
                return true
            }
            if left.Count == 1 {
                overlaps = SingleOverlaps(left.Start, left.Start + left.Length, right)
                return true
            }
            if right.Count == 1 {
                overlaps = SingleOverlaps(right.Start, right.Start + right.Length, left)
                return true
            }
            if left.Stride == right.Stride {
                // O(1) exact equal-stride check: [s1 + i*S, s1 + i*S + l1) overlaps [s2 + j*S, s2 + j*S + l2)
                // iff d = i - j in [-(c2 - 1), c1 - 1] satisfies s2 - s1 - l1 + 1 <= d*S <= s2 - s1 + l2 - 1.
                let s = left.Stride
                let loNum = right.Start - left.Start - left.Length + 1
                let hiNum = right.Start - left.Start + right.Length - 1
                let dMin = CeilDiv(loNum, s)
                let dMax = FloorDiv(hiNum, s)
                let loBound = Math.Max(dMin, -int64(right.Count - 1))
                let hiBound = Math.Min(dMax, int64(left.Count - 1))
                overlaps = loBound <= hiBound
                return true
            }
            let outer = if left.Count <= right.Count {
                left
            } else {
                right
            }
            let inner = if object.ReferenceEquals(outer, left) {
                right
            } else {
                left
            }
            let minDelta = inner.Start - outer.Start - outer.Length + 1
            let kStart = if minDelta <= 0 {
                int64(0)
            } else {
                (minDelta + outer.Stride - 1) / outer.Stride
            }
            var steps = 0
            for var k = kStart; k < int64(outer.Count); k++ {
                let s = outer.Start + k * outer.Stride
                if s >= inner.End {
                    break
                }
                if SingleOverlaps(s, s + outer.Length, inner) {
                    overlaps = true
                    return true
                }
                steps++
                remainingBudget--
                if steps >= MaxOverlapIterations || remainingBudget <= 0 {
                    return false
                }
            }
            return true
        }

        private func FloorDiv(n int64, d int64) int64 {
            let q = n / d
            let r = n % d
            return if r < 0 {
                q - 1
            } else {
                q
            }
        }

        private func CeilDiv(n int64, d int64) int64 {
            let q = n / d
            let r = n % d
            return if r > 0 {
                q + 1
            } else {
                q
            }
        }

        private func SingleOverlaps(aStart int64, aEnd int64, span MetadataByteRange) bool {
            if aEnd <= span.Start || span.End <= aStart {
                return false
            }
            if span.Count == 1 {
                return true
            }
            let delta = aStart - span.Start - span.Length + 1
            let k = if delta <= 0 {
                int64(0)
            } else {
                (delta + span.Stride - 1) / span.Stride
            }
            return k < int64(span.Count) && span.Start + k * span.Stride < aEnd
        }

        /// Deduplicates and coalesces byte ranges into minimal deterministic intervals.
        internal func Normalize(ranges List[MetadataByteRange]) ImmutableArray[MetadataByteRange] {
            if ranges.Count == 0 {
                return ImmutableArray[MetadataByteRange].Empty
            }
            let singles = List[(Start int64, End int64)]()
            let stridedSet = HashSet[(int64, int64, int64, int32)]()
            let strided = List[MetadataByteRange]()
            for span in ranges {
                if span.Length <= 0 || span.Count <= 0 {
                    continue
                }
                if span.Count == 1 {
                    singles.Add((span.Start, span.Start + span.Length))
                } else if span.Length == span.Stride {
                    let totalLen = int64(span.Count) * span.Stride
                    singles.Add((span.Start, span.Start + totalLen))
                } else if stridedSet.Add((span.Start, span.Length, span.Stride, span.Count)) {
                    strided.Add(span)
                }
            }
            let result = ImmutableArray.CreateBuilder[MetadataByteRange](singles.Count + strided.Count)
            if singles.Count > 0 {
                singles.Sort(
                    (a(Start int64, End int64), b(Start int64, End int64)) -> {
                        let cmp = a.Start.CompareTo(b.Start)
                        return if cmp != 0 {
                            cmp
                        } else {
                            a.End.CompareTo(b.End)
                        }
                    }
                )
                var curStart = singles[0].Start
                var curEnd = singles[0].End
                for var i = 1; i < singles.Count; i++ {
                    let next = singles[i]
                    if next.Start <= curEnd {
                        if next.End > curEnd {
                            curEnd = next.End
                        }
                    } else {
                        if !IsCoveredByAnyStrided(curStart, curEnd, strided) {
                            let len = curEnd - curStart
                            result.Add(MetadataByteRange(curStart, len, len, 1))
                        }
                        curStart = next.Start
                        curEnd = next.End
                    }
                }
                if !IsCoveredByAnyStrided(curStart, curEnd, strided) {
                    let finalLen = curEnd - curStart
                    result.Add(MetadataByteRange(curStart, finalLen, finalLen, 1))
                }
            }
            if strided.Count > 0 {
                strided.Sort(
                    (a MetadataByteRange, b MetadataByteRange) -> {
                        var cmp = a.Start.CompareTo(b.Start)
                        if cmp != 0 {
                            return cmp
                        }
                        cmp = a.Length.CompareTo(b.Length)
                        if cmp != 0 {
                            return cmp
                        }
                        cmp = a.Stride.CompareTo(b.Stride)
                        return if cmp != 0 {
                            cmp
                        } else {
                            a.Count.CompareTo(b.Count)
                        }
                    }
                )
                for span in strided {
                    result.Add(span)
                }
            }
            return result.ToImmutable()
        }

        private func IsCoveredByAnyStrided(start int64, end int64, strided List[MetadataByteRange]) bool {
            for span in strided {
                if start >= span.Start && end <= span.End {
                    let k = (start - span.Start) / span.Stride
                    if k < int64(span.Count) && end <= span.Start + k * span.Stride + span.Length {
                        return true
                    }
                }
            }
            return false
        }

        /// Computes the exact non-reference storage map across `[0, totalSize)` as the complement of the union
        /// of all GC slots, ensuring nested padding bytes are treated as non-reference storage per CoreCLR rules.
        /// Fails closed (`false`) only when heterogeneous strided ranges exceed the exact expansion budget.
        internal func TryComplement(
            gcRanges ImmutableArray[MetadataByteRange],
            totalSize int32,
            out complement ImmutableArray[MetadataByteRange]
        ) bool {
            let size64 = int64(totalSize)
            if size64 <= 0 {
                complement = ImmutableArray[MetadataByteRange].Empty
                return true
            }
            if gcRanges.IsEmpty {
                complement = ImmutableArray.Create(MetadataByteRange(0, size64, size64, 1))
                return true
            }
            var allSingle = true
            var totalExpanded int64 = 0
            for span in gcRanges {
                if span.Count > 1 {
                    allSingle = false
                }
                totalExpanded += int64(span.Count)
            }
            if allSingle {
                complement = ComplementNormalizedSingles(gcRanges, size64)
                return true
            }
            // Fast exact O(K) path when all GC ranges share one uniform periodic window (e.g. a single
            // InlineArray of a multi-slot struct, even for very large inline-array lengths).
            if TryComplementCommonPeriod(gcRanges, size64, out complement) {
                return true
            }
            if totalExpanded > 4096 {
                complement = ImmutableArray[MetadataByteRange].Empty
                return false
            }
            let expanded = List[MetadataByteRange](int32(totalExpanded))
            for span in gcRanges {
                for var k = 0; k < span.Count; k++ {
                    let s = span.Start + int64(k) * span.Stride
                    expanded.Add(MetadataByteRange(s, span.Length, span.Length, 1))
                }
            }
            complement = ComplementNormalizedSingles(Normalize(expanded), size64)
            return true
        }

        private func ComplementNormalizedSingles(
            sortedDisjoint ImmutableArray[MetadataByteRange],
            size64 int64
        ) ImmutableArray[MetadataByteRange] {
            let comp = ImmutableArray.CreateBuilder[MetadataByteRange](sortedDisjoint.Length + 1)
            var cursor int64 = 0
            for span in sortedDisjoint {
                if span.Start > cursor {
                    let gap = span.Start - cursor
                    comp.Add(MetadataByteRange(cursor, gap, gap, 1))
                }
                if span.End > cursor {
                    cursor = span.End
                }
            }
            if cursor < size64 {
                let tail = size64 - cursor
                comp.Add(MetadataByteRange(cursor, tail, tail, 1))
            }
            return comp.ToImmutable()
        }

        private func TryComplementCommonPeriod(
            gcRanges ImmutableArray[MetadataByteRange],
            size64 int64,
            out complement ImmutableArray[MetadataByteRange]
        ) bool {
            complement = ImmutableArray[MetadataByteRange].Empty
            let commonStride = gcRanges[0].Stride
            let commonCount = gcRanges[0].Count
            if commonCount <= 1 || commonStride <= 0 {
                return false
            }
            var minStart = gcRanges[0].Start
            var maxEndInPeriod = gcRanges[0].Start + gcRanges[0].Length
            for span in gcRanges {
                if span.Count != commonCount || span.Stride != commonStride {
                    return false
                }
                if span.Start < minStart {
                    minStart = span.Start
                }
                let firstEnd = span.Start + span.Length
                if firstEnd > maxEndInPeriod {
                    maxEndInPeriod = firstEnd
                }
            }
            // Choose a period origin inside [originLo, originHi] so every range's first slot lies in
            // [origin, origin + commonStride) and all `commonCount` periods fit inside [0, size64).
            let originLo = Math.Max(int64(0), maxEndInPeriod - commonStride)
            let originHi = Math.Min(minStart, size64 - int64(commonCount) * commonStride)
            if originLo > originHi {
                return false
            }
            let periodOrigin = originLo
            let periodEnd = periodOrigin + int64(commonCount) * commonStride
            let withinPeriod = List[MetadataByteRange](gcRanges.Length)
            for span in gcRanges {
                let relStart = span.Start - periodOrigin
                if relStart < 0 || relStart + span.Length > commonStride {
                    return false
                }
                withinPeriod.Add(MetadataByteRange(relStart, span.Length, span.Length, 1))
            }
            let periodNonRef = ComplementNormalizedSingles(Normalize(withinPeriod), commonStride)
            let combined = List[MetadataByteRange](periodNonRef.Length + 2)
            if periodOrigin > 0 {
                combined.Add(MetadataByteRange(0, periodOrigin, periodOrigin, 1))
            }
            for gap in periodNonRef {
                combined.Add(MetadataByteRange(periodOrigin + gap.Start, gap.Length, commonStride, commonCount))
            }
            if periodEnd < size64 {
                let tail = size64 - periodEnd
                combined.Add(MetadataByteRange(periodEnd, tail, tail, 1))
            }
            complement = Normalize(combined)
            return true
        }
    }
}

/// Computed storage layout for one instance field inside a struct (ADR-0209 Q30).
internal class MetadataFieldLayout {
    internal init(name string, offset int32, size int32, alignment int32, fieldType TypeSymbol) {
        Name = name
        Offset = offset
        Size = size
        Alignment = alignment
        FieldType = fieldType
    }

    internal prop Name string

    internal prop Offset int32

    internal prop Size int32

    internal prop Alignment int32

    internal prop FieldType TypeSymbol
}

/// Computed symbolic storage layout for a value type (ADR-0209 Q30).
internal class MetadataComputedLayout {
    internal init(
        size int32,
        alignment int32,
        kind LayoutKind,
        packingSize int32,
        explicitSize int32,
        containsReferences bool,
        isInlineArray bool,
        inlineArrayLength int32,
        fields ImmutableArray[MetadataFieldLayout],
        gcSlotRanges ImmutableArray[MetadataByteRange] = default(ImmutableArray[MetadataByteRange]),
        nonReferenceRanges ImmutableArray[MetadataByteRange] = default(ImmutableArray[MetadataByteRange])
    ) {
        Size = size
        Alignment = alignment
        Kind = kind
        PackingSize = packingSize
        ExplicitSize = explicitSize
        ContainsReferences = containsReferences
        IsInlineArray = isInlineArray
        InlineArrayLength = inlineArrayLength
        Fields = fields
        GcSlotRanges = if gcSlotRanges.IsDefault {
            ImmutableArray[MetadataByteRange].Empty
        } else {
            gcSlotRanges
        }
        NonReferenceRanges = if nonReferenceRanges.IsDefault {
            if !containsReferences && size > 0 {
                ImmutableArray.Create(MetadataByteRange(0, int64(size), int64(size), 1))
            } else {
                ImmutableArray[MetadataByteRange].Empty
            }
        } else {
            nonReferenceRanges
        }
    }

    internal prop Size int32

    internal prop Alignment int32

    internal prop Kind LayoutKind

    internal prop PackingSize int32

    internal prop ExplicitSize int32

    internal prop ContainsReferences bool

    internal prop IsInlineArray bool

    internal prop InlineArrayLength int32

    internal prop Fields ImmutableArray[MetadataFieldLayout]

    internal prop GcSlotRanges ImmutableArray[MetadataByteRange]

    internal prop NonReferenceRanges ImmutableArray[MetadataByteRange]
}

/// Pure, reflection-free symbolic struct layout calculator and handle-backed blittability classifier
/// (ADR-0209 sections 7 and 8, row Q30).
/// @remarks Never invokes `Marshal.SizeOf`, `Type.GetType`, `MakeGenericType`, or host runtime reflection.
/// Supports built-in primitives, enums, pointers, function pointers, `Nullable[T]`, `TupleTypeSymbol`,
/// `[InlineArray(N)]`, fixed buffers, source `StructSymbol`, and handle-backed `MetadataTypeSymbol` /
/// `ConstructedMetadataTypeSymbol` across both 32-bit and 64-bit target pointer sizes.
internal shared class MetadataStructLayout {
    private const MaxLayoutRecursionDepth int32 = 64

    /// Computes the unmanaged (reference-free, fixed-layout) storage size, alignment, and field offsets of
    /// [`type`](paramref).
    /// @param type The type symbol to measure.
    /// @param layout The computed layout on success.
    /// @param pointerSize Target pointer size in bytes (`4` or `8`; `0` defaults to `nint.Size`).
    /// @param context Optional compilation import context for consumer-dependent generic constructions.
    /// @returns `true` when [`type`](paramref) has a deterministic unmanaged storage layout.
    internal func TryComputeUnmanagedLayout(
        type TypeSymbol?,
        out layout MetadataComputedLayout?,
        pointerSize int32 = 0,
        context CompilationImportContext? = nil
    ) bool -> TryComputeLayout(
        type,
        out layout,
        pointerSize: pointerSize,
        allowManagedReferences: false,
        context: context
    )

    /// Computes the symbolic storage layout of [`type`](paramref).
    /// @param type The type symbol to measure.
    /// @param layout The computed layout on success.
    /// @param pointerSize Target pointer size in bytes (`4` or `8`; `0` defaults to `nint.Size`).
    /// @param allowManagedReferences When `true`, managed object references measure as pointer-sized slots (interior `byref` / `ref T` fields fail closed).
    /// @param context Optional compilation import context for consumer-dependent generic constructions.
    /// @returns `true` when [`type`](paramref) has a deterministic layout under the selected mode.
    internal func TryComputeLayout(
        type TypeSymbol?,
        out layout MetadataComputedLayout?,
        pointerSize int32 = 0,
        allowManagedReferences bool = false,
        context CompilationImportContext? = nil
    ) bool {
        layout = nil
        let effectivePointerSize = if pointerSize == 0 {
            nint.Size
        } else {
            pointerSize
        }
        if effectivePointerSize != 4 && effectivePointerSize != 8 {
            return false
        }
        if type == nil {
            return false
        }
        let visiting = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        let memo = Dictionary[TypeSymbol, MetadataComputedLayout?](ReferenceEqualityComparer.Instance)
        return TryComputeLayoutCore(
            type,
            effectivePointerSize,
            allowManagedReferences,
            context,
            visiting,
            memo,
            depth: 0,
            isTopLevel: true,
            out layout
        )
    }

    /// Returns the primitive storage size and natural alignment for a built-in value-type (cref:SpecialType).
    internal func TryGetPrimitiveLayout(
        special SpecialType,
        pointerSize int32,
        out size int32,
        out alignment int32
    ) bool {
        switch special {
            case SpecialType.Boolean {
                size = 1
                alignment = 1
                return true
            }
            case SpecialType.SByte {
                size = 1
                alignment = 1
                return true
            }
            case SpecialType.Byte {
                size = 1
                alignment = 1
                return true
            }
            case SpecialType.Char {
                size = 2
                alignment = 2
                return true
            }
            case SpecialType.Int16 {
                size = 2
                alignment = 2
                return true
            }
            case SpecialType.UInt16 {
                size = 2
                alignment = 2
                return true
            }
            case SpecialType.Int32 {
                size = 4
                alignment = 4
                return true
            }
            case SpecialType.UInt32 {
                size = 4
                alignment = 4
                return true
            }
            case SpecialType.Single {
                size = 4
                alignment = 4
                return true
            }
            case SpecialType.Int64 {
                size = 8
                alignment = 8
                return true
            }
            case SpecialType.UInt64 {
                size = 8
                alignment = 8
                return true
            }
            case SpecialType.Double {
                size = 8
                alignment = 8
                return true
            }
            case SpecialType.Decimal {
                size = 16
                alignment = 8
                return true
            }
            case SpecialType.IntPtr {
                size = pointerSize
                alignment = pointerSize
                return true
            }
            case SpecialType.UIntPtr {
                size = pointerSize
                alignment = pointerSize
                return true
            }
            default {
                size = 0
                alignment = 0
                return false
            }
        }
    }

    /// Returns the primitive storage size and natural alignment for a built-in value-type (cref:TypeSymbol).
    internal func TryGetPrimitiveLayout(type TypeSymbol, pointerSize int32, out size int32, out alignment int32) bool {
        let special = GetBuiltInSpecialType(type)
        return TryGetPrimitiveLayout(special, pointerSize, out size, out alignment)
    }

    /// Returns the (cref:SpecialType) tag of a built-in (cref:TypeSymbol) or well-known core-library
    /// (cref:MetadataTypeSymbol), or (cref:SpecialType.None).
    internal func GetBuiltInSpecialType(type TypeSymbol) SpecialType {
        let direct = LayoutHostTypes.TryGetSpecialType(type)
        if direct != SpecialType.None {
            return direct
        }
        if type is MetadataTypeSymbol metadataType && metadataType.Module.IsCoreLibrary {
            let set = metadataType.Module.Set
            for candidate in BuiltInSpecialTypes {
                if set.IsWellKnown(metadataType.Module, metadataType.Handle, candidate) {
                    return candidate
                }
            }
        }
        return SpecialType.None
    }

    internal func ClassifyUnmanagedCallbackSourceField(field FieldSymbol, charSet CharSet) bool? ->
    ClassifyUnmanagedCallbackSourceField(field, field.Type, charSet)

    internal func ClassifyUnmanagedCallbackSourceField(field FieldSymbol, type TypeSymbol, charSet CharSet) bool? {
        let attr = KnownAttributes.FindMarshalAs(KnownAttributes.GetFieldMarshallingAttributes(field))
        var nativeType = -1
        if attr != nil {
            nativeType = -2
            let value = attr.GetConstructorArgument(0, "unmanagedType")?.Value
            if value != nil && KnownAttributes.TryConvertAttributeEnum[UnmanagedType](value, out var kind) {
                nativeType = int32(kind)
            }
        }
        return ClassifyUnmanagedCallbackField(type, nativeType, charSet)
    }

    /// Classifies a callback struct field, or returns nil when its value type needs recursive classification.
    internal func ClassifyUnmanagedCallbackField(type TypeSymbol, nativeType int32, charSet CharSet) bool? {
        let unwrapped = MetadataModifiers.Strip(type.StripTopLevelPlatform())
        // The legacy CLR type of a nullable symbol can be its underlying enum, not its emitted Nullable<T>.
        if unwrapped.IsStatedNullable || NullableLifting.IsAnyValueTypeNullable(unwrapped) {
            return false
        }
        var special = GetBuiltInSpecialType(unwrapped)
        if unwrapped is EnumSymbol sourceEnum {
            special = GetBuiltInSpecialType(sourceEnum.UnderlyingType)
        } else if unwrapped is MetadataTypeSymbol metadataEnum && metadataEnum.Kinds.IsEnum {
            if !LayoutHostTypes.TryGetEnumUnderlyingType(metadataEnum, out var underlying) || underlying == nil {
                return false
            }
            special = GetBuiltInSpecialType(underlying)
        } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var clr) && clr.IsEnum {
            special = switch clr.GetEnumUnderlyingType().FullName {
                case "System.SByte": SpecialType.SByte
                case "System.Byte": SpecialType.Byte
                case "System.Int16": SpecialType.Int16
                case "System.UInt16": SpecialType.UInt16
                case "System.Int32": SpecialType.Int32
                case "System.UInt32": SpecialType.UInt32
                case "System.Int64": SpecialType.Int64
                case "System.UInt64": SpecialType.UInt64
                default: SpecialType.None
            }
        }
        let unspecified = nativeType == -1
        switch special {
            case SpecialType.Char {
                // Auto depends on the runtime OS, which may differ from the build host (#6598).
                return nativeType == int32(UnmanagedType.I2) ||
                    nativeType == int32(UnmanagedType.U2) ||
                    (unspecified && charSet == CharSet.Unicode)
            }
            case SpecialType.SByte, SpecialType.Byte {
                return unspecified || nativeType == int32(UnmanagedType.I1) || nativeType == int32(UnmanagedType.U1)
            }
            case SpecialType.Int16, SpecialType.UInt16 {
                return unspecified || nativeType == int32(UnmanagedType.I2) || nativeType == int32(UnmanagedType.U2)
            }
            case SpecialType.Int32, SpecialType.UInt32 {
                return unspecified ||
                    nativeType == int32(UnmanagedType.I4) ||
                    nativeType == int32(UnmanagedType.U4) ||
                    nativeType == int32(UnmanagedType.Error)
            }
            case SpecialType.Int64, SpecialType.UInt64 {
                return unspecified || nativeType == int32(UnmanagedType.I8) || nativeType == int32(UnmanagedType.U8)
            }
            case SpecialType.IntPtr, SpecialType.UIntPtr {
                return unspecified ||
                    nativeType == int32(UnmanagedType.SysInt) ||
                    nativeType == int32(UnmanagedType.SysUInt)
            }
            case SpecialType.Single {
                return unspecified || nativeType == int32(UnmanagedType.R4)
            }
            case SpecialType.Double {
                return unspecified || nativeType == int32(UnmanagedType.R8)
            }
            case SpecialType.None { }
            default {
                return false
            }
        }
        if unwrapped is PointerTypeSymbol {
            return unspecified
        }
        if unwrapped is FunctionPointerTypeSymbol or MetadataFunctionPointerTypeSymbol {
            return unspecified || nativeType == int32(UnmanagedType.FunctionPtr)
        }
        return if unspecified || nativeType == int32(UnmanagedType.Struct) {
            nil
        } else {
            false
        }
    }

    /// Returns `true` when [`type`](paramref) is blittable per ADR-0093 §2 without reflection.
    internal func IsBlittable(type TypeSymbol?, context CompilationImportContext? = nil) bool {
        if type == nil {
            return false
        }
        let visiting = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        let memo = Dictionary[TypeSymbol, bool](ReferenceEqualityComparer.Instance)
        var hitDepthLimit = false
        return ClassifyBlittableCore(
            type,
            visiting,
            memo,
            unmanaged: false,
            callback: false,
            context: context,
            depth: 0,
            &hitDepthLimit
        )
    }

    /// Returns `true` when [`type`](paramref) is unmanaged per #1336 without reflection.
    internal func IsUnmanaged(type TypeSymbol?, context CompilationImportContext? = nil) bool {
        if type == nil {
            return false
        }
        let visiting = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        let memo = Dictionary[TypeSymbol, bool](ReferenceEqualityComparer.Instance)
        var hitDepthLimit = false
        return ClassifyBlittableCore(
            type,
            visiting,
            memo,
            unmanaged: true,
            callback: false,
            context: context,
            depth: 0,
            &hitDepthLimit
        )
    }

    /// Internal entry point shared with (cref:BlittableDetector) so mixed source and handle-backed structs share one
    /// cycle-tracking set while keeping completed-result memoization query-local.
    internal func ClassifyHandleBackedType(
        type TypeSymbol,
        visiting HashSet[TypeSymbol],
        unmanaged bool,
        context CompilationImportContext? = nil,
        callback bool = false
    ) bool {
        let memo = Dictionary[TypeSymbol, bool](ReferenceEqualityComparer.Instance)
        var hitDepthLimit = false
        return ClassifyBlittableCore(type, visiting, memo, unmanaged, callback, context, depth: 0, &hitDepthLimit)
    }

    /// Identifies aggregate value structs on handle-backed and source symbols without reading `ClrType`.
    internal func IsValueStruct(type TypeSymbol?) bool {
        if type == nil || type.IsStatedNullable || type is EnumSymbol {
            return false
        }
        let unwrapped = UnwrapNonNullable(type)
        if unwrapped is StructSymbol structSym {
            return !structSym.IsClass
        }
        if unwrapped is MetadataTypeSymbol metadataType {
            if !metadataType.Kinds.IsValueType || metadataType.Kinds.IsEnum {
                return false
            }
            return GetBuiltInSpecialType(metadataType) == SpecialType.None
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            if !def.Kinds.IsValueType || def.Kinds.IsEnum {
                return false
            }
            return !def.Module.Set.IsWellKnown(def.Module, def.Handle, SpecialType.Nullable)
        }
        return false
    }

    private let BuiltInSpecialTypes []SpecialType = []SpecialType{
        SpecialType.Boolean,
        SpecialType.Char,
        SpecialType.SByte,
        SpecialType.Byte,
        SpecialType.Int16,
        SpecialType.UInt16,
        SpecialType.Int32,
        SpecialType.UInt32,
        SpecialType.Int64,
        SpecialType.UInt64,
        SpecialType.IntPtr,
        SpecialType.UIntPtr,
        SpecialType.Single,
        SpecialType.Double,
        SpecialType.Decimal,
        SpecialType.String,
        SpecialType.Object,
        SpecialType.Void
    }

    private func UnwrapNonNullable(type TypeSymbol) TypeSymbol {
        var current = type
        while true {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            return current
        }
    }

    private func TryComputeLayoutCore(
        rawType TypeSymbol,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, MetadataComputedLayout?],
        depth int32,
        isTopLevel bool,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if depth > MaxLayoutRecursionDepth {
            return false
        }
        let type = UnwrapNonNullable(rawType)
        if !isTopLevel && memo.TryGetValue(type, out var cached) {
            layout = cached
            return cached != nil
        }
        let ok = TryComputeLayoutUncached(
            type,
            pointerSize,
            allowManagedReferences,
            context,
            visiting,
            memo,
            depth,
            isTopLevel,
            out layout
        )
        // Store completed results separately from active-path cycle detection (never cache an in-progress cycle node).
        if !isTopLevel && !visiting.Contains(type) {
            memo[type] = if ok {
                layout
            } else {
                nil
            }
        }
        return ok
    }

    private func TryComputeLayoutUncached(
        type TypeSymbol,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, MetadataComputedLayout?],
        depth int32,
        isTopLevel bool,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if type is MissingTypeSymbol ||
            type is TypeParameterSymbol ||
            object.ReferenceEquals(type, TypeSymbol.Error) ||
            object.ReferenceEquals(type, TypeSymbol.Void) ||
            object.ReferenceEquals(type, TypeSymbol.Null) ||
            object.ReferenceEquals(type, TypeSymbol.Never) {
            return false
        }

        // Nullable[T]: value-type nullable is a sequential { bool hasValue; T value; }; reference nullable is a ref.
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return TryComputeNullableLayout(
                type,
                nullableUnderlying,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                memo,
                depth,
                isTopLevel,
                out layout
            )
        }

        // Built-in value primitives (including core-library MetadataTypeSymbol definitions).
        let special = GetBuiltInSpecialType(type)
        if special != SpecialType.None {
            if special == SpecialType.Void {
                return false
            }
            if TryGetPrimitiveLayout(special, pointerSize, out var primSize, out var primAlign) {
                layout = MakeScalarLayout(primSize, primAlign, containsReferences: false)
                return true
            }
            // String / Object are managed references.
            return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
        }

        // Unmanaged pointers and function pointers.
        if type is PointerTypeSymbol || type is FunctionPointerTypeSymbol || type is MetadataFunctionPointerTypeSymbol {
            layout = MakeScalarLayout(pointerSize, pointerSize, containsReferences: false)
            return true
        }

        // Managed interior reference (`byref` / `ref T` field): CoreCLR distinguishes interior byref slots
        // from object-reference slots (e.g., rejecting overlapping `object` and `ref int` at the same offset),
        // so fail closed until separate byref-slot tracking is supported.
        if type is ByRefTypeSymbol {
            return false
        }

        // Source enum.
        if type is EnumSymbol enumSym {
            if TryGetPrimitiveLayout(enumSym.UnderlyingType, pointerSize, out var enumSize, out var enumAlign) {
                layout = MakeScalarLayout(enumSize, enumAlign, containsReferences: false)
                return true
            }
            return false
        }

        // System.ValueTuple uses LayoutKind.Auto in CoreCLR (reordering fields by alignment),
        // so TupleTypeSymbol fails closed consistently with other AutoLayout structs.
        if type is TupleTypeSymbol {
            return false
        }

        // Source StructSymbol.
        if type is StructSymbol structSym {
            if structSym.IsClass {
                return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
            }
            if structSym.IsGenericDefinition {
                return false
            }
            if structSym.IsRefStruct && !allowManagedReferences {
                return false
            }
            return TryComputeSourceStructLayout(
                structSym,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                memo,
                depth,
                out layout
            )
        }

        // Handle-backed MetadataTypeSymbol.
        if type is MetadataTypeSymbol metadataType {
            if !metadataType.Kinds.IsValueType {
                return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
            }
            if metadataType.Kinds.IsEnum {
                return TryComputeMetadataEnumLayout(metadataType, pointerSize, out layout)
            }
            if metadataType.GenericParameters.Length > 0 {
                return false
            }
            if metadataType.IsByRefLike && !allowManagedReferences {
                return false
            }
            return TryComputeMetadataStructLayout(
                metadataType,
                metadataType,
                ImmutableArray[TypeSymbol].Empty,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                memo,
                depth,
                out layout
            )
        }

        // Handle-backed ConstructedMetadataTypeSymbol.
        if type is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            if !def.Kinds.IsValueType {
                return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
            }
            if def.Kinds.IsEnum {
                return TryComputeMetadataEnumLayout(def, pointerSize, out layout)
            }
            if def.IsByRefLike && !allowManagedReferences {
                return false
            }
            if def.TypeParameters.Length != constructed.TypeArguments.Length {
                return false
            }
            for arg in constructed.TypeArguments {
                if ContainsUnboundTypeParameterOrMissing(arg) {
                    return false
                }
            }
            if constructed.TypeArguments.Length == 1 &&
                def.Module.Set.IsWellKnown(def.Module, def.Handle, SpecialType.Nullable) {
                return TryComputeNullableLayout(
                    constructed,
                    constructed.TypeArguments[0],
                    pointerSize,
                    allowManagedReferences,
                    context,
                    visiting,
                    memo,
                    depth,
                    isTopLevel,
                    out layout
                )
            }
            return TryComputeMetadataStructLayout(
                constructed,
                def,
                constructed.TypeArguments,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                memo,
                depth,
                out layout
            )
        }

        // Managed reference composites (arrays, slices, maps, sequences, channels, delegates, interfaces).
        if IsManagedReferenceComposite(type) {
            return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
        }

        return false
    }

    private func TryMakeReferenceLayout(
        pointerSize int32,
        allowManagedReferences bool,
        isTopLevel bool,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if !allowManagedReferences || isTopLevel {
            return false
        }
        layout = MakeScalarLayout(pointerSize, pointerSize, containsReferences: true)
        return true
    }

    private func MakeScalarLayout(size int32, alignment int32, containsReferences bool) MetadataComputedLayout {
        let gcRanges = if containsReferences {
            ImmutableArray.Create(MetadataByteRange(0, int64(size), int64(size), 1))
        } else {
            ImmutableArray[MetadataByteRange].Empty
        }
        let nonRefRanges = if containsReferences {
            ImmutableArray[MetadataByteRange].Empty
        } else {
            ImmutableArray.Create(MetadataByteRange(0, int64(size), int64(size), 1))
        }
        return MetadataComputedLayout(
            size: size,
            alignment: alignment,
            kind: LayoutKind.Sequential,
            packingSize: 0,
            explicitSize: 0,
            containsReferences: containsReferences,
            isInlineArray: false,
            inlineArrayLength: 0,
            fields: ImmutableArray[MetadataFieldLayout].Empty,
            gcSlotRanges: gcRanges,
            nonReferenceRanges: nonRefRanges
        )
    }

    private func TryComputeMetadataEnumLayout(
        enumDef MetadataTypeSymbol,
        pointerSize int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if !LayoutHostTypes.TryGetEnumUnderlyingType(enumDef, out var underlying) || underlying == nil {
            return false
        }
        if TryGetPrimitiveLayout(underlying, pointerSize, out var size, out var align) {
            layout = MakeScalarLayout(size, align, containsReferences: false)
            return true
        }
        return false
    }

    private func TryComputeNullableLayout(
        nullableType TypeSymbol,
        underlying TypeSymbol,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, MetadataComputedLayout?],
        depth int32,
        isTopLevel bool,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        let cleanUnderlying = UnwrapNonNullable(underlying)
        if IsKnownReferenceType(cleanUnderlying) {
            return TryMakeReferenceLayout(pointerSize, allowManagedReferences, isTopLevel, out layout)
        }
        // Value-type Nullable<T> cannot nest another Nullable<T>.
        if cleanUnderlying.IsStatedNullable {
            return false
        }
        if !visiting.Add(nullableType) {
            return false
        }
        try {
            if !TryComputeLayoutCore(
                cleanUnderlying,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                memo,
                depth + 1,
                isTopLevel: false,
                out var inner
            ) ||
                inner == nil {
                return false
            }
            // CoreCLR promotes sequential structs containing GC references (including Nullable<T>) to AutoLayout.
            if inner.ContainsReferences {
                return false
            }
            let align = inner.Alignment
            if !TryAlignUp(1, align, out var valueOffset) {
                return false
            }
            let endOffset = int64(valueOffset) + int64(inner.Size)
            if !TryAlignUp(endOffset, align, out var totalSize) {
                return false
            }
            let fields = ImmutableArray.Create(
                MetadataFieldLayout("hasValue", 0, 1, 1, TypeSymbol.Bool),
                MetadataFieldLayout("value", valueOffset, inner.Size, align, cleanUnderlying)
            )
            layout = MetadataComputedLayout(
                size: totalSize,
                alignment: align,
                kind: LayoutKind.Sequential,
                packingSize: 0,
                explicitSize: 0,
                containsReferences: false,
                isInlineArray: false,
                inlineArrayLength: 0,
                fields: fields
            )
            return true
        } finally {
            visiting.Remove(nullableType)
        }
    }

    private func TryComputeSourceStructLayout(
        structSym StructSymbol,
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, MetadataComputedLayout?],
        depth int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        let meta = structSym.LayoutMetadata
        let kind = meta?.Layout ?? LayoutKind.Sequential
        let pack = meta?.Pack ?? 0
        let explicitSize = meta?.Size ?? 0
        if (kind != LayoutKind.Sequential && kind != LayoutKind.Explicit) ||
            !IsValidPackingSize(pack) ||
            explicitSize < 0 {
            return false
        }
        let inlineValid = TryReadSourceInlineArrayAttribute(
            structSym,
            out var hasInlineArray,
            out var inlineArrayLength
        )
        if hasInlineArray && (!inlineValid || kind == LayoutKind.Explicit || explicitSize != 0) {
            return false
        }
        if !visiting.Add(structSym) {
            return false
        }
        try {
            let fields = List[(Name string, FieldType TypeSymbol, ExplicitOffset int32)]()
            let seenFieldNames = HashSet[string](StringComparer.Ordinal)
            for field in structSym.Fields {
                if field.IsStatic || field.IsConst {
                    continue
                }
                seenFieldNames.Add(field.Name)
                fields.Add((field.Name, field.Type, field.ExplicitOffset ?? -1))
            }
            if !structSym.Properties.IsDefaultOrEmpty {
                for prop_ in structSym.Properties {
                    if !prop_.IsStatic &&
                        !prop_.IsIndexer &&
                        prop_.BackingField is {} backing &&
                        prop_.OwnsBackingField(structSym) &&
                        seenFieldNames.Add(backing.Name) {
                        fields.Add((backing.Name, backing.Type, backing.ExplicitOffset ?? -1))
                    }
                }
            }
            if !structSym.Events.IsDefaultOrEmpty {
                for ev in structSym.Events {
                    if !ev.IsStatic && (ev.IsFieldLike || ev.BackingField != nil) {
                        if ev.BackingField is {} evBacking {
                            if seenFieldNames.Add(evBacking.Name) {
                                fields.Add((evBacking.Name, evBacking.Type, evBacking.ExplicitOffset ?? -1))
                            }
                        } else if !allowManagedReferences {
                            return false
                        } else {
                            fields.Add((ev.Name, TypeSymbol.Object, -1))
                        }
                    }
                }
            }
            if hasInlineArray && fields.Count != 1 {
                return false
            }
            return TryComputeAggregateLayout(
                kind,
                pack,
                explicitSize,
                inlineArrayLength: if hasInlineArray {
                    inlineArrayLength
                } else {
                    0
                },
                fields,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                memo,
                depth + 1,
                out layout
            )
        } finally {
            visiting.Remove(structSym)
        }
    }

    private func TryReadSourceInlineArrayAttribute(
        structSym StructSymbol,
        out hasAttribute bool,
        out length int32
    ) bool {
        hasAttribute = false
        length = 0
        if structSym.Attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in structSym.Attributes {
            let attrType = attr.AttributeType
            let isInlineArray = (
                attrType is MetadataTypeSymbol metaAttr &&
                    MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(
                        metaAttr,
                        "System.Runtime.CompilerServices.InlineArrayAttribute"
                    )
            ) ||
                (
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(attrType, out var attrClr) &&
                        attrClr.IsSameAs(typeof(InlineArrayAttribute))
                )
            if !isInlineArray {
                continue
            }
            hasAttribute = true
            let arg = attr.GetConstructorArgument(0, "length")
            if arg?.Value is int32 parsed && parsed > 0 {
                length = parsed
                return true
            }
            return false
        }
        return false
    }

    private func TryComputeMetadataStructLayout(
        ownerSymbol TypeSymbol,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, MetadataComputedLayout?],
        depth int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if IsUnsupportedIntrinsicLayoutStruct(definition) {
            return false
        }
        let rawLayout = definition.Layout
        if rawLayout == nil {
            return false
        }
        let kind = rawLayout.Kind
        let pack = rawLayout.PackingSize
        let explicitSize = rawLayout.Size
        if (kind != LayoutKind.Sequential && kind != LayoutKind.Explicit) ||
            !IsValidPackingSize(pack) ||
            explicitSize < 0 {
            return false
        }
        let hasInlineArrayAttribute = MetadataAttributes.HasAttribute(
            definition.Module.Reader,
            definition.Handle,
            MetadataAttributes.CompilerServicesNamespace,
            MetadataAttributes.InlineArrayName
        )
        var inlineArrayLength = 0
        if hasInlineArrayAttribute {
            if !definition.TryGetInlineArrayLength(out inlineArrayLength) ||
                kind == LayoutKind.Explicit ||
                explicitSize != 0 {
                return false
            }
        }
        if !visiting.Add(ownerSymbol) {
            return false
        }
        try {
            let set = definition.Module.Set
            let effectiveContext = if context != nil {
                context
            } else if ownerSymbol is ConstructedMetadataTypeSymbol{IsCompilationOwned: true} {
                CompilationImportContext(set, consumerAssemblyName: nil)
            } else {
                default(CompilationImportContext?)
            }
            let typeMap = if typeArguments.IsEmpty {
                MetadataTypeMap.Empty
            } else {
                MetadataTypeMap.ForType(definition, typeArguments)
            }
            let fields = List[(Name string, FieldType TypeSymbol, ExplicitOffset int32)]()
            for field in definition.Fields {
                if (field.Flags & FieldAttributes.Static) != 0 {
                    continue
                }
                let rawFieldType = field.FieldType
                let fieldType = if typeMap.IsEmpty {
                    rawFieldType
                } else {
                    MetadataTypeSubstitution.Substitute(set, rawFieldType, typeMap, effectiveContext)
                }
                fields.Add((field.Name, fieldType, field.FieldOffset))
            }
            if hasInlineArrayAttribute && fields.Count != 1 {
                return false
            }
            return TryComputeAggregateLayout(
                kind,
                pack,
                explicitSize,
                if hasInlineArrayAttribute {
                    inlineArrayLength
                } else {
                    0
                },
                fields,
                pointerSize,
                allowManagedReferences,
                effectiveContext,
                visiting,
                memo,
                depth + 1,
                out layout
            )
        } finally {
            visiting.Remove(ownerSymbol)
        }
    }

    private func TryComputeAggregateLayout(
        kind LayoutKind,
        pack int32,
        explicitSize int32,
        inlineArrayLength int32,
        fields List[(Name string, FieldType TypeSymbol, ExplicitOffset int32)],
        pointerSize int32,
        allowManagedReferences bool,
        context CompilationImportContext?,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, MetadataComputedLayout?],
        depth int32,
        out layout MetadataComputedLayout?
    ) bool {
        layout = nil
        if inlineArrayLength > 0 {
            if fields.Count != 1 || kind == LayoutKind.Explicit || explicitSize != 0 {
                return false
            }
            let elem = fields[0]
            if !TryComputeLayoutCore(
                elem.FieldType,
                pointerSize,
                allowManagedReferences,
                context,
                visiting,
                memo,
                depth,
                isTopLevel: false,
                out var elemLayout
            ) ||
                elemLayout == nil {
                return false
            }
            // Apply CoreCLR's packing limit to both element stride alignment and aggregate alignment,
            // flooring reference-containing inline arrays to pointerSize per methodtablebuilder.cpp.
            var effectiveAlign = EffectiveFieldAlignment(elemLayout.Alignment, pack)
            if elemLayout.ContainsReferences && effectiveAlign < pointerSize {
                effectiveAlign = pointerSize
            }
            if !TryAlignUp(int64(elemLayout.Size), effectiveAlign, out var elementStride) {
                return false
            }
            let total = int64(elementStride) * int64(inlineArrayLength)
            if total <= 0 || total > int64(int32.MaxValue) {
                return false
            }
            var normalizedGc = ImmutableArray[MetadataByteRange].Empty
            var normalizedNonRef = ImmutableArray.Create(MetadataByteRange(0, total, total, 1))
            if elemLayout.ContainsReferences {
                if !MetadataByteRange.TryComplement(elemLayout.GcSlotRanges, elementStride, out var elemNonRef) ||
                    elemNonRef.Length > MetadataByteRange.MaxNormalizedRanges {
                    return false
                }
                if !TryRepeatRanges(elemLayout.GcSlotRanges, elementStride, inlineArrayLength, out var repeatedGc) ||
                    !TryRepeatRanges(elemNonRef, elementStride, inlineArrayLength, out var repeatedNonRef) {
                    return false
                }
                normalizedGc = MetadataByteRange.Normalize(List[MetadataByteRange](repeatedGc))
                normalizedNonRef = MetadataByteRange.Normalize(List[MetadataByteRange](repeatedNonRef))
            }
            let fieldLayout = ImmutableArray.Create(
                MetadataFieldLayout(elem.Name, 0, elemLayout.Size, effectiveAlign, elem.FieldType)
            )
            layout = MetadataComputedLayout(
                size: int32(total),
                alignment: effectiveAlign,
                kind: kind,
                packingSize: pack,
                explicitSize: 0,
                containsReferences: elemLayout.ContainsReferences,
                isInlineArray: true,
                inlineArrayLength: inlineArrayLength,
                fields: fieldLayout,
                gcSlotRanges: normalizedGc,
                nonReferenceRanges: normalizedNonRef
            )
            return true
        }

        let computedFields = ImmutableArray.CreateBuilder[MetadataFieldLayout](fields.Count)
        var maxAlign = 1
        var unpaddedEnd int64 = 0
        var containsRefs = false
        var normalizedGcRanges = ImmutableArray[MetadataByteRange].Empty
        var normalizedNonRefRanges = ImmutableArray[MetadataByteRange].Empty

        if kind == LayoutKind.Sequential {
            var currentOffset int64 = 0
            for field in fields {
                if !TryComputeLayoutCore(
                    field.FieldType,
                    pointerSize,
                    allowManagedReferences,
                    context,
                    visiting,
                    memo,
                    depth,
                    isTopLevel: false,
                    out var fieldLayout
                ) ||
                    fieldLayout == nil {
                    return false
                }
                if fieldLayout.ContainsReferences {
                    // CoreCLR promotes sequential structs containing GC references to AutoLayout and reorders fields.
                    return false
                }
                let effectiveAlign = EffectiveFieldAlignment(fieldLayout.Alignment, pack)
                if !TryAlignUp(currentOffset, effectiveAlign, out var fieldOffset) {
                    return false
                }
                let fieldEnd = int64(fieldOffset) + int64(fieldLayout.Size)
                if fieldEnd > int64(int32.MaxValue) {
                    return false
                }
                computedFields.Add(
                    MetadataFieldLayout(field.Name, fieldOffset, fieldLayout.Size, effectiveAlign, field.FieldType)
                )
                currentOffset = fieldEnd
                if effectiveAlign > maxAlign {
                    maxAlign = effectiveAlign
                }
            }
            unpaddedEnd = currentOffset
        } else {
            // Explicit layout: every instance field must carry a non-negative offset, and when managed
            // references are present every GC slot must be pointer-aligned and disjoint from non-reference storage.
            let explicitGcRanges = List[MetadataByteRange]()
            let explicitNonRefRanges = List[MetadataByteRange]()
            for field in fields {
                if field.ExplicitOffset < 0 {
                    return false
                }
                if !TryComputeLayoutCore(
                    field.FieldType,
                    pointerSize,
                    allowManagedReferences,
                    context,
                    visiting,
                    memo,
                    depth,
                    isTopLevel: false,
                    out var fieldLayout
                ) ||
                    fieldLayout == nil {
                    return false
                }
                let effectiveAlign = EffectiveFieldAlignment(fieldLayout.Alignment, pack)
                let fieldEnd = int64(field.ExplicitOffset) + int64(fieldLayout.Size)
                if fieldEnd > int64(int32.MaxValue) {
                    return false
                }
                for gcRange in fieldLayout.GcSlotRanges {
                    let shifted = gcRange.Shift(field.ExplicitOffset)
                    if !shifted.IsAlignedTo(pointerSize) {
                        return false
                    }
                    explicitGcRanges.Add(shifted)
                    if explicitGcRanges.Count > MetadataByteRange.MaxNormalizedRanges * 2 {
                        return false
                    }
                }
                for nonRefRange in fieldLayout.NonReferenceRanges {
                    explicitNonRefRanges.Add(nonRefRange.Shift(field.ExplicitOffset))
                    if explicitNonRefRanges.Count > MetadataByteRange.MaxNormalizedRanges * 2 {
                        return false
                    }
                }
                computedFields.Add(
                    MetadataFieldLayout(
                        field.Name,
                        field.ExplicitOffset,
                        fieldLayout.Size,
                        effectiveAlign,
                        field.FieldType
                    )
                )
                if fieldEnd > unpaddedEnd {
                    unpaddedEnd = fieldEnd
                }
                if effectiveAlign > maxAlign {
                    maxAlign = effectiveAlign
                }
                containsRefs |= fieldLayout.ContainsReferences
            }
            if containsRefs {
                normalizedGcRanges = MetadataByteRange.Normalize(explicitGcRanges)
                normalizedNonRefRanges = MetadataByteRange.Normalize(explicitNonRefRanges)
                if normalizedGcRanges.Length > MetadataByteRange.MaxNormalizedRanges ||
                    normalizedNonRefRanges.Length > MetadataByteRange.MaxNormalizedRanges {
                    return false
                }
                if !MetadataByteRange.TryAnyOverlap(normalizedGcRanges, normalizedNonRefRanges, out var hasOverlap) ||
                    hasOverlap {
                    return false
                }
            }
        }

        // CoreCLR methodtablebuilder.cpp: reference-containing structs require at least pointer alignment
        // (even under Pack = 1) and round total size up to a multiple of pointerSize.
        if containsRefs && maxAlign < pointerSize {
            maxAlign = pointerSize
        }

        // CoreCLR ClassLayout.Size rule: an explicit positive ClassSize sets the exact minimum byte count
        // without rounding up to maxAlign; an unspecified ClassSize (0) rounds max(1, unpaddedEnd) up to maxAlign.
        var totalSize int32
        if explicitSize > 0 {
            let raw = Math.Max(unpaddedEnd, int64(explicitSize))
            if raw > int64(int32.MaxValue) {
                return false
            }
            totalSize = int32(raw)
        } else if unpaddedEnd == 0 {
            totalSize = 1
        } else if !TryAlignUp(unpaddedEnd, maxAlign, out totalSize) {
            return false
        }

        if containsRefs && !TryAlignUp(int64(totalSize), pointerSize, out totalSize) {
            return false
        }

        var exportedNonRef = ImmutableArray.Create(MetadataByteRange(0, int64(totalSize), int64(totalSize), 1))
        if containsRefs {
            if !MetadataByteRange.TryComplement(normalizedGcRanges, totalSize, out exportedNonRef) ||
                exportedNonRef.Length > MetadataByteRange.MaxNormalizedRanges {
                return false
            }
        }

        layout = MetadataComputedLayout(
            size: totalSize,
            alignment: maxAlign,
            kind: kind,
            packingSize: pack,
            explicitSize: explicitSize,
            containsReferences: containsRefs,
            isInlineArray: false,
            inlineArrayLength: 0,
            fields: computedFields.MoveToImmutable(),
            gcSlotRanges: if containsRefs {
                normalizedGcRanges
            } else {
                ImmutableArray[MetadataByteRange].Empty
            },
            nonReferenceRanges: exportedNonRef
        )
        return true
    }

    private func TryRepeatRanges(
        ranges ImmutableArray[MetadataByteRange],
        elementStride int32,
        repeatCount int32,
        out repeated ImmutableArray[MetadataByteRange]
    ) bool {
        if ranges.IsEmpty {
            repeated = ImmutableArray[MetadataByteRange].Empty
            return true
        }
        let maxRanges64 = int64(MetadataByteRange.MaxNormalizedRanges)
        if int64(ranges.Length) > maxRanges64 {
            repeated = ImmutableArray[MetadataByteRange].Empty
            return false
        }
        let builder = ImmutableArray.CreateBuilder[MetadataByteRange](ranges.Length)
        let stride64 = int64(elementStride)
        for span in ranges {
            if span.Count == 1 {
                if int64(builder.Count) + 1 > maxRanges64 {
                    repeated = ImmutableArray[MetadataByteRange].Empty
                    return false
                }
                builder.Add(MetadataByteRange(span.Start, span.Length, stride64, repeatCount))
                continue
            }
            if span.Start == 0 && span.Length == span.Stride && int64(span.Count) * span.Stride == stride64 {
                let mergedCount = int64(span.Count) * int64(repeatCount)
                if mergedCount > int64(int32.MaxValue) || int64(builder.Count) + 1 > maxRanges64 {
                    repeated = ImmutableArray[MetadataByteRange].Empty
                    return false
                }
                builder.Add(MetadataByteRange(0, span.Length, span.Stride, int32(mergedCount)))
                continue
            }
            // Nested non-contiguous strided inline array: enforce the aggregate MaxNormalizedRanges cap
            // before expanding this span so total builder growth remains strictly bounded.
            let addedCount = int64(repeatCount)
            if int64(span.Count) * addedCount > maxRanges64 || int64(builder.Count) + addedCount > maxRanges64 {
                repeated = ImmutableArray[MetadataByteRange].Empty
                return false
            }
            for var i = 0; i < repeatCount; i++ {
                let baseOffset = int64(i) * stride64
                builder.Add(MetadataByteRange(span.Start + baseOffset, span.Length, span.Stride, span.Count))
            }
        }
        repeated = builder.ToImmutable()
        return true
    }

    private func ClassifyBlittableCore(
        rawType TypeSymbol,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, bool],
        unmanaged bool,
        callback bool,
        context CompilationImportContext?,
        depth int32,
        ref hitDepthLimit bool
    ) bool {
        if depth > MaxLayoutRecursionDepth {
            hitDepthLimit = true
            return false
        }
        if rawType.IsStatedNullable || NullableLifting.IsAnyValueTypeNullable(rawType) {
            return false
        }
        let type = UnwrapNonNullable(rawType)
        if memo.TryGetValue(type, out var cached) {
            return cached
        }
        var childHitDepthLimit = false
        let result = ClassifyBlittableUncached(
            type,
            visiting,
            memo,
            unmanaged,
            callback,
            context,
            depth,
            &childHitDepthLimit
        )
        if childHitDepthLimit {
            hitDepthLimit = true
        } else if !visiting.Contains(type) {
            memo[type] = result
        }
        return result
    }

    private func ClassifyBlittableUncached(
        type TypeSymbol,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, bool],
        unmanaged bool,
        callback bool,
        context CompilationImportContext?,
        depth int32,
        ref hitDepthLimit bool
    ) bool {
        if object.ReferenceEquals(type, TypeSymbol.Error) {
            return true
        }
        let special = GetBuiltInSpecialType(type)
        if special != SpecialType.None {
            if IsBlittablePrimitive(special) {
                return true
            }
            if callback && special == SpecialType.Decimal {
                return true
            }
            if unmanaged && IsUnmanagedOnlyPrimitive(special) {
                return true
            }
            return false
        }
        if type is MissingTypeSymbol ||
            object.ReferenceEquals(type, TypeSymbol.Null) ||
            object.ReferenceEquals(type, TypeSymbol.Never) {
            return false
        }
        if type is ByRefTypeSymbol {
            return false
        }
        if type is PointerTypeSymbol || type is FunctionPointerTypeSymbol || type is MetadataFunctionPointerTypeSymbol {
            return true
        }
        if type is EnumSymbol {
            return true
        }
        if unmanaged && type is TypeParameterSymbol tp {
            return Binder.IsUnmanagedTypeForConstraint(tp)
        }
        if type is TypeParameterSymbol {
            return false
        }
        if unmanaged && type is TupleTypeSymbol tupleSym {
            if !visiting.Add(tupleSym) {
                return false
            }
            try {
                for elem in tupleSym.ElementTypes {
                    if !ClassifyBlittableCore(
                        elem,
                        visiting,
                        memo,
                        unmanaged: unmanaged,
                        callback: callback,
                        context: context,
                        depth: depth + 1,
                        &hitDepthLimit
                    ) {
                        return false
                    }
                }
                return true
            } finally {
                visiting.Remove(tupleSym)
            }
        }
        if type is StructSymbol structSym {
            if structSym.IsGenericDefinition {
                return false
            }
            return ClassifySourceStructBlittable(
                structSym,
                visiting,
                memo,
                unmanaged,
                callback,
                context,
                depth,
                &hitDepthLimit
            )
        }
        if type is MetadataTypeSymbol metadataType {
            return ClassifyMetadataTypeBlittable(
                metadataType,
                metadataType,
                ImmutableArray[TypeSymbol].Empty,
                visiting,
                memo,
                unmanaged,
                callback,
                context,
                depth,
                &hitDepthLimit
            )
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return ClassifyMetadataTypeBlittable(
                constructed,
                constructed.Definition,
                constructed.TypeArguments,
                visiting,
                memo,
                unmanaged,
                callback,
                context,
                depth,
                &hitDepthLimit
            )
        }
        return false
    }

    private func ClassifySourceStructBlittable(
        structSym StructSymbol,
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, bool],
        unmanaged bool,
        callback bool,
        context CompilationImportContext?,
        depth int32,
        ref hitDepthLimit bool
    ) bool {
        if structSym.IsRefStruct && !callback {
            return false
        }
        if structSym.IsClass {
            if unmanaged || callback {
                return false
            }
            let layout = structSym.LayoutMetadata ?? structSym.Definition?.LayoutMetadata
            if layout == nil || (layout.Layout != LayoutKind.Sequential && layout.Layout != LayoutKind.Explicit) {
                return false
            }
        } else if !unmanaged && structSym.LayoutMetadata?.Layout == LayoutKind.Auto {
            return false
        }
        if !visiting.Add(structSym) {
            return false
        }
        try {
            if structSym.BaseClass is {} baseClass && !BlittableDetector().IsBlittableBaseLayout(baseClass, visiting) {
                return false
            }
            if structSym.ImportedBaseType is {} importedBase &&
                !BlittableDetector().IsBlittableBaseLayout(importedBase, visiting) {
                return false
            }
            for field in structSym.Fields {
                if field.IsStatic || field.IsConst {
                    continue
                }
                if !unmanaged &&
                    !callback &&
                    KnownAttributes.FindMarshalAs(KnownAttributes.GetFieldMarshallingAttributes(field)) != nil {
                    return false
                }
                if callback &&
                    ClassifyUnmanagedCallbackSourceField(
                        field,
                        KnownAttributes.GetSourceStructCharSet(structSym)
                    ) is {} fieldResult {
                    if !fieldResult {
                        return false
                    }
                    continue
                }
                if field.Type is StructSymbol{IsClass: true} ||
                    !ClassifyBlittableCore(
                        field.Type,
                        visiting,
                        memo,
                        unmanaged,
                        callback,
                        context,
                        depth + 1,
                        &hitDepthLimit
                    ) {
                    return false
                }
            }
            if !structSym.Properties.IsDefaultOrEmpty {
                for property in structSym.Properties {
                    if !property.IsStatic &&
                        !property.IsIndexer &&
                        (property.IsAutoProperty || property.BackingField != nil) {
                        let backingField = property.BackingField
                        if !unmanaged &&
                            !callback &&
                            backingField != nil &&
                            KnownAttributes.FindMarshalAs(
                                KnownAttributes.GetFieldMarshallingAttributes(backingField)
                            ) != nil {
                            return false
                        }
                        let classification = if backingField != nil {
                            ClassifyUnmanagedCallbackSourceField(
                                backingField,
                                property.Type,
                                KnownAttributes.GetSourceStructCharSet(structSym)
                            )
                        } else {
                            ClassifyUnmanagedCallbackField(
                                property.Type,
                                -1,
                                KnownAttributes.GetSourceStructCharSet(structSym)
                            )
                        }
                        if callback && classification is {} fieldResult {
                            if !fieldResult {
                                return false
                            }
                            continue
                        }
                        if property.Type is StructSymbol{IsClass: true} ||
                            !ClassifyBlittableCore(
                                property.Type,
                                visiting,
                                memo,
                                unmanaged,
                                callback,
                                context,
                                depth + 1,
                                &hitDepthLimit
                            ) {
                            return false
                        }
                    }
                }
            }
            if !structSym.Events.IsDefaultOrEmpty {
                for ev in structSym.Events {
                    if !ev.IsStatic && (ev.IsFieldLike || ev.BackingField != nil) {
                        return false
                    }
                }
            }
            return true
        } finally {
            visiting.Remove(structSym)
        }
    }

    internal func ClassifyHandleBackedBaseClass(type TypeSymbol, visiting HashSet[TypeSymbol]) bool {
        let definition = if type is ConstructedMetadataTypeSymbol constructed {
            constructed.Definition
        } else {
            type as MetadataTypeSymbol
        }
        if definition == nil {
            return false
        }
        let arguments = if type is ConstructedMetadataTypeSymbol constructed {
            constructed.TypeArguments
        } else {
            ImmutableArray[TypeSymbol].Empty
        }
        let memo = Dictionary[TypeSymbol, bool](ReferenceEqualityComparer.Instance)
        var hitDepthLimit = false
        return ClassifyMetadataTypeBlittable(
            type,
            definition,
            arguments,
            visiting,
            memo,
            false,
            false,
            nil,
            0,
            &hitDepthLimit,
            allowClassLayout: true
        )
    }

    private func ClassifyMetadataTypeBlittable(
        ownerSymbol TypeSymbol,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        visiting HashSet[TypeSymbol],
        memo Dictionary[TypeSymbol, bool],
        unmanaged bool,
        callback bool,
        context CompilationImportContext?,
        depth int32,
        ref hitDepthLimit bool,
        allowClassLayout bool = false
    ) bool {
        if !definition.Kinds.IsValueType && !allowClassLayout {
            return false
        }
        if definition.IsByRefLike && !callback {
            return false
        }
        if definition.Kinds.IsEnum {
            return true
        }
        let set = definition.Module.Set
        if set.IsWellKnown(definition.Module, definition.Handle, SpecialType.Nullable) {
            return false
        }
        if definition.TypeParameters.Length > 0 {
            if typeArguments.IsDefaultOrEmpty || typeArguments.Length != definition.TypeParameters.Length {
                return false
            }
            if !unmanaged {
                for arg in typeArguments {
                    if ContainsUnboundTypeParameterOrMissing(arg) {
                        return false
                    }
                }
            }
        }
        if !unmanaged {
            let layout = definition.Layout
            if layout == nil || (layout.Kind != LayoutKind.Sequential && layout.Kind != LayoutKind.Explicit) {
                return false
            }
        }
        if !visiting.Add(ownerSymbol) {
            return false
        }
        try {
            let effectiveContext = if context != nil {
                context
            } else if ownerSymbol is ConstructedMetadataTypeSymbol{IsCompilationOwned: true} {
                CompilationImportContext(set, consumerAssemblyName: nil)
            } else {
                default(CompilationImportContext?)
            }
            let typeMap = if typeArguments.IsEmpty {
                MetadataTypeMap.Empty
            } else {
                MetadataTypeMap.ForType(definition, typeArguments)
            }
            if allowClassLayout && definition.BaseType is {} baseType {
                let effectiveBase = if typeMap.IsEmpty {
                    baseType
                } else {
                    MetadataTypeSubstitution.Substitute(set, baseType, typeMap, effectiveContext)
                }
                if !BlittableDetector().IsBlittableBaseLayout(effectiveBase, visiting) {
                    return false
                }
            }
            for field in definition.Fields {
                if (field.Flags & FieldAttributes.Static) != 0 {
                    continue
                }
                if !unmanaged && !callback && (field.Flags & FieldAttributes.HasFieldMarshal) != 0 {
                    return false
                }
                let rawFieldType = field.FieldType
                if MetadataTypeKeys.ContainsMissing(rawFieldType) {
                    return false
                }
                let fieldType = if typeMap.IsEmpty {
                    rawFieldType
                } else {
                    MetadataTypeSubstitution.Substitute(set, rawFieldType, typeMap, effectiveContext)
                }
                if callback {
                    let reader = definition.Module.Reader
                    let descriptor = reader.GetFieldDefinition(field.Handle).GetMarshallingDescriptor()
                    var nativeType = -1
                    if !descriptor.IsNil {
                        var blob = reader.GetBlobReader(descriptor)
                        if blob.RemainingBytes > 0 {
                            nativeType = int32(blob.ReadByte())
                        }
                    }
                    if ClassifyUnmanagedCallbackField(fieldType, nativeType, definition.Layout!!.CharSet) is {} result {
                        if !result {
                            return false
                        }
                        continue
                    }
                }
                if fieldType is StructSymbol{IsClass: true} ||
                    !ClassifyBlittableCore(
                        fieldType,
                        visiting,
                        memo,
                        unmanaged,
                        callback,
                        effectiveContext,
                        depth + 1,
                        &hitDepthLimit
                    ) {
                    return false
                }
            }
            return true
        } finally {
            visiting.Remove(ownerSymbol)
        }
    }

    private func IsBlittablePrimitive(special SpecialType) bool -> switch special {
        case SpecialType.SByte: true
        case SpecialType.Byte: true
        case SpecialType.Int16: true
        case SpecialType.UInt16: true
        case SpecialType.Int32: true
        case SpecialType.UInt32: true
        case SpecialType.Int64: true
        case SpecialType.UInt64: true
        case SpecialType.IntPtr: true
        case SpecialType.UIntPtr: true
        case SpecialType.Single: true
        case SpecialType.Double: true
        default: false
    }

    private func IsUnmanagedOnlyPrimitive(special SpecialType) bool -> special == SpecialType.Boolean ||
        special == SpecialType.Char ||
        special == SpecialType.Decimal

    private func IsKnownReferenceType(type TypeSymbol) bool {
        let special = GetBuiltInSpecialType(type)
        if special == SpecialType.String || special == SpecialType.Object {
            return true
        }
        if type is StructSymbol{IsClass: true} {
            return true
        }
        if type is MetadataTypeSymbol metadataType {
            return !metadataType.Kinds.IsValueType
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.Kinds.IsValueType
        }
        return IsManagedReferenceComposite(type)
    }

    private func IsManagedReferenceComposite(type TypeSymbol) bool -> type is MetadataArrayTypeSymbol ||
        type is RectangularArrayTypeSymbol ||
        type is SliceTypeSymbol ||
        type is ArrayTypeSymbol ||
        type is MapTypeSymbol ||
        type is SequenceTypeSymbol ||
        type is AsyncSequenceTypeSymbol ||
        type is ChannelTypeSymbol ||
        type is FunctionTypeSymbol ||
        type is DelegateTypeSymbol ||
        type is InterfaceSymbol

    private func ContainsUnboundTypeParameterOrMissing(type TypeSymbol?) bool {
        if type == nil {
            return true
        }
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        var stack Stack[TypeSymbol]? = nil
        var current TypeSymbol? = type
        while current != nil {
            let node = UnwrapNonNullable(current)
            current = nil
            if visited.Add(node) {
                if node is TypeParameterSymbol || node is MissingTypeSymbol {
                    return true
                }
                if node.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    current = nullableUnderlying
                    continue
                }
                for part in MetadataTypeKeys.Parts(node) {
                    stack ??= Stack[TypeSymbol]()
                    stack.Push(part)
                }
                if node is TupleTypeSymbol tuple {
                    for elem in tuple.ElementTypes {
                        stack ??= Stack[TypeSymbol]()
                        stack.Push(elem)
                    }
                }
            }
            if stack != nil && stack.Count > 0 {
                current = stack.Pop()
            }
        }
        return false
    }

    // Hardware/ABI-dependent intrinsic structs: SIMD vectors (variable width or target-specific vector alignment)
    // and 128-bit numeric intrinsics (`Int128`, `UInt128`, `Decimal128`, which use 16-byte alignment on 64-bit Unix
    // vs 8-byte alignment on Windows/32-bit, so pointerSize alone cannot determine their alignment).
    private func IsUnsupportedIntrinsicLayoutStruct(definition MetadataTypeSymbol) bool {
        let isCoreOrVectors = definition.Module.IsCoreLibrary ||
            string.Equals(
                definition.Module.Identity.Name,
                "System.Numerics.Vectors",
                StringComparison.OrdinalIgnoreCase
            )
        if !isCoreOrVectors {
            return false
        }
        return switch definition.FullName {
            case "System.Int128": true
            case "System.UInt128": true
            case "System.Numerics.Decimal128": true
            case "System.Numerics.Vector`1": true
            case "System.Runtime.Intrinsics.Vector64`1": true
            case "System.Runtime.Intrinsics.Vector128`1": true
            case "System.Runtime.Intrinsics.Vector256`1": true
            case "System.Runtime.Intrinsics.Vector512`1": true
            default: false
        }
    }

    private func IsValidPackingSize(pack int32) bool -> pack == 0 ||
        (pack > 0 && pack <= 128 && (pack & (pack - 1)) == 0)

    private func EffectiveFieldAlignment(fieldAlignment int32, pack int32) int32 {
        let clamped = if fieldAlignment < 1 {
            1
        } else {
            fieldAlignment
        }
        return if pack == 0 {
            clamped
        } else {
            Math.Min(clamped, pack)
        }
    }

    private func TryAlignUp(value int64, alignment int32, out aligned int32) bool {
        aligned = 0
        if value < 0 || alignment <= 0 {
            return false
        }
        let rem = value % int64(alignment)
        let rounded = if rem == 0 {
            value
        } else {
            value + (int64(alignment) - rem)
        }
        if rounded > int64(int32.MaxValue) {
            return false
        }
        aligned = int32(rounded)
        return true
    }
}
