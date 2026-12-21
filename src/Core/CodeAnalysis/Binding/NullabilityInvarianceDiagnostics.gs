// <copyright file="NullabilityInvarianceDiagnostics.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection

/// Direction of an inner reference-nullability invariance mismatch between two container types.
internal enum NullabilityInvarianceDirection {
    Widening,
    Narrowing,
    Mixed
}

/// Structured classification of an inner reference-nullability invariance mismatch (#6479).
internal struct NullabilityInvarianceInfo {
    internal init(
        isArray bool,
        isSupertypeProjection bool,
        containerName string,
        direction NullabilityInvarianceDirection,
        readOnlyViewTypeName string?,
        readOnlyViewElementDisplay string?,
        readOnlyViewIsOuterNullable bool,
        sourceDisplay string,
        targetDisplay string
    ) {
        IsArray = isArray
        IsSupertypeProjection = isSupertypeProjection
        ContainerName = containerName
        Direction = direction
        ReadOnlyViewTypeName = readOnlyViewTypeName
        ReadOnlyViewElementDisplay = readOnlyViewElementDisplay
        ReadOnlyViewIsOuterNullable = readOnlyViewIsOuterNullable
        SourceDisplay = sourceDisplay
        TargetDisplay = targetDisplay
    }

    internal prop IsArray bool {
        get;
    }

    internal prop IsSupertypeProjection bool {
        get;
    }

    internal prop ContainerName string {
        get;
    }

    internal prop Direction NullabilityInvarianceDirection {
        get;
    }

    internal prop ReadOnlyViewTypeName string? {
        get;
    }

    internal prop ReadOnlyViewElementDisplay string? {
        get;
    }

    internal prop ReadOnlyViewIsOuterNullable bool {
        get;
    }

    internal prop SourceDisplay string {
        get;
    }

    internal prop TargetDisplay string {
        get;
    }
}

