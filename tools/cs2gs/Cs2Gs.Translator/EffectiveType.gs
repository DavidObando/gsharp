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
    func HasProjection(kind EffectiveTypeProjectionKind) bool -> (
        this.ProjectionKinds & kind
    ) != EffectiveTypeProjectionKind.None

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
            inspectionMapper IInspectionTypeMapper? = nil
        ) EffectiveType {
            let resolvedEffectiveRoslyn = effectiveRoslynType ?? baselineRoslynType
            let hasRoslynDelta = !HasSameProjectedNullability(baselineRoslynType, resolvedEffectiveRoslyn)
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
            if (normalized & EffectiveTypeProjectionKind.ObliviousContainerStorage) !=
                EffectiveTypeProjectionKind.None {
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
            if resolvedStructural != nil && HasSameProjectedNullability(baselineRoslynType, resolvedStructural) {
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
                return leftArray.Rank == rightArray.Rank &&
                    NullabilityImportAdapter.IsElementDeclaredNullable(leftArray) ==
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
        /// @param identityConvertible Set when the C# types are already known to be identity-convertible
        /// (for example by-reference operands): tuple element names and scope-relative name
        /// qualification (`Runner.Outer` versus `Outer`) are then ignored at every depth.
        internal func GTypeReferenceEquals(
            left GTypeReference?,
            right GTypeReference?,
            identityConvertible bool = false
        ) bool {
            if object.ReferenceEquals(left, right) {
                return true
            }
            if left == nil || right == nil || left.IsNullable != right.IsNullable {
                return false
            }
            if left is NamedTypeReference leftNamed && right is NamedTypeReference rightNamed {
                if !SameNominalName(leftNamed.Name, rightNamed.Name, identityConvertible) ||
                    leftNamed.TypeArguments.Count != rightNamed.TypeArguments.Count ||
                    !GTypeReferenceEquals(leftNamed.ContainingType, rightNamed.ContainingType, identityConvertible) {
                    return false
                }
                for var i = 0; i < leftNamed.TypeArguments.Count; i++ {
                    if !GTypeReferenceEquals(
                        leftNamed.TypeArguments[i],
                        rightNamed.TypeArguments[i],
                        identityConvertible
                    ) {
                        return false
                    }
                }
                return true
            }
            if left is ArrayTypeReference leftArray && right is ArrayTypeReference rightArray {
                return leftArray.Rank == rightArray.Rank &&
                    GTypeReferenceEquals(leftArray.ElementType, rightArray.ElementType, identityConvertible)
            }
            if left is TupleTypeReference leftTuple && right is TupleTypeReference rightTuple {
                if leftTuple.ElementTypes.Count != rightTuple.ElementTypes.Count {
                    return false
                }
                for var i = 0; i < leftTuple.ElementTypes.Count; i++ {
                    if !GTypeReferenceEquals(
                        leftTuple.ElementTypes[i],
                        rightTuple.ElementTypes[i],
                        identityConvertible
                    ) {
                        return false
                    }
                }
                if identityConvertible {
                    return true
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
                return GTypeReferenceEquals(leftPtr.ElementType, rightPtr.ElementType, identityConvertible)
            }
            if left is ManagedReferenceTypeReference leftRef && right is ManagedReferenceTypeReference rightRef {
                return leftRef.IsReadOnly == rightRef.IsReadOnly &&
                    GTypeReferenceEquals(leftRef.ElementType, rightRef.ElementType, identityConvertible)
            }
            if left is NativeSliceTypeReference leftSlice && right is NativeSliceTypeReference rightSlice {
                return leftSlice.IsReadOnly == rightSlice.IsReadOnly &&
                    GTypeReferenceEquals(leftSlice.ElementType, rightSlice.ElementType, identityConvertible)
            }
            if left is ArrowTypeReference leftArrow && right is ArrowTypeReference rightArrow {
                if leftArrow.IsAsync != rightArrow.IsAsync ||
                    leftArrow.ParameterTypes.Count != rightArrow.ParameterTypes.Count ||
                    leftArrow.ReturnTypes.Count != rightArrow.ReturnTypes.Count {
                    return false
                }
                for var i = 0; i < leftArrow.ParameterTypes.Count; i++ {
                    if !GTypeReferenceEquals(
                        leftArrow.ParameterTypes[i],
                        rightArrow.ParameterTypes[i],
                        identityConvertible
                    ) {
                        return false
                    }
                }
                for var i = 0; i < leftArrow.ReturnTypes.Count; i++ {
                    if !GTypeReferenceEquals(leftArrow.ReturnTypes[i], rightArrow.ReturnTypes[i], identityConvertible) {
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
                    !GTypeReferenceEquals(leftFn.ReturnType, rightFn.ReturnType, identityConvertible) {
                    return false
                }
                for var i = 0; i < leftFn.ParameterTypes.Count; i++ {
                    if !GTypeReferenceEquals(leftFn.ParameterTypes[i], rightFn.ParameterTypes[i], identityConvertible) {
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

        private func SameNominalName(left string, right string, scopeRelative bool) bool -> string.Equals(
            left,
            right,
            StringComparison.Ordinal
        ) ||
            scopeRelative &&
                (
                    left.EndsWith("." + right, StringComparison.Ordinal) ||
                        right.EndsWith("." + left, StringComparison.Ordinal)
                )
    }
}

/// Lazy resolver callback used by (cref:ProjectedCallable) to materialize
/// effective return and parameter types only when queried (ADR-0233 D1).
internal interface IProjectedCallableResolver {
    func ResolveCallableReturnType(original IMethodSymbol?, projected IMethodSymbol?) EffectiveType;

    func ResolveCallableParameterTypes(original IMethodSymbol?, projected IMethodSymbol?) ImmutableArray[EffectiveType];
}

/// Effective callable projection result for an invocation or object creation (ADR-0233 D1).
internal struct ProjectedCallable {
    private let callableResolver IProjectedCallableResolver?

    init(originalMethod IMethodSymbol?, projectedMethod IMethodSymbol?, callableResolver IProjectedCallableResolver?) {
        this.OriginalMethod = originalMethod
        this.ProjectedMethod = projectedMethod
        this.callableResolver = callableResolver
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
    prop EffectiveReturnType EffectiveType ->
    if this.callableResolver != nil {
        this.callableResolver.ResolveCallableReturnType(this.OriginalMethod, this.ProjectedMethod)
    } else {
        EffectiveType.Empty
    }

    /// Gets the effective parameter types of the callable.
    prop EffectiveParameterTypes ImmutableArray[EffectiveType] ->
    if this.callableResolver != nil {
        this.callableResolver.ResolveCallableParameterTypes(this.OriginalMethod, this.ProjectedMethod)
    } else {
        ImmutableArray[EffectiveType].Empty
    }

    /// Gets a value indicating whether the callable itself was projected.
    prop WasProjected bool -> this.ProjectedMethod != nil

    shared {
        internal let Empty ProjectedCallable = ProjectedCallable(nil, nil, nil)
    }
}

/// Monotonic overlay version counter shared across per-document projection overlay tables (ADR-0233 D3).
internal class OverlayEpochCounter {
    private let parent OverlayEpochCounter?
    private var version int64

    init(parent OverlayEpochCounter? = nil) {
        this.parent = parent
    }

    /// Gets the current overlay epoch version.
    prop Version int64 -> this.version

    /// Advances the overlay epoch (and any parent document epoch) so cached effective-type queries observe the mutation.
    func Bump() {
        this.version++
        this.parent?.Bump()
    }
}

/// Dictionary wrapper that advances an (cref:OverlayEpochCounter) on semantic mutations
/// so effective-type memoization invalidates in O(1) without scanning overlay entries.
internal class EpochTrackedDictionary[TKey, TValue] {
    private let inner Dictionary[TKey, TValue]
    private let epoch OverlayEpochCounter
    private let ignoreDefaultInsert bool

    init(epoch OverlayEpochCounter, comparer IEqualityComparer[TKey]? = nil, ignoreDefaultInsert bool = false) {
        this.epoch = epoch
        this.ignoreDefaultInsert = ignoreDefaultInsert
        this.inner = if comparer == nil { Dictionary[TKey, TValue]() } else { Dictionary[TKey, TValue](comparer) }
    }

    prop Count int32 -> this.inner.Count

    prop Keys Dictionary[TKey, TValue].KeyCollection -> this.inner.Keys

    prop Values Dictionary[TKey, TValue].ValueCollection -> this.inner.Values

    prop this[key TKey]TValue {
        get -> this.inner[key]
        set {
            let hadExisting = this.inner.TryGetValue(key, out var existing)
            this.inner[key] = value
            if hadExisting {
                if !ValuesEqual(existing, value) {
                    this.epoch.Bump()
                }
            } else if !this.ignoreDefaultInsert || !IsDefaultValue(value) {
                this.epoch.Bump()
            }
        }
    }

    func ContainsKey(key TKey) bool -> this.inner.ContainsKey(key)

    func TryGetValue(key TKey, out value TValue) bool -> this.inner.TryGetValue(key, out value)

    func Add(key TKey, value TValue) {
        this.inner.Add(key, value)
        if !this.ignoreDefaultInsert || !IsDefaultValue(value) {
            this.epoch.Bump()
        }
    }

    func TryAdd(key TKey, value TValue) bool {
        if this.inner.TryAdd(key, value) {
            if !this.ignoreDefaultInsert || !IsDefaultValue(value) {
                this.epoch.Bump()
            }
            return true
        }
        return false
    }

    func Remove(key TKey) bool {
        if this.inner.TryGetValue(key, out var existing) && this.inner.Remove(key) {
            if !this.ignoreDefaultInsert || !IsDefaultValue(existing) {
                this.epoch.Bump()
            }
            return true
        }
        return false
    }

    func Clear() {
        if this.inner.Count > 0 {
            var shouldBump = !this.ignoreDefaultInsert
            if !shouldBump {
                for entry in this.inner {
                    if !IsDefaultValue(entry.Value) {
                        shouldBump = true
                        break
                    }
                }
            }
            this.inner.Clear()
            if shouldBump {
                this.epoch.Bump()
            }
        }
    }

    func GetEnumerator() Dictionary[TKey, TValue].Enumerator -> this.inner.GetEnumerator()

    func Snapshot(comparer IEqualityComparer[TKey]? = nil) Dictionary[TKey, TValue] ->
    if comparer == nil { Dictionary[TKey, TValue](this.inner) } else { Dictionary[TKey, TValue](this.inner, comparer) }

    shared {
        private func IsDefaultValue(value TValue) bool -> EqualityComparer[TValue].Default.Equals(
            value,
            default(TValue)
        )

        private func ValuesEqual(left TValue, right TValue) bool {
            if left is ITypeSymbol leftType && right is ITypeSymbol rightType {
                return EffectiveType.HasSameProjectedNullability(leftType, rightType)
            }
            if left is GTypeReference leftRef && right is GTypeReference rightRef {
                return EffectiveType.GTypeReferenceEquals(leftRef, rightRef)
            }
            return EqualityComparer[TValue].Default.Equals(left, right)
        }
    }
}

/// Derived memoization cache whose reads are validated against an (cref:OverlayEpochCounter)
/// and whose writes never advance the epoch (ADR-0233 D3).
internal class EpochVersionedCache[TKey, TValue] {
    private let inner Dictionary[TKey, (Epoch int64, Value TValue)]
    private let epoch OverlayEpochCounter

    init(epoch OverlayEpochCounter, comparer IEqualityComparer[TKey]? = nil) {
        this.epoch = epoch
        this.inner = if comparer == nil {
            Dictionary[TKey, (Epoch int64, Value TValue)]()
        } else {
            Dictionary[TKey, (Epoch int64, Value TValue)](comparer)
        }
    }

    prop Count int32 -> this.inner.Count

    prop Keys Dictionary[TKey, (Epoch int64, Value TValue)].KeyCollection -> this.inner.Keys

    prop this[key TKey]TValue {
        get -> this.inner[key].Value
        set {
            this.inner[key] = (this.epoch.Version, value)
        }
    }

    func TryGetValue(key TKey, out value TValue) bool {
        if this.inner.TryGetValue(key, out var entry) && entry.Epoch == this.epoch.Version {
            value = entry.Value
            return true
        }
        value = default(TValue)
        return false
    }

    func TryGetUnversionedValue(key TKey, out value TValue) bool {
        if this.inner.TryGetValue(key, out var entry) {
            value = entry.Value
            return true
        }
        value = default(TValue)
        return false
    }

    func Add(key TKey, value TValue) {
        this.inner[key] = (this.epoch.Version, value)
    }

    func Remove(key TKey) bool -> this.inner.Remove(key)

    func Clear() -> this.inner.Clear()
}

/// HashSet wrapper that advances an (cref:OverlayEpochCounter) on every mutation.
internal class EpochTrackedHashSet[T] {
    private let inner HashSet[T]
    private let epoch OverlayEpochCounter

    init(epoch OverlayEpochCounter, comparer IEqualityComparer[T]? = nil) {
        this.epoch = epoch
        this.inner = if comparer == nil { HashSet[T]() } else { HashSet[T](comparer) }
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

    func CopyTo(array []T, arrayIndex int32) -> this.inner.CopyTo(array, arrayIndex)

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
