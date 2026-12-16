// <copyright file="EffectiveType.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable

/// Projection families tracked by (cref:EffectiveType) (ADR-0233 D1).
@Flags
internal enum EffectiveTypeProjectionKind {
    None = 0,
    ManagedReferenceArrayElement = 1,
    DeclarationNullabilityWidening = 2,
    ObliviousContainerStorage = 4,
    LocalArrayRepair = 8,
    ParamsArrayStorage = 16,
    SharedCaptureCell = 32,
    AnalyzerApiRemapping = 64,
    ProjectedCallableSignature = 128
}

/// Selects whether a declaration query inspects body storage or signature spelling (ADR-0233 D1).
internal enum DeclarationTypeView {
    Storage = 0,
    Signature = 1
}

/// Audited reasons for reading Roslyn's unprojected C# type instead of G#'s effective type (ADR-0233 D5).
internal enum RawRoslynTypeReason {
    OverloadResolution = 0,
    CSharpConversionClassification = 1,
    SyntaxDispatch = 2,
    CoverageInventory = 3,
    DiagnosticReporting = 4,
    InteropMetadata = 5,
    PrePassAnalysis = 6
}

/// Inspection-only mapper callback used by (cref:EffectiveType) to lazily
/// materialize (cref:EffectiveType.EmittedGSharpType) without mutating import
/// tracking or anonymous-type registration state (ADR-0233 D1 / D3).
internal interface IInspectionTypeMapper {
    func MapTypeForInspection(type ITypeSymbol) GTypeReference?;
}

/// Canonical effective-type query result carrying raw Roslyn, effective Roslyn,
/// emitted G# type reference, and strict-delta projection provenance (ADR-0233 D1).
internal struct EffectiveType {
    private let materializedGSharpType GTypeReference?
    private let inspectionMapper IInspectionTypeMapper?

    private init(
        rawRoslynType ITypeSymbol?,
        baselineRoslynType ITypeSymbol?,
        effectiveRoslynType ITypeSymbol?,
        structuralProjectedRoslynType ITypeSymbol?,
        emittedGSharpType GTypeReference?,
        inspectionMapper IInspectionTypeMapper?,
        projectionKinds EffectiveTypeProjectionKind,
        acceptsNilInEmittedGSharp bool,
        elementAcceptsNilInEmittedGSharp bool
    ) {
        this.RawRoslynType = rawRoslynType
        this.BaselineRoslynType = baselineRoslynType
        this.EffectiveRoslynType = effectiveRoslynType
        this.StructuralProjectedRoslynType = structuralProjectedRoslynType
        this.materializedGSharpType = emittedGSharpType
        this.inspectionMapper = inspectionMapper
        this.ProjectionKinds = projectionKinds
        this.AcceptsNilInEmittedGSharp = acceptsNilInEmittedGSharp
        this.ElementAcceptsNilInEmittedGSharp = elementAcceptsNilInEmittedGSharp
    }

    /// Gets Roslyn's unprojected natural type, or `nil` for target-typed expressions.
    prop RawRoslynType ITypeSymbol? {
        get;
    }

    /// Gets the unprojected Roslyn baseline used for strict-delta comparison.
    prop BaselineRoslynType ITypeSymbol? {
        get;
    }

    /// Gets the effective Roslyn-domain type after all Roslyn-representable projections.
    prop EffectiveRoslynType ITypeSymbol? {
        get;
    }

    /// Gets the structural Roslyn projection (managed-reference array, local array repair,
    /// collection, query, or callable projection) when it differs from (cref:BaselineRoslynType),
    /// excluding standalone top-level declaration nullability widening.
    internal prop StructuralProjectedRoslynType ITypeSymbol? {
        get;
    }

    /// Gets (cref:StructuralProjectedRoslynType) when present, otherwise (cref:BaselineRoslynType).
    internal prop StructuralEffectiveRoslynType ITypeSymbol? ->
    this.StructuralProjectedRoslynType ?? this.BaselineRoslynType

    /// Gets the exact emitted G# type reference, materialized purely for inspection
    /// (without mutating imports or anonymous-type registration state).
    prop EmittedGSharpType GTypeReference? -> this.materializedGSharpType ??
        (
        if this.EffectiveRoslynType != nil {
            this.inspectionMapper?.MapTypeForInspection(this.EffectiveRoslynType)
        } else {
            default(GTypeReference?)
        }
    )

    /// Gets the bitmask of every projection family that actually changed the type
    /// relative to (cref:BaselineRoslynType).
    prop ProjectionKinds EffectiveTypeProjectionKind {
        get;
    }