/// Builds targeted explanations for GS0154 and GS0155 when a conversion fails strictly because
/// of inner reference-nullability invariance on an array or invariant generic container (#4321, #6479).
internal shared class NullabilityInvarianceDiagnostics {
    /// Returns a leading-space explanation suffix when `(sourceType, targetType)` fails strictly
    /// because of inner reference-nullability invariance; otherwise returns `nil`.
    /// @param sourceType The actual expression or argument type.
    /// @param targetType The expected destination or parameter type.
    /// @returns A leading-space explanation suffix, or `nil`.
    internal func TryBuildExplanation(sourceType TypeSymbol?, targetType TypeSymbol?) string? {
        if !TryClassify(sourceType, targetType, out var info) {
            return nil
        }
        return " " + FormatExplanation(info)
    }

    /// Classifies whether `(sourceType, targetType)` fails strictly because of inner
    /// reference-nullability invariance on an array or invariant generic container.
    /// @param sourceType The actual expression or argument type.
    /// @param targetType The expected destination or parameter type.
    /// @param info The structured classification when this returns `true`.
    /// @returns `true` when the pair is an inner reference-nullability invariance mismatch.
    internal func TryClassify(sourceType TypeSymbol?, targetType TypeSymbol?, out info NullabilityInvarianceInfo) bool {
        info = default(NullabilityInvarianceInfo)
        if sourceType == nil || targetType == nil || object.ReferenceEquals(sourceType, targetType) ||
            object.ReferenceEquals(sourceType, TypeSymbol.Error) || object.ReferenceEquals(
            targetType,
            TypeSymbol.Error
        ) ||
            object.ReferenceEquals(sourceType, TypeSymbol.Null) || object.ReferenceEquals(
            targetType,
            TypeSymbol.Null
        ) ||
            object.ReferenceEquals(sourceType, TypeSymbol.Void) || object.ReferenceEquals(
            targetType,
            TypeSymbol.Void
        ) ||
            object.ReferenceEquals(sourceType, TypeSymbol.Never) || object.ReferenceEquals(
            targetType,
            TypeSymbol.Never
        ) {
            return false
        }

        // Top-level nullable-to-non-null failures (such as `string?` -> `string` or `[]?string?` -> `[]string`)
        // are not strictly inner invariance mismatches.
        if sourceType.ReferenceNullability == ReferenceNullabilityKind.Nullable &&
            targetType.ReferenceNullability == ReferenceNullabilityKind.NotNull {
            return false
        }

        // Top-level value-type Nullable<V> mismatch is a runtime-type mismatch, not reference nullability.
        if sourceType.IsValueTypeNullable != targetType.IsValueTypeNullable {
            return false
        }

        var effectiveSource = sourceType
        var effectiveTarget = targetType
        if effectiveSource.TryGetValueNullableUnderlying(out var srcValueUnderlying) &&
            effectiveTarget.TryGetValueNullableUnderlying(out var dstValueUnderlying) {
            effectiveSource = srcValueUnderlying
            effectiveTarget = dstValueUnderlying
        }

        let strippedSource = effectiveSource.StripTopLevelReferenceNullability()
        let strippedTarget = effectiveTarget.StripTopLevelReferenceNullability()
        let bareSource = strippedSource.StripToBareShape()
        let bareTarget = strippedTarget.StripToBareShape()

        if IsExcludedOuterShape(bareTarget) {
            return false
        }

        let targetPositions = strippedTarget.GetElementPositions()
        if targetPositions.IsDefaultOrEmpty {
            return false
        }

        var isSupertypeProjection = false
        var srcArgs = ImmutableArray[TypeSymbol].Empty
        var dstArgs = ImmutableArray[TypeSymbol].Empty

        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(strippedSource, strippedTarget) {
            let sourcePositions = strippedSource.GetElementPositions()
            if sourcePositions.IsDefaultOrEmpty || sourcePositions.Length != targetPositions.Length {
                return false
            }
            srcArgs = sourcePositions
            dstArgs = targetPositions
        } else if bareSource is ArrayTypeSymbol && bareTarget is SliceTypeSymbol {
            // Fixed arrays `[N]T` implicitly decay to slices `[]T`, so `[N]T` -> `[]T?` and
            // `[N]T?` -> `[]T` fail strictly because of element-nullability invariance (#6479).
            let sourcePositions = strippedSource.GetElementPositions()
            if sourcePositions.IsDefaultOrEmpty ||
                sourcePositions.Length != targetPositions.Length ||
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourcePositions[0], targetPositions[0]) {
                return false
            }
            srcArgs = sourcePositions
            dstArgs = targetPositions
            isSupertypeProjection = true
        } else if !IsExcludedOuterShape(bareSource) &&
            TryProjectRuntimeEquivalentArguments(
                strippedSource,
                strippedTarget,
                out var projectedArgs,
                out var projectedTargetArgs
            ) {
            isSupertypeProjection = true
            srcArgs = projectedArgs
            dstArgs = projectedTargetArgs
        } else {
            return false
        }

        var hasWidening = false
        var hasNarrowing = false
        var hasOtherDiff = false

        for var i = 0; i < srcArgs.Length; i++ {
            let variance = GetTypeParameterVariance(bareTarget, i)
            if variance != TypeParameterVariance.None {
                // Variant outer slots (such as `IEnumerable[out T]` or `IComparer[in T]`) fail
                // due to variance direction, not container invariance.
                if HasDirectVariantDirectionMismatch(variance, srcArgs[i], dstArgs[i]) {
                    return false
                }
                continue
            }
            AccumulateNullabilityDifferences(
                srcArgs[i],
                dstArgs[i],
                ref hasWidening,
                ref hasNarrowing,
                ref hasOtherDiff
            )
        }

        if !hasWidening && !hasNarrowing && !hasOtherDiff {
            return false
        }

        let direction = if hasWidening && !hasNarrowing && !hasOtherDiff {
            NullabilityInvarianceDirection.Widening
        } else if hasNarrowing && !hasWidening && !hasOtherDiff {
            NullabilityInvarianceDirection.Narrowing
        } else {
            NullabilityInvarianceDirection.Mixed
        }

        let isTargetSzArray = bareTarget is SliceTypeSymbol ||
            bareTarget is ArrayTypeSymbol ||
            ConversionMetadataHelpers.IsSzArrayType(bareTarget)
        let isTargetRectangularArray = bareTarget is RectangularArrayTypeSymbol ||
            MetadataTypeSymbolQueries.IsNonVectorArrayType(bareTarget)
        let isArray = isTargetSzArray || isTargetRectangularArray
        let isSourceSzArray = bareSource is SliceTypeSymbol ||
            bareSource is ArrayTypeSymbol ||
            ConversionMetadataHelpers.IsSzArrayType(bareSource)

        var readOnlyViewTypeName string? = nil
        var readOnlyViewElementDisplay string? = nil
        if direction == NullabilityInvarianceDirection.Widening &&
            srcArgs.Length == 1 &&
            dstArgs.Length == 1 &&
            IsDirectTopLevelWidening(srcArgs[0], dstArgs[0]) {
            readOnlyViewTypeName = TryGetCovariantReadOnlyViewTypeName(
                bareSource,
                bareTarget,
                isSourceSzArray,
                isTargetSzArray
            )
            if readOnlyViewTypeName != nil {
                readOnlyViewElementDisplay = SymbolDisplay.FormatTypeWithInnerNullability(dstArgs[0])
            }
        }

        info = NullabilityInvarianceInfo(
            isArray: isArray,
            isSupertypeProjection: isSupertypeProjection,
            containerName: GetContainerDisplayName(bareTarget),
            direction: direction,
            readOnlyViewTypeName: readOnlyViewTypeName,
            readOnlyViewElementDisplay: readOnlyViewElementDisplay,
            readOnlyViewIsOuterNullable: targetType.IsStatedNullable,
            sourceDisplay: SymbolDisplay.FormatTypeWithInnerNullability(sourceType),
            targetDisplay: SymbolDisplay.FormatTypeWithInnerNullability(targetType)
        )
        return true
    }

    private func FormatExplanation(info NullabilityInvarianceInfo) string {
        let src = info.SourceDisplay
        let dst = info.TargetDisplay
        if info.IsArray {
            return switch info.Direction {
                case NullabilityInvarianceDirection.Widening: FormatArrayWidening(info, src, dst)
                case NullabilityInvarianceDirection.Narrowing: "Arrays are invariant in element nullability, and elements of '$src' may be 'nil'. Declare the source as '$dst', copy non-nil elements into a new '$dst', or accept '$src'."
                default: "Arrays are invariant in element nullability. Declare the source as '$dst' or copy the elements."
            }
        }
        let name = info.ContainerName
        return switch info.Direction {
            case NullabilityInvarianceDirection.Widening: FormatContainerWidening(info, name, src, dst)
            case NullabilityInvarianceDirection.Narrowing: FormatContainerNarrowing(info, name, src, dst)
            default: FormatContainerMixed(info, name, dst)
        }
    }

    private func FormatArrayWidening(info NullabilityInvarianceInfo, src string, dst string) string {
        if info.ReadOnlyViewTypeName is {} viewName && info.ReadOnlyViewElementDisplay is {} elem {
            let outerSuffix = if info.ReadOnlyViewIsOuterNullable {
                "?"
            } else {
                ""
            }
            return "Arrays are invariant in element nullability (unlike C#; writing 'nil' through '$dst' would store null in '$src'). Use '$viewName[$elem]$outerSuffix' or 'IEnumerable[$elem]$outerSuffix' for read-only access, declare the source as '$dst', or copy the elements."
        }
        return "Arrays are invariant in element nullability (unlike C#; writing 'nil' through '$dst' would store null in '$src'). Declare the source as '$dst' or copy the elements."
    }

    private func FormatContainerWidening(info NullabilityInvarianceInfo, name string, src string, dst string) string {
        let sourceRemedy = if info.IsSupertypeProjection {
            "use a source with matching element nullability"
        } else {
            "declare the source as '$dst'"
        }
        if info.ReadOnlyViewTypeName is {} viewName && info.ReadOnlyViewElementDisplay is {} elem {
            let outerSuffix = if info.ReadOnlyViewIsOuterNullable {
                "?"
            } else {
                ""
            }
            if viewName == "IEnumerable" {
                return "'$name' is invariant in its type argument's nullability (writing 'nil' through '$dst' would store null in '$src'). Use 'IEnumerable[$elem]$outerSuffix' for read-only access, $sourceRemedy, or copy the elements."
            }
            return "'$name' is invariant in its type argument's nullability (writing 'nil' through '$dst' would store null in '$src'). Use '$viewName[$elem]$outerSuffix' or 'IEnumerable[$elem]$outerSuffix' for read-only access, $sourceRemedy, or copy the elements."
        }
        if info.IsSupertypeProjection {
            return "'$name' is invariant in its type argument's nullability (writing 'nil' through '$dst' would store null in '$src'). Use a source with matching type arguments or copy into a new '$dst'."
        }
        return "'$name' is invariant in its type argument's nullability (writing 'nil' through '$dst' would store null in '$src'). Declare the source as '$dst' or copy into a new '$dst'."
    }

    private func FormatContainerNarrowing(info NullabilityInvarianceInfo, name string, src string, dst string) string {
        if info.IsSupertypeProjection {
            return "'$name' is invariant in its type argument's nullability, and inner values of '$src' may be 'nil'. Use a source with matching type arguments, copy into a new '$dst', or accept '$src'."
        }
        return "'$name' is invariant in its type argument's nullability, and inner values of '$src' may be 'nil'. Declare the source as '$dst', copy into a new '$dst', or accept '$src'."
    }

    private func FormatContainerMixed(info NullabilityInvarianceInfo, name string, dst string) string {
        if info.IsSupertypeProjection {
            return "'$name' is invariant in its type argument's nullability. Use a source with matching type arguments or copy into a new '$dst'."
        }
        return "'$name' is invariant in its type argument's nullability. Declare the source as '$dst' or copy into a new '$dst'."
    }

    private func IsExcludedOuterShape(bare TypeSymbol) bool {
        if bare is TupleTypeSymbol ||
            bare is FunctionTypeSymbol ||
            bare is DelegateTypeSymbol ||
            bare is PointerTypeSymbol ||
            bare is FunctionPointerTypeSymbol ||
            bare is ByRefTypeSymbol ||
            bare is SequenceTypeSymbol ||
            bare is AsyncSequenceTypeSymbol {
            return true
        }
        if bare is ChannelTypeSymbol channel && channel.Direction != ChannelDirection.Both {
            return true
        }
        if TupleTypeSymbol.TryGetTupleShape(bare, out _) {
            return true
        }
        return ConversionMetadataHelpers.IsDelegateType(bare)
    }

    private func TryProjectRuntimeEquivalentArguments(
        strippedSource TypeSymbol,
        strippedTarget TypeSymbol,
        out projected ImmutableArray[TypeSymbol],
        out targetArguments ImmutableArray[TypeSymbol]
    ) bool {
        projected = ImmutableArray[TypeSymbol].Empty
        targetArguments = ImmutableArray[TypeSymbol].Empty
        let views = List[ImmutableArray[TypeSymbol]]()
        let _ = Conversion.TryProjectTypeArgumentsToSupertype(
            strippedSource,
            strippedTarget,
            out _,
            out var supertypeArguments,
            includeAllPositions: true,
            acceptProjection: (candidate ImmutableArray[TypeSymbol]) -> {
                views.Add(candidate)
                return false
            }
        )
        if views.Count == 0 || supertypeArguments.IsDefaultOrEmpty {
            return false
        }
        for view in views {
            if view.Length != supertypeArguments.Length {
                continue
            }
            var allRuntimeEquivalent = true
            for var i = 0; i < view.Length; i++ {
                if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(view[i], supertypeArguments[i]) {
                    allRuntimeEquivalent = false
                    break
                }
            }
            if allRuntimeEquivalent {
                projected = view
                targetArguments = supertypeArguments
                return true
            }
        }
        return false
    }

    private func HasDirectVariantDirectionMismatch(
        variance TypeParameterVariance,
        source TypeSymbol,
        target TypeSymbol
    ) bool {
        let srcNull = source.ReferenceNullability
        let dstNull = target.ReferenceNullability
        if srcNull == dstNull {
            return false
        }
        if variance == TypeParameterVariance.Out {
            return (srcNull == ReferenceNullabilityKind.Nullable || srcNull == ReferenceNullabilityKind.Platform) &&
                dstNull == ReferenceNullabilityKind.NotNull
        }
        if variance == TypeParameterVariance.In {
            return srcNull == ReferenceNullabilityKind.NotNull &&
                (dstNull == ReferenceNullabilityKind.Nullable || dstNull == ReferenceNullabilityKind.Platform)
        }
        return false
    }

    private func AccumulateNullabilityDifferences(
        source TypeSymbol,
        target TypeSymbol,
        ref hasWidening bool,
        ref hasNarrowing bool,
        ref hasOtherDiff bool
    ) {
        if source.TryGetValueNullableUnderlying(out var srcValue) && target.TryGetValueNullableUnderlying(
            out var dstValue
        ) {
            AccumulateNullabilityDifferences(srcValue, dstValue, ref hasWidening, ref hasNarrowing, ref hasOtherDiff)
            return
        }
        if source.IsValueTypeNullable != target.IsValueTypeNullable {
            return
        }
        let srcNull = source.ReferenceNullability
        let dstNull = target.ReferenceNullability
        if srcNull != dstNull {
            if srcNull == ReferenceNullabilityKind.NotNull && dstNull == ReferenceNullabilityKind.Nullable {
                hasWidening = true
            } else if (srcNull == ReferenceNullabilityKind.Nullable || srcNull == ReferenceNullabilityKind.Platform) &&
                dstNull == ReferenceNullabilityKind.NotNull {
                hasNarrowing = true
            } else {
                hasOtherDiff = true
            }
        }
        let srcChildren = source.GetElementPositions()
        let dstChildren = target.GetElementPositions()
        if !srcChildren.IsDefaultOrEmpty && srcChildren.Length == dstChildren.Length {
            for var i = 0; i < srcChildren.Length; i++ {
                AccumulateNullabilityDifferences(
                    srcChildren[i],
                    dstChildren[i],
                    ref hasWidening,
                    ref hasNarrowing,
                    ref hasOtherDiff
                )
            }
        }
    }

    private func IsDirectTopLevelWidening(source TypeSymbol, target TypeSymbol) bool {
        if source.IsValueTypeNullable || target.IsValueTypeNullable {
            return false
        }
        if source.ReferenceNullability != ReferenceNullabilityKind.NotNull ||
            target.ReferenceNullability != ReferenceNullabilityKind.Nullable {
            return false
        }
        var nestedWidening = false
        var nestedNarrowing = false
        var nestedOther = false
        let srcChildren = source.GetElementPositions()
        let dstChildren = target.GetElementPositions()
        if !srcChildren.IsDefaultOrEmpty && srcChildren.Length == dstChildren.Length {
            for var i = 0; i < srcChildren.Length; i++ {
                AccumulateNullabilityDifferences(
                    srcChildren[i],
                    dstChildren[i],
                    ref nestedWidening,
                    ref nestedNarrowing,
                    ref nestedOther
                )
            }
        }
        return !nestedWidening && !nestedNarrowing && !nestedOther
    }

    private func TryGetCovariantReadOnlyViewTypeName(
        bareSource TypeSymbol,
        bareTarget TypeSymbol,
        isSourceSzArray bool,
        isTargetSzArray bool
    ) string? {
        if isTargetSzArray {
            return if isSourceSzArray {
                "IReadOnlyList"
            } else {
                nil
            }
        }
        let targetFullName = GetGenericDefinitionFullName(bareTarget)
        let sourceFullName = GetGenericDefinitionFullName(bareSource)
        return switch targetFullName {
            case "System.Collections.Generic.List`1": "IReadOnlyList"
            case "System.Collections.Generic.HashSet`1",
            "System.Collections.Generic.Queue`1",
            "System.Collections.Generic.Stack`1",
            "System.Collections.Generic.LinkedList`1",
            "System.Collections.Generic.SortedSet`1": "IReadOnlyCollection"
            case "System.Collections.Generic.IList`1": if isSourceSzArray ||
                sourceFullName == "System.Collections.Generic.List`1" {
                "IReadOnlyList"
            } else {
                "IEnumerable"
            }
            case "System.Collections.Generic.ICollection`1", "System.Collections.Generic.ISet`1": if isSourceSzArray ||
                sourceFullName == "System.Collections.Generic.List`1" {
                "IReadOnlyList"
            } else if IsConcreteReadOnlyCollectionDefinition(sourceFullName) {
                "IReadOnlyCollection"
            } else {
                "IEnumerable"
            }
            default: nil
        }
    }

    private func IsConcreteReadOnlyCollectionDefinition(fullName string?) bool -> switch fullName {
        case "System.Collections.Generic.HashSet`1",
        "System.Collections.Generic.Queue`1",
        "System.Collections.Generic.Stack`1",
        "System.Collections.Generic.LinkedList`1",
        "System.Collections.Generic.SortedSet`1": true
        default: false
    }

    private func GetGenericDefinitionFullName(bareTarget TypeSymbol) string? ->
    if MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(bareTarget, out var fullName) {
        fullName
    } else {
        nil
    }

    private func GetTypeParameterVariance(bareTarget TypeSymbol, index int32) TypeParameterVariance {
        if bareTarget is InterfaceSymbol sourceInterface {
            let definition = sourceInterface.Definition ?? sourceInterface
            let ownIndex = index - StructSymbol.CollectEnclosingTypeParameters(definition).Length
            let parameters = definition.DeclaredTypeParameters
            if ownIndex >= 0 && ownIndex < parameters.Length {
                return parameters[ownIndex].Variance
            }
            return TypeParameterVariance.None
        }
        if StatementBinderHandleQueries.TryGetMetadataDefinitionAndArgs(bareTarget, out var metaDef, out _, out _) {
            if metaDef.IsInterface {
                return ConversionMetadataHelpers.GetMetadataTypeParameterVariance(metaDef, index)
            }
            return TypeParameterVariance.None
        }
        let openDef Type? = if bareTarget is ImportedTypeSymbol{OpenDefinition: {} openDefinition} {
            openDefinition
        } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(bareTarget, out var clr) && clr.IsGenericType {
            clr.GetGenericTypeDefinition()
        } else {
            nil
        }
        if openDef != nil && openDef.IsInterface {
            let parameters = openDef.GetGenericArguments()
            if index >= 0 && index < parameters.Length {
                return switch parameters[index].GenericParameterAttributes & GenericParameterAttributes.VarianceMask {
                    case GenericParameterAttributes.Covariant: TypeParameterVariance.Out
                    case GenericParameterAttributes.Contravariant: TypeParameterVariance.In
                    default: TypeParameterVariance.None
                }
            }
        }
        return TypeParameterVariance.None
    }

    private func GetContainerDisplayName(bareTarget TypeSymbol) string {
        if bareTarget is MapTypeSymbol {
            return "map"
        }
        if bareTarget is ChannelTypeSymbol {
            return "chan"
        }
        let rawName = BindingAuxHandleQueries.GetContainerRawDisplayName(bareTarget)
        let tick = rawName.IndexOf('`')
        return if tick > 0 {
            rawName.Substring(0, tick)
        } else {
            rawName
        }
    }
}