    /// Gets a value indicating whether at least one projection family changed the type
    /// relative to (cref:BaselineRoslynType).
    prop WasProjected bool -> this.ProjectionKinds != EffectiveTypeProjectionKind.None

    /// Gets a value indicating whether this expression or declaration accepts `nil` in emitted G#.
    prop AcceptsNilInEmittedGSharp bool {
        get;
    }

    /// Gets a value indicating whether an array's element accepts `nil` in emitted G#.
    prop ElementAcceptsNilInEmittedGSharp bool {
        get;
    }

    /// Reports whether any of the specified projection flags are set.
    func HasProjection(kind EffectiveTypeProjectionKind) bool -> (this.ProjectionKinds & kind) !=
    EffectiveTypeProjectionKind.None

    shared {
        private const RoslynDomainOnlyMask EffectiveTypeProjectionKind =
        EffectiveTypeProjectionKind.ManagedReferenceArrayElement |
        EffectiveTypeProjectionKind.DeclarationNullabilityWidening |
        EffectiveTypeProjectionKind.LocalArrayRepair |
        EffectiveTypeProjectionKind.ProjectedCallableSignature

        private const GSharpOnlyMask EffectiveTypeProjectionKind =
        EffectiveTypeProjectionKind.AnalyzerApiRemapping |
        EffectiveTypeProjectionKind.ParamsArrayStorage |
        EffectiveTypeProjectionKind.SharedCaptureCell

        private const StructuralRoslynMask EffectiveTypeProjectionKind =
        EffectiveTypeProjectionKind.ManagedReferenceArrayElement |
        EffectiveTypeProjectionKind.LocalArrayRepair |
        EffectiveTypeProjectionKind.ProjectedCallableSignature

        /// Gets an empty (cref:EffectiveType) representing an untyped or unresolved query.
        internal let Empty EffectiveType = EffectiveType(
            nil,
            nil,
            nil,
            nil,
            nil,
            nil,
            EffectiveTypeProjectionKind.None,
            false,
            false
        )

        /// Constructs an (cref:EffectiveType) while enforcing ADR-0233 D1's strict-delta
        /// invariant independently for Roslyn-domain and G#-only projection families.
        internal func Create(
            rawRoslynType ITypeSymbol?,
            baselineRoslynType ITypeSymbol?,
            effectiveRoslynType ITypeSymbol?,
            emittedGSharpType GTypeReference?,
            baselineGSharpType GTypeReference?,
            candidateKinds EffectiveTypeProjectionKind,
            acceptsNilInEmittedGSharp bool,
            elementAcceptsNilInEmittedGSharp bool,
            structuralProjectedRoslynType ITypeSymbol? = nil,
            hasRoslynObliviousCandidate bool = false,
            hasGSharpObliviousCandidate bool = false,
            inspectionMapper IInspectionTypeMapper? = nil,
            preserveExplicitStructuralOverlay bool = false
        ) EffectiveType {
            let resolvedEffectiveRoslyn = effectiveRoslynType ?? baselineRoslynType
            let hasRoslynDelta = preserveExplicitStructuralOverlay ||
                !HasSameProjectedNullability(baselineRoslynType, resolvedEffectiveRoslyn)
            let hasGSharpDelta = if emittedGSharpType == nil {
                false
            } else if baselineGSharpType == nil {
                true
            } else {
                !GTypeReferenceEquals(baselineGSharpType, emittedGSharpType)
            }

            var normalized = candidateKinds
            if !hasRoslynDelta {
                normalized = normalized & ~RoslynDomainOnlyMask
            }
            if !hasGSharpDelta {
                normalized = normalized & ~GSharpOnlyMask
            }
            if (normalized & EffectiveTypeProjectionKind.ObliviousContainerStorage) != EffectiveTypeProjectionKind
                .None {
                let obliviousSurvives = if hasRoslynObliviousCandidate || hasGSharpObliviousCandidate {
                    (hasRoslynObliviousCandidate && hasRoslynDelta) || (hasGSharpObliviousCandidate && hasGSharpDelta)
                } else {
                    hasRoslynDelta || hasGSharpDelta
                }
                if !obliviousSurvives {
                    normalized = normalized & ~EffectiveTypeProjectionKind.ObliviousContainerStorage
                }
            }

            var resolvedStructural ITypeSymbol? = structuralProjectedRoslynType
            if !preserveExplicitStructuralOverlay &&
                resolvedStructural != nil &&
                HasSameProjectedNullability(baselineRoslynType, resolvedStructural) {
                resolvedStructural = nil
            }
            if resolvedStructural == nil &&
                hasRoslynDelta &&
                (normalized & StructuralRoslynMask) != EffectiveTypeProjectionKind.None {
                resolvedStructural = resolvedEffectiveRoslyn
            }

            return EffectiveType(
                rawRoslynType,
                baselineRoslynType,
                resolvedEffectiveRoslyn,
                resolvedStructural,
                emittedGSharpType,
                inspectionMapper,
                normalized,
                acceptsNilInEmittedGSharp,
                elementAcceptsNilInEmittedGSharp
            )
        }

        /// Compares two Roslyn type symbols with exact declared nullability,
        /// treating oblivious and non-null reference slots as equivalent in G# (#4570).
        internal func HasSameProjectedNullability(left ITypeSymbol?, right ITypeSymbol?) bool {
            if left == nil || right == nil {
                return left == nil && right == nil
            }
            if !SymbolEqualityComparer.IncludeNullability.Equals(left, right) ||
                NullabilityImportAdapter.IsDeclaredNullable(left) !=
            NullabilityImportAdapter.IsDeclaredNullable(right) {
                return false
            }
            if left is IArrayTypeSymbol leftArray && right is IArrayTypeSymbol rightArray {
                return leftArray.Rank == rightArray.Rank && NullabilityImportAdapter.IsElementDeclaredNullable(
                    leftArray
                ) ==
                NullabilityImportAdapter.IsElementDeclaredNullable(rightArray) &&
                    HasSameProjectedNullability(leftArray.ElementType, rightArray.ElementType)
            }
            if left is INamedTypeSymbol leftNamed && right is INamedTypeSymbol rightNamed {
                if !HasSameProjectedNullability(leftNamed.ContainingType, rightNamed.ContainingType) {
                    return false
                }
                if leftNamed.IsTupleType && rightNamed.IsTupleType {
                    if leftNamed.TupleElements.Length != rightNamed.TupleElements.Length {
                        return false
                    }
                    for var i = 0; i < leftNamed.TupleElements.Length; i++ {
                        if !HasSameProjectedNullability(
                            NullabilityImportAdapter.GetEffectiveTupleElementType(leftNamed, i),
                            NullabilityImportAdapter.GetEffectiveTupleElementType(rightNamed, i)
                        ) {
                            return false
                        }
                    }
                    return true
                }
                if leftNamed.TypeArguments.Length != rightNamed.TypeArguments.Length {
                    return false
                }
                for var i = 0; i < leftNamed.TypeArguments.Length; i++ {
                    if !HasSameProjectedNullability(
                        NullabilityImportAdapter.GetEffectiveTypeArgument(leftNamed, i),
                        NullabilityImportAdapter.GetEffectiveTypeArgument(rightNamed, i)
                    ) {
                        return false
                    }
                }
            }
            return true
        }

        /// Compares two (cref:GTypeReference) AST nodes structurally, including
        /// `IsNullable` and all nested type arguments and element shapes.
        internal func GTypeReferenceEquals(left GTypeReference?, right GTypeReference?) bool {
            if object.ReferenceEquals(left, right) {
                return true
            }
            if left == nil || right == nil || left.IsNullable != right.IsNullable {
                return false
            }
            if left is NamedTypeReference leftNamed && right is NamedTypeReference rightNamed {
                if !string.Equals(leftNamed.Name, rightNamed.Name, StringComparison.Ordinal) ||
                    leftNamed.TypeArguments.Count != rightNamed.TypeArguments.Count ||
                    !GTypeReferenceEquals(leftNamed.ContainingType, rightNamed.ContainingType) {
                    return false
                }
                for var i = 0; i < leftNamed.TypeArguments.Count; i++ {
                    if !GTypeReferenceEquals(leftNamed.TypeArguments[i], rightNamed.TypeArguments[i]) {
                        return false
                    }
                }
                return true
            }
            if left is ArrayTypeReference leftArray && right is ArrayTypeReference rightArray {
                return leftArray.Rank == rightArray.Rank &&
                    GTypeReferenceEquals(leftArray.ElementType, rightArray.ElementType)
            }
            if left is TupleTypeReference leftTuple && right is TupleTypeReference rightTuple {
                if leftTuple.ElementTypes.Count != rightTuple.ElementTypes.Count {
                    return false
                }
                for var i = 0; i < leftTuple.ElementTypes.Count; i++ {
                    if !GTypeReferenceEquals(leftTuple.ElementTypes[i], rightTuple.ElementTypes[i]) {
                        return false
                    }
                }
                let leftNames = leftTuple.ElementNames
                let rightNames = rightTuple.ElementNames
                if leftNames == nil && rightNames == nil {
                    return true
                }
                if leftNames == nil || rightNames == nil || leftNames.Count != rightNames.Count {
                    return false
                }
                for var i = 0; i < leftNames.Count; i++ {
                    if !string.Equals(leftNames[i], rightNames[i], StringComparison.Ordinal) {
                        return false
                    }
                }
                return true
            }
            if left is PointerTypeReference leftPtr && right is PointerTypeReference rightPtr {
                return GTypeReferenceEquals(leftPtr.ElementType, rightPtr.ElementType)
            }
            if left is ManagedReferenceTypeReference leftRef && right is ManagedReferenceTypeReference rightRef {
                return leftRef.IsReadOnly == rightRef.IsReadOnly &&
                    GTypeReferenceEquals(leftRef.ElementType, rightRef.ElementType)
            }
            if left is NativeSliceTypeReference leftSlice && right is NativeSliceTypeReference rightSlice {
                return leftSlice.IsReadOnly == rightSlice.IsReadOnly &&
                    GTypeReferenceEquals(leftSlice.ElementType, rightSlice.ElementType)
            }
            if left is ArrowTypeReference leftArrow && right is ArrowTypeReference rightArrow {
                if leftArrow.IsAsync != rightArrow.IsAsync ||
                    leftArrow.ParameterTypes.Count != rightArrow.ParameterTypes.Count ||
                    leftArrow.ReturnTypes.Count != rightArrow.ReturnTypes.Count {
                    return false
                }
                for var i = 0; i < leftArrow.ParameterTypes.Count; i++ {
                    if !GTypeReferenceEquals(leftArrow.ParameterTypes[i], rightArrow.ParameterTypes[i]) {
                        return false
                    }
                }
                for var i = 0; i < leftArrow.ReturnTypes.Count; i++ {
                    if !GTypeReferenceEquals(leftArrow.ReturnTypes[i], rightArrow.ReturnTypes[i]) {
                        return false
                    }
                }
                return true
            }
            if left is FunctionPointerTypeReference leftFn && right is FunctionPointerTypeReference rightFn {
                if leftFn.IsManaged != rightFn.IsManaged ||
                    leftFn.IsUnmanagedExtended != rightFn.IsUnmanagedExtended ||
                    leftFn.CallingConvention != rightFn.CallingConvention ||
                    leftFn.ParameterTypes.Count != rightFn.ParameterTypes.Count ||
                    leftFn.UnmanagedConventions.Count != rightFn.UnmanagedConventions.Count ||
                    !GTypeReferenceEquals(leftFn.ReturnType, rightFn.ReturnType) {
                    return false
                }
                for var i = 0; i < leftFn.ParameterTypes.Count; i++ {
                    if !GTypeReferenceEquals(leftFn.ParameterTypes[i], rightFn.ParameterTypes[i]) {
                        return false
                    }
                }
                for var i = 0; i < leftFn.UnmanagedConventions.Count; i++ {
                    if !string.Equals(
                        leftFn.UnmanagedConventions[i],
                        rightFn.UnmanagedConventions[i],
                        StringComparison.Ordinal
                    ) {
                        return false
                    }
                }
                return true
            }
            return false
        }
    }
}

/// Effective callable projection result for an invocation or object creation (ADR-0233 D1).
internal struct ProjectedCallable {
    init(
        originalMethod IMethodSymbol?,
        projectedMethod IMethodSymbol?,
        effectiveReturnType EffectiveType,
        effectiveParameterTypes ImmutableArray[EffectiveType]
    ) {
        this.OriginalMethod = originalMethod
        this.ProjectedMethod = projectedMethod
        this.EffectiveReturnType = effectiveReturnType
        this.EffectiveParameterTypes = effectiveParameterTypes
    }

    /// Gets the original unprojected Roslyn method symbol, if resolved.
    prop OriginalMethod IMethodSymbol? {
        get;
    }

    /// Gets the projected Roslyn method symbol, or `nil` when unchanged.
    prop ProjectedMethod IMethodSymbol? {
        get;
    }

    /// Gets the effective return type of the callable.
    prop EffectiveReturnType EffectiveType {
        get;
    }

    /// Gets the effective parameter types of the callable.
    prop EffectiveParameterTypes ImmutableArray[EffectiveType] {
        get;
    }

    /// Gets a value indicating whether the callable itself was projected.
    prop WasProjected bool -> this.ProjectedMethod != nil

    shared {
        internal let Empty ProjectedCallable = ProjectedCallable(
            nil,
            nil,
            EffectiveType.Empty,
            ImmutableArray[EffectiveType].Empty
        )
    }
}

/// Monotonic overlay version counter shared across per-document projection overlay tables (ADR-0233 D3).
internal class OverlayEpochCounter {
    private var version int64

    /// Gets the current overlay epoch version.
    prop Version int64 -> this.version

    /// Advances the overlay epoch so cached effective-type queries observe the mutation.
    func Bump() {
        this.version++
    }
}

/// Dictionary wrapper that advances an (cref:OverlayEpochCounter) on every mutation
/// so effective-type memoization invalidates in O(1) without scanning overlay entries.
internal class EpochTrackedDictionary[TKey, TValue] {
    private let inner Dictionary[TKey, TValue]
    private let epoch OverlayEpochCounter

    init(epoch OverlayEpochCounter, comparer IEqualityComparer[TKey]? = nil) {
        this.epoch = epoch
        this.inner = if comparer == nil {
            Dictionary[TKey, TValue]()
        } else {
            Dictionary[TKey, TValue](comparer)
        }
    }

    prop Count int32 -> this.inner.Count

    prop Keys Dictionary[TKey, TValue].KeyCollection -> this.inner.Keys

    prop Values Dictionary[TKey, TValue].ValueCollection -> this.inner.Values

    prop this[key TKey]TValue {
        get -> this.inner[key]
        set {
            this.inner[key] = value
            this.epoch.Bump()
        }
    }

    func ContainsKey(key TKey) bool -> this.inner.ContainsKey(key)

    func TryGetValue(key TKey, out value TValue) bool -> this.inner.TryGetValue(key, out value)

    func Add(key TKey, value TValue) {
        this.inner.Add(key, value)
        this.epoch.Bump()
    }

    func TryAdd(key TKey, value TValue) bool {
        if this.inner.TryAdd(key, value) {
            this.epoch.Bump()
            return true
        }
        return false
    }

    func Remove(key TKey) bool {
        if this.inner.Remove(key) {
            this.epoch.Bump()
            return true
        }
        return false
    }

    func Clear() {
        if this.inner.Count > 0 {
            this.inner.Clear()
            this.epoch.Bump()
        }
    }

    func GetEnumerator() Dictionary[TKey, TValue].Enumerator -> this.inner.GetEnumerator()

    func Snapshot(comparer IEqualityComparer[TKey]? = nil) Dictionary[TKey, TValue] ->
    if comparer == nil {
        Dictionary[TKey, TValue](this.inner)
    } else {
        Dictionary[TKey, TValue](this.inner, comparer)
    }
}

/// HashSet wrapper that advances an (cref:OverlayEpochCounter) on every mutation.
internal class EpochTrackedHashSet[T] {
    private let inner HashSet[T]
    private let epoch OverlayEpochCounter

    init(epoch OverlayEpochCounter, comparer IEqualityComparer[T]? = nil) {
        this.epoch = epoch
        this.inner = if comparer == nil {
            HashSet[T]()
        } else {
            HashSet[T](comparer)
        }
    }

    prop Count int32 -> this.inner.Count

    func Contains(item T) bool -> this.inner.Contains(item)

    func Add(item T) bool {
        if this.inner.Add(item) {
            this.epoch.Bump()
            return true
        }
        return false
    }

    func Remove(item T) bool {
        if this.inner.Remove(item) {
            this.epoch.Bump()
            return true
        }
        return false
    }

    func Clear() {
        if this.inner.Count > 0 {
            this.inner.Clear()
            this.epoch.Bump()
        }
    }

    func CopyTo(array[]T, arrayIndex int32) -> this.inner.CopyTo(array, arrayIndex)

    func ExceptWith(other IEnumerable[T]) {
        let before = this.inner.Count
        this.inner.ExceptWith(other)
        if this.inner.Count != before {
            this.epoch.Bump()
        }
    }

    func IntersectWith(other IEnumerable[T]) {
        let before = this.inner.Count
        this.inner.IntersectWith(other)
        if this.inner.Count != before {
            this.epoch.Bump()
        }
    }

    func UnionWith(other IEnumerable[T]) {
        let before = this.inner.Count
        this.inner.UnionWith(other)
        if this.inner.Count != before {
            this.epoch.Bump()
        }
    }

    func GetEnumerator() HashSet[T].Enumerator -> this.inner.GetEnumerator()
}
