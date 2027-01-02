// <copyright file="Conversion.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis
import System.Collections
import System.Reflection
import System.Linq

/// Type conversion classifier.
class Conversion {
    // Issue #1482: the implicit numeric-widening lattice and the numeric
    // primitive set now live in the single authoritative
    // `NumericWideningLattice` helper. Conversion classification and overload
    // "better conversion" ranking both query that one table so they cannot
    // drift apart (they previously disagreed about native-int widening).
    private convenience init(exists bool, isIdentity bool, isImplicit bool) {
        init(exists, isIdentity, isImplicit, false)
    }

    private convenience init(exists bool, isIdentity bool, isImplicit bool, isStructuralProjection bool) {
        init(exists, isIdentity, isImplicit, isStructuralProjection, false)
    }

    private init(
        exists bool,
        isIdentity bool,
        isImplicit bool,
        isStructuralProjection bool,
        requiresPlatformNilCheck bool
    ) {
        Exists = exists
        IsIdentity = isIdentity
        IsImplicit = isImplicit
        IsStructuralProjection = isStructuralProjection
        RequiresPlatformNilCheck = requiresPlatformNilCheck
    }

    /// The container kinds that have argument positions but no generic
    /// argument list. Distinct from the CLR type on purpose: `[]T` and
    /// `[N]T` are both backed by `T[]` (issue #3962), so a CLR
    /// comparison alone would treat `[3]string!` and `[]string` as
    /// one container.
    private enum CompositeContainerKind {
        None,
        Slice,
        FixedArray,
        Rectangular,
        Map,
        Tuple
    }

    /// Describes corresponding type arguments under ADR-0186 §3.
    private enum PlatformArgumentRelation {
        Same,
        Widening,
        IllegalFromPlatform,
        IllegalToPlatform,
        IllegalUnknown,
        IllegalMixed,
        Incompatible,
        Unrelated
    }

    /// Gets a value indicating whether the conversion exists or not.
    prop Exists bool {
        get;
    }

    /// Gets whether invariant arguments rule out this conversion before structural projection.
    internal prop IsInvariantArgumentMismatch bool -> object.ReferenceEquals(this, InvariantArgumentMismatch)

    /// Gets a value indicating whether the conversion is identity or not.
    prop IsIdentity bool {
        get;
    }

    /// Gets a value indicating whether the conversion is implicit or not.
    prop IsImplicit bool {
        get;
    }

    /// Gets a value indicating whether this conversion constructs a target through ADR-0148 structural
    /// projection.
    prop IsStructuralProjection bool {
        get;
    }

    /// Gets a value indicating whether this conversion carries a platform
    /// value (`T!`) into a destination whose declared type is a
    /// <b>non-null reference type</b>, so ADR-0186 §4's runtime nil check must
    /// be inserted at the coercion point.
    ///
    /// The flag exists because ADR-0186 §4's rule is stated over the
    /// <em>destination's</em> nullability, not over the literal type `T`:
    /// `T! → T`, `T! → object`, `T! → BaseClass` and
    /// `T! → ISomeInterface` are all such destinations and all check,
    /// while `T! → T?`, `T! → object?` and `T! → U!` are not and
    /// do not. Classification is the only place that distinction is available
    /// as a single fact, so it is recorded here rather than re-derived at each
    /// of `BindConversion`'s callers — which is precisely the
    /// per-site-predicate shape ADR-0186 exists to remove.
    prop RequiresPlatformNilCheck bool {
        get;
    }

    /// Gets a value indicating whether the conversion is explicit or not.
    prop IsExplicit bool -> Exists && !IsImplicit

    private class TypeSymbolShapeTree {
        init(
            clrHeads []Type?,
            symbolHeads []TypeSymbol?,
            arrayRanks []int32,
            arrayIsSz []bool,
            childStarts []int32,
            childCounts []int32,
            childIndices []int32,
            depths []int32,
            sizes []int32
        ) {
            this.ClrHeads = clrHeads
            this.SymbolHeads = symbolHeads
            this.ArrayRanks = arrayRanks
            this.ArrayIsSz = arrayIsSz
            this.ChildStarts = childStarts
            this.ChildCounts = childCounts
            this.ChildIndices = childIndices
            this.Depths = depths
            this.Sizes = sizes
        }

        prop ClrHeads []Type? {
            get;
        }

        prop SymbolHeads []TypeSymbol? {
            get;
        }

        prop ArrayRanks []int32 {
            get;
        }

        prop ArrayIsSz []bool {
            get;
        }

        prop ChildStarts []int32 {
            get;
        }

        prop ChildCounts []int32 {
            get;
        }

        prop ChildIndices []int32 {
            get;
        }

        prop Depths []int32 {
            get;
        }

        prop Sizes []int32 {
            get;
        }
    }

    private class ActiveConversionPair {
        init(from TypeSymbol, to TypeSymbol) {
            this.From = from
            this.To = to
        }

        prop From TypeSymbol {
            get;
        }

        prop To TypeSymbol {
            get;
        }

        var FromTree TypeSymbolShapeTree? = nil
        var ToTree TypeSymbolShapeTree? = nil
    }

    shared {
        /// States that there's no conversion between the given types.
        let None Conversion = Conversion(exists: false, isIdentity: false, isImplicit: false)

        private let InvariantArgumentMismatch Conversion = Conversion(
            exists: false,
            isIdentity: false,
            isImplicit: false
        )

        /// States that there's an identity conversion between the given types.
        let Identity Conversion = Conversion(exists: true, isIdentity: true, isImplicit: true)

        /// States that there's an implicit conversion between the given types.
        let Implicit Conversion = Conversion(exists: true, isIdentity: false, isImplicit: true)

        /// States that there's an explicit conversion between the given types.
        let Explicit Conversion = Conversion(exists: true, isIdentity: false, isImplicit: false)

        /// ADR-0148: a safe structural projection that constructs a new concrete
        /// target through its public constructor/member surface.
        let StructuralProjection Conversion = Conversion(
            exists: true,
            isIdentity: false,
            isImplicit: true,
            isStructuralProjection: true
        )

        /// ADR-0186 §3/§4: an implicit conversion of a platform value `T!`
        /// into a <b>non-null reference</b> destination. Implicit and operator-free
        /// in the source, but a runtime nil check is inserted at the coercion
        /// point.
        ///
        /// Deliberately <b>not</b> (cref:Identity), for two independent
        /// reasons an implementer will otherwise hit in sequence.
        /// `ConversionClassifier.BindConversion` returns the source expression
        /// untouched on an identity classification, so an identity `T! → T`
        /// would silently reach no materialisation arm and §4's check would never
        /// be emitted anywhere. And the overload ranker prefers identity over
        /// implicit, so an identity `T! → T?` beside an implicit `T! → T`
        /// would invert §3's tie-break, which states the opposite (`T` wins).
        /// Both platform rows are therefore plain implicit conversions,
        /// distinguished by this flag, and §3's tie-break is stated once, in the
        /// ranker, rather than falling out of a classification accident.
        let PlatformChecked Conversion = Conversion(
            exists: true,
            isIdentity: false,
            isImplicit: true,
            isStructuralProjection: false,
            requiresPlatformNilCheck: true
        )

        /// Clasifies the convertibility from one type to the other.
        /// @param from From type.
        /// @param to To type.
        /// @returns The conversion mapping between the two types.
        func Classify(from TypeSymbol, to TypeSymbol) Conversion -> ClassifyCore(
            from,
            to,
            allowStructuralProjection: true
        )

        /// ADR-0186 §3 rule 3, asked about a single ARGUMENT position: is
        /// [`source`](paramref) to [`target`](paramref) one of the
        /// relations a constructed type must <b>not</b> permit — `C[T!]
        /// -> C[T]`, `C[T] -> C[T!]` or `C[T?] -> C[T!]`.
        ///
        /// The companion of (cref:IsPlatformArgumentWidening), and exposed
        /// for the same reason: `MemberLookup`'s symbolic-indexer
        /// applicability check has to reject what rule 3 rejects, and its own
        /// same-type helper deliberately looks through the platform wrapper
        /// (which is the right answer for member hiding and the wrong one here).
        /// @param source The source argument position.
        /// @param target The target argument position.
        /// @returns `true` for a relation rule 3 forbids.
        internal func IsPlatformArgumentIllegal(source TypeSymbol?, target TypeSymbol?) bool -> (
            ContainsPlatformType(source) || ContainsPlatformType(target)
        ) &&
            IsIllegalPlatformArgumentRelation(RelatePlatformArguments(source, target))

        /// ADR-0186 §3 rule 2, asked about a single ARGUMENT position: is
        /// [`source`](paramref) to [`target`](paramref) the one
        /// widening a constructed type permits, `C[T!] -> C[T?]`.
        ///
        /// Exposed so that `MemberLookup`'s symbolic-indexer applicability
        /// check can ask the same question the conversion classifier asks,
        /// instead of restating the rule. It is deliberately NOT
        /// `Conversion.Classify`: at the top level `T! -> T` is an
        /// implicit (checked) conversion, and admitting that INSIDE an invariant
        /// type argument is precisely the aliasing unsoundness rule 3 exists to
        /// reject.
        /// @param source The source argument position.
        /// @param target The target argument position.
        /// @returns `true` for rule 2's permitted widening.
        internal func IsPlatformArgumentWidening(
            source TypeSymbol?,
            target TypeSymbol?
        ) bool -> RelatePlatformArguments(source, target) == PlatformArgumentRelation.Widening

        internal func IsArrayElementInterface(definition Type) bool -> (
            definition.FullName is "System.Collections.Generic.IEnumerable`1" or
                "System.Collections.Generic.ICollection`1" or
                "System.Collections.Generic.IList`1" or
                "System.Collections.Generic.IReadOnlyCollection`1" or
                "System.Collections.Generic.IReadOnlyList`1"
        )

        /// ADR-0186 §3, asked about a whole <b>container pair</b> rather than a
        /// single argument position: does the rule speak to
        /// [`source`](paramref) to [`target`](paramref) at all, and if
        /// so does it admit the conversion.
        ///
        /// This is the guarded entry (cref:ClassifyCore) itself uses, and
        /// it is the one an outside caller wants. The two per-argument
        /// predicates above assume their container has <b>already</b> been matched
        /// — asked about the containers themselves they have no shape guard, so an
        /// ordinary upcast such as `[]string! -> object`, whose two sides
        /// have no corresponding argument positions to compare, comes back
        /// `Illegal`. This entry declines for such a pair, and for a function
        /// shape and a pair whose platform-ness already agrees. Value-type
        /// containers admit rule 2's widening; other argument mismatches retain
        /// their ordinary conversion rules.
        ///
        /// Exposed for `MemberLookup`'s symbolic-indexer applicability check,
        /// which has to ask it <b>before</b> its own same-type fast path — that
        /// helper looks through the platform wrapper by design, which is the right
        /// answer for member hiding and would otherwise pre-empt this rule with
        /// <em>identity</em>.
        /// @param source The source type.
        /// @param target The target type.
        /// @param isImplicit When this returns `true`: whether the conversion is
        /// admitted (rule 2's widening) rather than rejected (rule 3).
        /// @returns `true` when ADR-0186 §3 decides this pair.
        internal func TryRelatePlatformContainer(
            source TypeSymbol?,
            target TypeSymbol?,
            out isImplicit bool
        ) bool -> TryRelatePlatformContainer(source, target, out isImplicit, out _)

        /// Applies ADR-0186 §3 and identifies the illegal direction needed by
        /// imported-call diagnostics.
        /// @param source The source type.
        /// @param target The target type.
        /// @param isImplicit Whether the relation is the legal widening.
        /// @param rejectsImportedParameter Whether a source position violates the imported parameter's stated contract.
        /// @returns `true` when rule 3 owns the relation.
        internal func TryRelatePlatformContainer(
            source TypeSymbol?,
            target TypeSymbol?,
            out isImplicit bool,
            out rejectsImportedParameter bool
        ) bool {
            if TryClassifyPlatformTypeArgumentMismatch(
                source,
                target,
                out var conversion,
                out rejectsImportedParameter
            ) {
                isImplicit = conversion.IsImplicit
                return true
            }
            isImplicit = false
            rejectsImportedParameter = false
            return false
        }

        /// Whether a platform type appears anywhere in the type structure.
        /// @param type The type to scan.
        /// @returns `true` when the type contains a platform position.
        internal func ContainsPlatformTypeInStructure(type TypeSymbol?) bool -> ContainsPlatformType(type)

        /// Recognizes source and imported interfaces, including symbolic constructed owners.
        /// @param type The candidate interface type.
        /// @returns Whether the type denotes an interface.
        internal func IsInterfaceLikeType(type TypeSymbol?) bool -> ConversionMetadataHelpers.IsInterfaceType(type)

        /// Checks the actual runtime relation of a slot already admitted by CLR
        /// applicability; this does not replace a declared nullability contract.
        /// @param source The argument's actual type.
        /// @param target The emitted MethodSpec slot.
        /// @returns Whether their runtime shapes satisfy identity or reference variance.
        internal func HasClrArgumentRuntimeRelation(
            source TypeSymbol,
            target TypeSymbol
        ) bool -> TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) ||
            (
                !source.IsValueTypeNullable &&
                    (
                        IsMapInterfaceReferenceUpcast(
                            source.StripReferenceNullability(deep: false),
                            target.StripReferenceNullability(deep: false)
                        ) ||
                            TryClassifyConstructedImportedReferenceConversion(
                                source.StripReferenceNullability(deep: false),
                                target.StripReferenceNullability(deep: false),
                                clrArgumentBoundary: true
                            )
                    )
            )

        /// Preserves the CLR call boundary for stated arguments at oblivious parameter positions.
        internal func CanUseObliviousClrArgumentView(source TypeSymbol, target TypeSymbol) bool ->
        IsReferenceLikeTarget(source.StripToBareShape()) &&
            IsReferenceLikeTarget(target.StripToBareShape()) &&
            (!source.IsStatedNullable || target.ReferenceNullability != ReferenceNullabilityKind.NotNull) &&
            TryRelatePlatformContainer(source, target, out var isImplicit, out var rejectsImportedParameter) &&
            !isImplicit &&
            !rejectsImportedParameter &&
            HasClrArgumentRuntimeRelation(source, target)

        /// Classifies only pre-ADR-0148 conversions. Projection planning uses this
        /// to keep member conversion non-recursive.
        /// @param from The source type.
        /// @param to The target type.
        /// @returns The non-structural conversion.
        internal func ClassifyNonStructural(from TypeSymbol, to TypeSymbol) Conversion -> ClassifyCore(
            from,
            to,
            allowStructuralProjection: false
        )

        internal func HaveCompatibleOptionalContracts(
            source TypeSymbol,
            target TypeSymbol,
            invariant bool = false
        ) bool {
            if object.ReferenceEquals(source, target) ||
                source == TypeSymbol.Null ||
                source == TypeSymbol.Never ||
                source == TypeSymbol.Error ||
                target == TypeSymbol.Error {
                return true
            }
            let sourceShape = source.StripToBareShape()
            let targetShape = target.StripToBareShape()
            if sourceShape is ByRefTypeSymbol sourceRef && targetShape is ByRefTypeSymbol targetRef {
                return HaveCompatibleOptionalContracts(sourceRef.PointeeType, targetRef.PointeeType, invariant: true)
            }
            if (sourceShape is FunctionTypeSymbol || targetShape is FunctionTypeSymbol) &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(source, out var sourceSignature) &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target, out var targetSignature) {
                return HaveCompatibleCallableContracts(
                    sourceShape,
                    targetShape,
                    sourceSignature,
                    targetSignature,
                    invariant
                )
            }
            let sourceFunction = sourceShape as FunctionTypeSymbol
            let targetFunction = targetShape as FunctionTypeSymbol
            if targetFunction != nil &&
                !targetFunction.Parameters.IsDefaultOrEmpty &&
                (sourceFunction == nil || !targetFunction.AcceptsOptionalContract(sourceFunction)) {
                return false
            }
            if invariant &&
                sourceFunction != nil &&
                !sourceFunction.Parameters.IsDefaultOrEmpty &&
                (targetFunction == nil || !sourceFunction.AcceptsOptionalContract(targetFunction)) {
                return false
            }
            var targetElements = target.GetElementPositions()
            if targetElements.IsDefaultOrEmpty {
                return !invariant || !FunctionTypeSymbol.ContainsOptionalContract(source)
            }
            var sourceElements = source.GetElementPositions()
            if TryProjectTypeArgumentsToSupertype(
                source,
                target,
                out var projected,
                out var projectedTarget,
                includeCallableContracts: true
            ) {
                sourceElements = projected
                targetElements = projectedTarget
            }
            if sourceElements.Length != targetElements.Length {
                return !FunctionTypeSymbol.ContainsOptionalContract(target) &&
                    (!invariant || !FunctionTypeSymbol.ContainsOptionalContract(source))
            }
            for var i = 0; i < targetElements.Length; i++ {
                let variance = if invariant { TypeParameterVariance.None } else { GetPositionVariance(targetShape, i) }
                let compatible = if variance == TypeParameterVariance.In {
                    HaveCompatibleOptionalContracts(targetElements[i], sourceElements[i])
                } else {
                    HaveCompatibleOptionalContracts(
                        sourceElements[i],
                        targetElements[i],
                        invariant: variance == TypeParameterVariance.None
                    )
                }
                if !compatible {
                    return false
                }
            }
            return true
        }

        private func HaveCompatibleCallableContracts(
            source TypeSymbol,
            target TypeSymbol,
            sourceSignature FunctionTypeSymbol,
            targetSignature FunctionTypeSymbol,
            invariant bool
        ) bool {
            if sourceSignature.Arity != targetSignature.Arity {
                return false
            }
            let sourceParameters = if source is DelegateTypeSymbol sourceDelegate {
                sourceDelegate.Parameters
            } else {
                sourceSignature.Parameters
            }
            let targetParameters = if target is DelegateTypeSymbol targetDelegate {
                targetDelegate.Parameters
            } else {
                targetSignature.Parameters
            }
            let sourceContract = if source is FunctionTypeSymbol {
                sourceSignature
            } else {
                sourceSignature.WithParameters(sourceParameters)
            }
            let targetContract = if target is FunctionTypeSymbol {
                targetSignature
            } else {
                targetSignature.WithParameters(targetParameters)
            }
            if target is FunctionTypeSymbol && !targetSignature.AcceptsOptionalContract(sourceContract) {
                return false
            }
            if invariant && source is FunctionTypeSymbol && !sourceSignature.AcceptsOptionalContract(targetContract) {
                return false
            }
            var sourceReturnRefKind = RefKind.None
            var targetReturnRefKind = RefKind.None
            let sourceRefKinds = if source is FunctionTypeSymbol {
                if sourceParameters.IsDefaultOrEmpty {
                    ImmutableArray[RefKind].Empty
                } else {
                    sourceParameters.Select((p ParameterSymbol) -> p.RefKind).ToImmutableArray()
                }
            } else {
                ConversionClassifier.GetMethodGroupTargetRefKinds(
                    source,
                    sourceSignature.Arity,
                    out sourceReturnRefKind
                )
            }
            let targetRefKinds = if target is FunctionTypeSymbol {
                if targetParameters.IsDefaultOrEmpty {
                    ImmutableArray[RefKind].Empty
                } else {
                    targetParameters.Select((p ParameterSymbol) -> p.RefKind).ToImmutableArray()
                }
            } else {
                ConversionClassifier.GetMethodGroupTargetRefKinds(
                    target,
                    targetSignature.Arity,
                    out targetReturnRefKind
                )
            }
            for var i = 0; i < sourceSignature.Arity; i++ {
                let byRef = (i < sourceRefKinds.Length && sourceRefKinds[i] != RefKind.None) ||
                    (i < targetRefKinds.Length && targetRefKinds[i] != RefKind.None)
                let compatible = if invariant || byRef {
                    HaveCompatibleOptionalContracts(
                        sourceSignature.ParameterTypes[i],
                        targetSignature.ParameterTypes[i],
                        invariant: true
                    )
                } else {
                    HaveCompatibleOptionalContracts(
                        targetSignature.ParameterTypes[i],
                        sourceSignature.ParameterTypes[i]
                    )
                }
                if !compatible {
                    return false
                }
            }
            if !invariant && targetSignature.ReturnType == TypeSymbol.Void {
                return true
            }
            return HaveCompatibleOptionalContracts(
                sourceSignature.ReturnType,
                targetSignature.ReturnType,
                invariant || sourceReturnRefKind != RefKind.None || targetReturnRefKind != RefKind.None
            )
        }

        internal func GetPositionVariance(target TypeSymbol, index int32) TypeParameterVariance {
            let target = UnwrapNullableForVariance(target) ?? target
            if target is FunctionTypeSymbol function {
                if index < function.ParameterTypes.Length &&
                    !function.Parameters.IsDefaultOrEmpty &&
                    function.Parameters[index].RefKind != RefKind.None {
                    return TypeParameterVariance.None
                }
                return if index < function.ParameterTypes.Length {
                    TypeParameterVariance.In
                } else {
                    TypeParameterVariance.Out
                }
            }
            if TupleTypeSymbol.TryGetTupleShape(target, out _) {
                return TypeParameterVariance.Out
            }
            if target is SliceTypeSymbol or
                ArrayTypeSymbol or
                RectangularArrayTypeSymbol or
                MapTypeSymbol ||
                ConversionMetadataHelpers.IsAnyArrayType(target) {
                return TypeParameterVariance.None
            }
            if NativeSliceTypes.TryGetElement(target, out _, out var isReadOnly) {
                return if isReadOnly { TypeParameterVariance.Out } else { TypeParameterVariance.None }
            }
            if target is StructSymbol {
                return TypeParameterVariance.None
            }
            if target is InterfaceSymbol targetInterface {
                let interfaceDefinition = targetInterface.Definition ?? targetInterface
                let ownIndex = index - StructSymbol.CollectEnclosingTypeParameters(interfaceDefinition).Length
                let parameters = interfaceDefinition.DeclaredTypeParameters
                return if ownIndex < 0 || ownIndex >= parameters.Length {
                    TypeParameterVariance.None
                } else {
                    parameters[ownIndex].Variance
                }
            }
            if target is DelegateTypeSymbol targetDelegate {
                let parameters = (targetDelegate.Definition ?? targetDelegate).TypeParameters
                return if index < parameters.Length { parameters[index].Variance } else { TypeParameterVariance.None }
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(target, out var metaDefinition, out _) {
                return ConversionMetadataHelpers.GetMetadataTypeParameterVariance(metaDefinition, index)
            }
            if TryGetConstructedGenericShape(target, out var definition, out _) {
                let parameters = definition.GetGenericArguments()
                if index >= parameters.Length {
                    return TypeParameterVariance.None
                }
                return switch parameters[index].GenericParameterAttributes & GenericParameterAttributes.VarianceMask {
                    case GenericParameterAttributes.Covariant: TypeParameterVariance.Out
                    case GenericParameterAttributes.Contravariant: TypeParameterVariance.In
                    default: TypeParameterVariance.None
                }
            }
            return TypeParameterVariance.Out
        }

        /// Classifies a conversion, optionally including structural projection.
        /// @param from The source type.
        /// @param to The target type.
        /// @param allowStructuralProjection Whether structural projection is eligible.
        /// @param allowExplicitReference Whether checked reference downcasts are eligible.
        /// @param areReferences Whether the caller knows that both are reference types. None is an enum then, and the bases
        /// of a class are not asked for it, because one of them can be in a missing assembly.
        /// @returns The classified conversion.
        internal func ClassifyCore(
            from TypeSymbol?,
            to TypeSymbol?,
            allowStructuralProjection bool,
            allowExplicitReference bool = true,
            areReferences bool = false
        ) Conversion {
            var from = ConversionMetadataHelpers.StripModifiers(from)
            var to = ConversionMetadataHelpers.StripModifiers(to)
            if from != nil && to != nil && MemberLookup.HasExpressionTreeRepresentationMismatch(from, to) {
                return Conversion.None
            }
            if from != nil && to != nil && !HaveCompatibleOptionalContracts(from, to) {
                return Conversion.None
            }
            if to != nil &&
                NativeProtocolMetadata.IsProtocol(to) &&
                from != TypeSymbol.Null &&
                from != TypeSymbol.Error &&
                from != nil &&
                !from.IsStatedNullable &&
                from.ReferenceNullability != ReferenceNullabilityKind.Platform &&
                from is not ByRefTypeSymbol &&
                !TypeSymbol.IsByRefLike(from) {
                return Implicit
            }
            if NativeSliceTypes.HaveIncompatibleElements(from, to) ||
                ManagedReferenceTypes.HaveIncompatibleElements(from!!, to!!) {
                return None
            }
            // ADR-0186 §3 rule 3, the container half: `C[T!]`, `C[T]` and `C[T?]`
            // are three DISTINCT constructed types, and exactly one implicit
            // conversion exists between them — `C[T!] -> C[T?]`, recursively.
            //
            // This runs FIRST, ahead of the annotation strip immediately below,
            // because that strip is exactly what would hide the question: a
            // constructed imported generic carries its per-argument nullability on
            // a `NullabilityAnnotatedTypeSymbol` wrapper, and the strip discards it
            // on the documented ground that "inner generic nullability metadata
            // does not change the outer CLR type's conversion rules." For an inner
            // `T?` that is this compiler's long-standing (and separately
            // questionable — see the note on the helper) choice; for an inner `T!`
            // it is the aliasing unsoundness ADR-0186 §3 is written to reject,
            // because `C[T!] -> C[T]` hands a non-null view of a container that may
            // hold nil to a holder who will read it back with no boundary anywhere.
            // The guard matters. When the OUTER type is itself platform-wrapped —
            // `List[string!]!`, which is what an oblivious method returning
            // `List<string>` produces — this arm would otherwise answer the whole
            // question from the type ARGUMENTS alone and hand back a plain
            // implicit conversion, skipping the top-level platform arm below and
            // with it §4's check. `let xs List[string?] = obliviousList()` would
            // then store a nil into a declared slot with no boundary fired
            // anywhere: HIGH-1's hole, one level up. Deferring to
            // `ClassifyPlatformType` instead is correct AND still applies this
            // rule, because its recursion re-enters `ClassifyCore` with the outer
            // wrapper stripped and reaches this arm then.
            if from?.TryGetPlatformUnderlying(out _) != true &&
                to?.TryGetPlatformUnderlying(out _) != true &&
                TryClassifyPlatformTypeArgumentMismatch(from, to, out var platformArgumentMismatch) {
                if !platformArgumentMismatch.Exists &&
                    allowExplicitReference &&
                    HasCheckedReferenceConversion(from, to) {
                    return Conversion.Explicit
                }
                return platformArgumentMismatch
            }
            if from?.IsStatedNullable != true &&
                from?.TryGetPlatformUnderlying(out _) != true &&
                TryProjectTypeArgumentsToSupertype(from, to, out var projectedArguments, out var targetArguments) &&
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(from, to) &&
                projectedArguments.Length == targetArguments.Length {
                var exactProjection = true
                for var i = 0; i < projectedArguments.Length; i++ {
                    if RelatePlatformArguments(
                        projectedArguments[i],
                        targetArguments[i]
                    ) != PlatformArgumentRelation.Same {
                        exactProjection = false
                        break
                    }
                }
                if exactProjection {
                    return Conversion.Implicit
                }
            }
            if from?.TryGetPlatformUnderlying(out _) == true || to?.TryGetPlatformUnderlying(out _) == true {
                return ClassifyPlatformType(from!!, to!!, allowStructuralProjection, allowExplicitReference)
            }
            // Imported aggregates and explicit constructions must compare decoded arguments before the annotation carrier is removed.
            // Preserve invariant contracts, including nullable positions nested inside an argument.
            let aggregateFrom = UnwrapPlatformAndNullable(from)
            let aggregateTo = UnwrapPlatformAndNullable(to)
            if (
                aggregateFrom?.StripReferenceNullability(deep: false) is StructSymbol ||
                    aggregateTo?.StripReferenceNullability(deep: false) is StructSymbol
            ) &&
                TryGetConstructedGenericShape(
                    aggregateFrom,
                    out var aggregateFromOpen,
                    out var aggregateFromArguments
                ) &&
                TryGetConstructedGenericShape(aggregateTo, out var aggregateToOpen, out var aggregateToArguments) &&
                ClrTypeUtilities.AreSame(aggregateFromOpen, aggregateToOpen) {
                if from?.IsStatedNullable == true && to?.IsStatedNullable != true {
                    return Conversion.None
                }
                if aggregateFromArguments.Length != aggregateToArguments.Length {
                    return Conversion.None
                }
                for var i = 0; i < aggregateFromArguments.Length; i++ {
                    if !HaveIdenticalTypeArgumentContracts(aggregateFromArguments[i], aggregateToArguments[i]) {
                        return InvariantArgumentMismatch
                    }
                }
                return if from?.IsStatedNullable != true && to?.IsStatedNullable == true {
                    Conversion.Implicit
                } else {
                    Conversion.Identity
                }
            }
            let annotatedFrom = from
            let annotatedTo = to
            from = from?.StripNullabilityAnnotation()
            to = to?.StripNullabilityAnnotation()
            from = Invariant.Required(from, "conversion classification always has a source type", expression: "from")
            to = Invariant.Required(to, "conversion classification always has a target type", expression: "to")
            if from == to {
                if (annotatedFrom?.HasNullabilityAnnotation == true || annotatedTo?.HasNullabilityAnnotation == true) &&
                    annotatedFrom != nil &&
                    annotatedTo != nil &&
                    !IsDelegateConformanceBoundary(annotatedFrom) &&
                    !IsDelegateConformanceBoundary(annotatedTo) &&
                    !HaveIdenticalTypeArgumentContracts(annotatedFrom, annotatedTo) {
                    if TupleTypeSymbol.TryGetTupleShape(annotatedFrom, out var sameFromTuple) &&
                        TupleTypeSymbol.TryGetTupleShape(annotatedTo, out var sameToTuple) {
                        return if IsRepresentationPreservingTupleWidening(sameFromTuple, sameToTuple) {
                            Conversion.Implicit
                        } else {
                            Conversion.None
                        }
                    }
                    return InvariantArgumentMismatch
                }
                return Conversion.Identity
            }
            if SequenceTypeSymbol.TryGetEnumerableInterfaceShape(from, out var fromSeqDef, out var fromSeqElem) &&
                SequenceTypeSymbol.TryGetEnumerableInterfaceShape(to, out var toSeqDef, out var toSeqElem) &&
                !(from.IsStatedNullable && !to.IsStatedNullable) &&
                (
                    if TypeSymbol.ContainsFunctionPointer(from) || TypeSymbol.ContainsFunctionPointer(to) {
                        ClrTypeUtilities.AreSame(fromSeqDef, toSeqDef) &&
                            HaveIdenticalTypeArgumentContracts(fromSeqElem, toSeqElem)
                    } else {
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(from, to)
                    }
                ) {
                return Conversion.Identity
            }
            // Issue #3566: IEnumerable<T> (and its sequence[T] alias) implements
            // the non-generic System.Collections.IEnumerable BY DEFINITION, but
            // the reflection walk cannot prove it when the element type is a
            // MetadataLoadContext type constructed onto the runtime
            // IEnumerable<> definition (a hybrid constructed type whose
            // interface set is unreadable). Answer semantically so the
            // non-generic self-parameter of OfType/Cast binds. IAsyncEnumerable
            // shapes are excluded — they do not implement IEnumerable.
            if (
                (
                    SequenceTypeSymbol.TryGetEnumerableInterfaceShape(from, out var fromEnumerableDefinition, out _) &&
                        fromEnumerableDefinition?.FullName == "System.Collections.Generic.IEnumerable`1"
                ) ||
                    (
                        ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                            from,
                            out var fromMetaEnumDef,
                            out _
                        ) &&
                            ConversionMetadataHelpers.IsCoreLibrarySymbol(fromMetaEnumDef) &&
                            fromMetaEnumDef.FullName == "System.Collections.Generic.IEnumerable`1"
                    )
            ) &&
                ConversionMetadataHelpers.IsNonGenericIEnumerable(to) &&
                (
                    from.ReferenceNullability != ReferenceNullabilityKind.Nullable ||
                        to.ReferenceNullability != ReferenceNullabilityKind.NotNull
                ) {
                return Conversion.Implicit
            }
            if IsImportedTypeIdentity(from) &&
                IsImportedTypeIdentity(to) &&
                ConversionMetadataHelpers.AreSameTypeIdentity(from, to) {
                if ConversionMetadataHelpers.IsHandleBackedType(from) ||
                    ConversionMetadataHelpers.IsHandleBackedType(to) {
                    if annotatedFrom != nil &&
                        annotatedTo != nil &&
                        !IsDelegateConformanceBoundary(annotatedFrom) &&
                        !IsDelegateConformanceBoundary(annotatedTo) &&
                        !HaveIdenticalTypeArgumentContracts(annotatedFrom, annotatedTo) {
                        if TryClassifyConstructedImportedReferenceConversion(annotatedFrom, annotatedTo) {
                            return Conversion.Implicit
                        }
                        return InvariantArgumentMismatch
                    }
                    return Conversion.Identity
                }
                if !(
                    RequiresSymbolicTypeArgumentIdentity(from) ||
                        RequiresSymbolicTypeArgumentIdentity(to) ||
                        NeedsSymbolicNominalProof(from) ||
                        NeedsSymbolicNominalProof(to)
                ) ||
                    (
                        if TypeSymbol.ContainsFunctionPointer(from) || TypeSymbol.ContainsFunctionPointer(to) {
                            HaveIdenticalTypeArgumentContracts(from, to)
                        } else {
                            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(from, to)
                        }
                    ) {
                    return Conversion.Identity
                }
            }
            // Handle-backed primitive/well-known type vs built-in TypeSymbol singleton (e.g. MetadataTypeSymbol(System.Int32) vs int32).
            // Direct function pointers flow through the dedicated function-pointer rules below so signature/nullability
            // mismatches classify as explicit reinterpretations rather than identity or invariant-argument errors.
            if (
                ConversionMetadataHelpers.IsHandleBackedType(from) || ConversionMetadataHelpers.IsHandleBackedType(to)
            ) &&
                from is not MetadataFunctionPointerTypeSymbol &&
                to is not MetadataFunctionPointerTypeSymbol &&
                from is not FunctionPointerTypeSymbol &&
                to is not FunctionPointerTypeSymbol &&
                !from.IsStatedNullable &&
                !to.IsStatedNullable &&
                !ConversionMetadataHelpers.IsValueTypeNullable(from) &&
                !ConversionMetadataHelpers.IsValueTypeNullable(to) &&
                ConversionMetadataHelpers.AreSameTypeIdentity(from, to) {
                if annotatedFrom != nil &&
                    annotatedTo != nil &&
                    !IsDelegateConformanceBoundary(annotatedFrom) &&
                    !IsDelegateConformanceBoundary(annotatedTo) &&
                    !HaveIdenticalTypeArgumentContracts(annotatedFrom, annotatedTo) {
                    if TryClassifyConstructedImportedReferenceConversion(annotatedFrom, annotatedTo) {
                        return Conversion.Implicit
                    }
                    return InvariantArgumentMismatch
                }
                return Conversion.Identity
            }
            // Issue #2299: the #2290 check above only handles a DIRECT
            // ImportedTypeSymbol/StructSymbol-aggregate pair. The identical
            // cross-context split just as easily reaches one level down, through
            // a structural wrapper symbol that itself is deliberately excluded
            // from the direct check above (its `ClrType` is merely borrowed from
            // its element, so comparing the WRAPPER's `ClrType` would be wrong —
            // e.g. two `[]Series` wrappers whose CLR array types are already
            // reference-distinct even for the SAME element). Whenever both sides
            // are the SAME wrapper kind (`[]T` slice, `T?` nullable, `T&`/`T*`
            // byref/pointer, `seq[T]`, `chan[T]`, an async sequence, a
            // fixed-length array of matching length, or a `map[K]V`), recurse
            // into the wrapped element type(s) via `Classify` itself — reusing
            // the direct check (and this same recursive step, so nested wrappers
            // like `[]?Series` or `[][]Series` unwind depth-first) rather than
            // duplicating the cross-context comparison logic per wrapper kind.
            if from != nil &&
                to != nil &&
                from.GetType() == to.GetType() &&
                TryClassifyWrappedElementIdentity(from, to) {
                return Conversion.Identity
            }
            // Issue #3987: the arm above is guarded by `from.GetType() ==
            // to.GetType()` — the SAME wrapper kind on both sides. A `map[K, V]`
            // IS a `Dictionary<K, V>` and a G# tuple IS a `System.ValueTuple<…>`
            // (ADR-0104 / ADR-0158 identity), so the two spellings of one type are
            // routinely a `MapTypeSymbol`/`ImportedTypeSymbol` (or
            // `TupleTypeSymbol`/`ImportedTypeSymbol`) pair, which that guard
            // rejects. With CLOSED elements nothing noticed, because the
            // `ClrType` comparison at the top of this method answered first; once
            // an element is open those `ClrType`s stop identifying the types — the
            // structural side's is null (`MapTypeSymbol.MakeClrType` gives up the
            // moment a key or value has no CLR backing) and the imported side's is
            // the ADR-0004 type-ERASED `Dictionary<object, object>` — so there was
            // no rule left, and `makeMap[K, V](entries map[K, V])` could not pass
            // `entries` to a `Dictionary[K, V]` parameter that is the very same
            // type. This is
            // the same move #3976 made for channels — the lattice reads the types,
            // not the spelling.
            //
            // Like the channel lattice, this OWNS the pair it recognises when one
            // side's element is open: `Dictionary<K, V>` and `ValueTuple<…>` are
            // invariant, so over an open element the ONLY relation that exists is
            // element-wise identity, and anything else has no runtime conversion to
            // emit. Saying so here is what lets #3984's local canonicalization go:
            // that rewrite was rejecting `(int32, object)` at a `ValueTuple[int32,
            // T]` slot by restating it as a `TupleTypeSymbol` pair, and without a
            // rule of its own the general imported machinery quietly accepted the
            // pair and left ILVerify's StackUnexpected in the emitted constructor.
            if annotatedFrom != nil &&
                annotatedTo != nil &&
                TryClassifyStructuralSpellingConversion(annotatedFrom, annotatedTo, out var structuralSpelling) {
                return structuralSpelling
            }
            // Issue #4011: the arm above taught the lattice that `map[K, V]` IS
            // `Dictionary<K, V>` by SHAPE once an element is open. It stopped at
            // the concrete CLASS, so the INTERFACES that class implements —
            // `IDictionary[K, V]`, `IReadOnlyDictionary[K, V]`,
            // `ICollection`/`IReadOnlyCollection`/`IEnumerable` of
            // `KeyValuePair[K, V]` — kept reporting `GS0155` while the CLOSED
            // spelling of the very same conversion (`map[string, int32]` at an
            // `IDictionary[string, int32]`) was accepted. The closed one is
            // accepted because the map has a real `Dictionary<string, Int32>`
            // `ClrType` for the reflective assignability check to read;
            // `MapTypeSymbol.MakeClrType` gives up the moment a key or value has
            // no CLR backing, so the open one had nothing left to read and no rule
            // of its own. Same family as #3982 (a channel at an open imported
            // parameter) and #3877 (extension lookup through the same erasure):
            // the symbolic answer was simply never consulted.
            //
            // The conversion is IMPLICIT and one-way. A `map[K, V]` really is a
            // `Dictionary<K, V>` at run time and a `Dictionary<K, V>` really does
            // implement all five, so this is a plain reference upcast that emits
            // nothing — exactly what the closed spelling already does. The reverse
            // direction is deliberately absent: an `IDictionary[K, V]` is not
            // necessarily a `Dictionary[K, V]`, and this arm must not become the
            // identity rule that `MapTypeSymbol.TryGetMapShape` would have made it
            // had the interfaces been folded into the SHAPE probe instead.
            if from != nil && to != nil && TryClassifyMapInterfaceConversion(from, to, out var mapInterface) {
                return mapInterface
            }
            // ADR-0174 D1/D2: the channel lattice. `chan[T]` IS `Channel<T>` (and
            // the runtime's constructed `Chan<T>` is one too), so a same-direction
            // pair over an identical element is identity in either direction
            // (inbound: a foreign `Channel<T>`/`ChannelReader<T>` flows into
            // `chan[T]`/`in chan[T]` with no adapter; outbound: a `chan[T]` is
            // passed to a C# `Channel<T>` parameter). Narrowing a bidirectional
            // handle to `in`/`out` is implicit (emitted as `get_Reader`/`get_Writer`);
            // the reverse, and `in` <-> `out`, do not exist — this is what makes
            // channel ownership checkable (pattern 9).
            if TryClassifyChannelConversion(from, to, out var channelConversion) {
                return channelConversion
            }
            // Issue #2354 follow-up: a generic G# class's own `this` parameter is
            // bound with the OPEN generic definition as its type (`TypeArguments`
            // empty, `IsGenericDefinition == true` — see FunctionSymbol.ThisParameter
            // / DeclarationBinder's `receiverType: structSymbol`), while a
            // self-referential member-signature type written explicitly in source
            // (e.g. a method declared `func Self() Box[T]` inside `class Box[T]`)
            // is bound through the ordinary type-clause binder, which calls
            // `StructSymbol.Construct(definition, [T])` — a DIFFERENT StructSymbol
            // instance whose `TypeArguments` is the class's own type parameter list
            // spelled out explicitly. Both denote the exact same type (an open
            // self-instantiation), but `StructSymbol` has no structural
            // Equals/== override (reference identity only), so `return this` inside
            // such a method previously failed with a confusing self-referential
            // `GS0155 "Cannot convert type 'Box' to 'Box'"`. Recognize the two
            // shapes as identical here: same `Definition`, and each side's
            // "effective" type-argument list — defaulting an open definition's
            // (empty) `TypeArguments` to its own `TypeParameters` — pairwise
            // convert as identity (recursing through `Classify` itself so a nested
            // self-reference, e.g. `Wrapper[Box[T]]`, also unwinds correctly).
            if from is StructSymbol fromSelfStruct &&
                to is StructSymbol toSelfStruct &&
                AreSameConstructedStructIdentity(fromSelfStruct, toSelfStruct) {
                return Conversion.Identity
            }
            if from is DelegateTypeSymbol fromDelegate &&
                to is DelegateTypeSymbol toDelegate &&
                AreSameConstructedDelegateIdentity(fromDelegate, toDelegate) {
                return Conversion.Identity
            }
            // Issue #1018: the bottom (`never`) type of a throw-expression is
            // implicitly convertible to ANY target type — a throw never yields a
            // value, so it satisfies any target without a runtime conversion.
            if from == TypeSymbol.Never {
                return Conversion.Implicit
            }
            if from is TypeParameterSymbol sourceParameter &&
                to is TypeParameterSymbol targetParameter &&
                TypeParameterCanForwardTo(sourceParameter, targetParameter) {
                return Conversion.Implicit
            }
            // Issue #1196: a generic type parameter `T` is implicitly convertible
            // to any interface (or base class) in its (transitive) constraint set.
            // Mirrors C# §10.2.12 (implicit reference conversions involving type
            // parameters): an identity / implicit reference conversion exists from
            // `T` to its effective interface set and to any base-class constraint.
            // The interface/base-class rule above is materialised by the emitter
            // with `box T` (a no-op for reference `T`), so a value-type or
            // reference-type argument both satisfy the interface-typed slot.
            //
            // NOTE: the interface/base rule above deliberately does NOT cover
            // `T -> object`; that genuine-object case is handled by the dedicated
            // #1540 rule below, which is safe because erased `!0` slots are
            // substituted back to their real `T` before this classifier runs (see
            // the extended comment on that rule).
            if from is TypeParameterSymbol fromTypeParam &&
                to != nil &&
                !(to is TypeParameterSymbol) &&
                TypeParameterConvertsTo(fromTypeParam, to) {
                return Conversion.Implicit
            }
            // Issue #3421 review follow-up: C# permits an explicit conversion from
            // any type parameter to any interface. The runtime boxes the generic
            // value, then checks the boxed reference against the interface. The
            // constraint-proven implicit case returned above; this arm covers the
            // otherwise-unconstrained checked cast.
            if from is TypeParameterSymbol fromTpForInterface &&
                IsInterfaceLikeType(to) &&
                (
                    to.IsStatedNullable ||
                        Binder.SatisfiesNotNullConstraint(fromTpForInterface) ||
                        !TypeParameterConvertsTo(fromTpForInterface, NullableTypeSymbol.Get(to))
                ) {
                return Conversion.Explicit
            }
            // Issue #1540: a generic type parameter `T` is ALWAYS implicitly
            // convertible to a GENUINE `object` slot — a boxing conversion for a
            // value `T`, a reference conversion for a reference `T`, and `box !!T`
            // (valid for both) for an unconstrained `T`. Mirrors C# §10.2.12: an
            // implicit reference/boxing conversion exists from any `T` to `object`.
            // This covers the implicit forms (`return val` with an `object` return
            // type, `let o object = val`, passing `T` to an `object` parameter) and,
            // since the conversion `Exists`, the explicit form `object(val)` too.
            //
            // Why this does NOT re-break #1196 (the erased-slot spurious box):
            // an ERASED open generic parameter slot (e.g. the `!0` element type of
            // `List[T].Add(!0)`) is presented as `object` ONLY at the raw CLR
            // signature level. Before this classifier is consulted for such a call,
            // `ConversionClassifier.BindClrParameterConversions` substitutes the
            // receiver's type arguments back into the open `!0` slot, so the target
            // type is the REAL type parameter `T` (not `object`) and the argument is
            // classified as `T -> T` identity with NO conversion node and NO box.
            // A `T -> object` conversion node is therefore only ever created for a
            // GENUINE `System.Object` destination, where boxing is correct. The
            // emitter materialises it with `box !!T` (see MethodBodyEmitter.
            // Conversions.cs), verifier-correct for value, reference and
            // unconstrained `T` alike.
            if from is TypeParameterSymbol fromTpForObject &&
                !(to is TypeParameterSymbol) &&
                ConversionMetadataHelpers.IsObjectType(to) {
                return if to.IsStatedNullable || !Binder.HasNullableConstraintWithoutNotNull(fromTpForObject) {
                    Conversion.Implicit
                } else {
                    Conversion.None
                }
            }
            if from is ByRefTypeSymbol || to is ByRefTypeSymbol {
                return Conversion.None
            }
            // ADR-0122 / issue #1014: unmanaged pointer conversions.
            // * pointer -> pointer: explicit reinterpret (e.g. `(byte*)p`).
            // * pointer <-> nint/nuint: explicit round-trip (IntPtr.ToPointer()).
            // * nil -> pointer: implicit null pointer.
            // These share the native-int CLR representation, so emit is a no-op
            // (or `conv.i` for narrower integer sources).
            if from is PointerTypeSymbol || to is PointerTypeSymbol {
                if from == TypeSymbol.Null && to is PointerTypeSymbol {
                    return Conversion.Implicit
                }
                if from is PointerTypeSymbol && to is PointerTypeSymbol {
                    return Conversion.Explicit
                }
                let nativeIntPartner TypeSymbol? = if to is PointerTypeSymbol { from } else { to }
                if nativeIntPartner != nil &&
                    (
                        nativeIntPartner == TypeSymbol.NInt ||
                            nativeIntPartner == TypeSymbol.NUInt ||
                            nativeIntPartner == TypeSymbol.Int32 ||
                            nativeIntPartner == TypeSymbol.UInt32 ||
                            nativeIntPartner == TypeSymbol.Int64 ||
                            nativeIntPartner == TypeSymbol.UInt64 ||
                            TypeSymbol.IsLegalPointeeType(nativeIntPartner)
                    ) {
                    return Conversion.Explicit
                }
                return Conversion.None
            }
            // ADR-0122 §9 / issue #1035: function-pointer conversions.
            // * fnptr -> fnptr: explicit reinterpret.
            // * fnptr <-> nint/nuint/IntPtr/integer: explicit round-trip (an
            //   unmanaged function pointer is just an address-sized integer).
            // * nil -> fnptr: implicit null pointer.
            if from is FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol ||
                to is FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol {
                if from == TypeSymbol.Null && to is FunctionPointerTypeSymbol or MetadataFunctionPointerTypeSymbol {
                    return Conversion.Implicit
                }
                if from is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    to.TryGetStatedNullableUnderlying(out var toFpUnderlying) &&
                    toFpUnderlying is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    ConversionMetadataHelpers.AreFunctionPointerContractsCompatible(
                        from,
                        toFpUnderlying,
                        HaveIdenticalTypeArgumentContracts
                    ) {
                    return Conversion.Implicit
                }
                if from is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    to is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    ConversionMetadataHelpers.AreFunctionPointerContractsIdentical(
                        from,
                        to,
                        HaveIdenticalTypeArgumentContracts
                    ) {
                    return Conversion.Identity
                }
                if from is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    to is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    ConversionMetadataHelpers.AreFunctionPointerContractsCompatible(
                        from,
                        to,
                        HaveIdenticalTypeArgumentContracts
                    ) {
                    return Conversion.Implicit
                }
                if from is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    to is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol {
                    return Conversion.Explicit
                }
                let fpPartner = if to is FunctionPointerTypeSymbol or MetadataFunctionPointerTypeSymbol {
                    from
                } else {
                    to
                }
                if fpPartner == TypeSymbol.NInt ||
                    fpPartner == TypeSymbol.NUInt ||
                    fpPartner == TypeSymbol.Int32 ||
                    fpPartner == TypeSymbol.UInt32 ||
                    fpPartner == TypeSymbol.Int64 ||
                    fpPartner == TypeSymbol.UInt64 ||
                    fpPartner is PointerTypeSymbol ||
                    ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(fpPartner, out var fpPartnerNum) &&
                    (
                        fpPartnerNum == "System.IntPtr" ||
                            fpPartnerNum == "System.UIntPtr" ||
                            fpPartnerNum == "System.Int32" ||
                            fpPartnerNum == "System.UInt32" ||
                            fpPartnerNum == "System.Int64" ||
                            fpPartnerNum == "System.UInt64"
                    ) {
                    return Conversion.Explicit
                }
                return Conversion.None
            }
            // Issue #813: a G# `TupleTypeSymbol` and an imported CLR
            // `System.ValueTuple<…>` instantiation denote the same type when
            // their closed CLR backings agree. The former is produced by tuple
            // literals (`yield (idx, v)`) and tuple type syntax; the latter
            // appears when a fully-closed tuple element is recovered from a
            // generic signature like `IEnumerable[(int32, string)]` whose
            // element type round-trips through `TypeSymbol.FromClrType`. Treat
            // them as identity so iterators returning tuple element types
            // accept tuple literals.
            if IsTupleClrEquivalent(annotatedFrom, annotatedTo) {
                return Conversion.Identity
            }
            if !from.IsStatedNullable &&
                !to.IsStatedNullable &&
                annotatedFrom != nil &&
                annotatedTo != nil &&
                (from is TupleTypeSymbol || to is TupleTypeSymbol) &&
                !(from is TupleTypeSymbol && to is TupleTypeSymbol) &&
                TupleTypeSymbol.TryGetTupleShape(annotatedFrom, out var fromTupleElements) &&
                TupleTypeSymbol.TryGetTupleShape(annotatedTo, out var toTupleElements) {
                return if IsRepresentationPreservingTupleWidening(fromTupleElements, toTupleElements) {
                    Conversion.Implicit
                } else {
                    Conversion.None
                }
            }
            // ADR-0172: element names are metadata over the positional shape —
            // two tuples whose shapes agree (recursively ignoring names) denote
            // the SAME type, related by an identity conversion, exactly like C#.
            // `WithoutNames()` returns the canonical unnamed interned symbol, so
            // reference equality decides shape identity. The name-mismatch
            // warning (GS0541) is reported at conversion-binding time, not here —
            // classification is pure.
            if from is TupleTypeSymbol fromTuple && to is TupleTypeSymbol toTuple {
                if !object.ReferenceEquals(fromTuple, toTuple) &&
                    object.ReferenceEquals(fromTuple.WithoutNames(), toTuple.WithoutNames()) {
                    return Conversion.Identity
                }
                if fromTuple.Arity != toTuple.Arity || !ProvesSymbolicTupleElementConversions(fromTuple, toTuple) {
                    return Conversion.None
                }
                var allCrossContextIdentical = true
                var allElementsImplicit = true
                for var i = 0; i < fromTuple.Arity; i++ {
                    let fromElement = fromTuple.ElementTypes[i]
                    let toElement = toTuple.ElementTypes[i]
                    if fromElement == toElement {
                        continue
                    }
                    let hasFunctionPointer = TypeSymbol.ContainsFunctionPointer(fromElement) ||
                        TypeSymbol.ContainsFunctionPointer(toElement)
                    if !(fromElement is TupleTypeSymbol && toElement is TupleTypeSymbol) &&
                        hasFunctionPointer &&
                        HaveIdenticalTypeArgumentContracts(fromElement, toElement) {
                        continue
                    }
                    let elementConversion = Classify(fromElement, toElement)
                    let isElementImplicit = elementConversion.Exists && elementConversion.IsImplicit
                    let isElementCrossContextIdentical = elementConversion.IsIdentity ||
                        (
                            !hasFunctionPointer &&
                                !(
                                    TupleTypeSymbol.TryGetTupleShape(fromElement, out _) &&
                                        TupleTypeSymbol.TryGetTupleShape(toElement, out _)
                                ) &&
                                HaveIdenticalTypeArgumentContracts(fromElement, toElement)
                        )
                    if !isElementImplicit {
                        allElementsImplicit = false
                    }
                    if !isElementCrossContextIdentical {
                        allCrossContextIdentical = false
                    }
                    if !allElementsImplicit && !allCrossContextIdentical {
                        return Conversion.None
                    }
                }
                return if allCrossContextIdentical {
                    Conversion.Identity
                } else if allElementsImplicit {
                    Conversion.Implicit
                } else {
                    Conversion.None
                }
            }
            // #313: two erased generics constructed over the same open definition
            // with structurally-equivalent symbolic arguments (e.g. the `List[T]`
            // parameter type and the `List[T]` declared return type) are distinct
            // symbol instances but denote the same type. Treat them as identity so
            // `return items` inside a generic function binds.
            // Issue #1088 extends this to the same-compilation user-type-argument
            // case (e.g. `Channel[BufferEntry]`), where one side's `ClrType` erases
            // to `Channel`1[object]` (or is null entirely) while both carry the
            // same symbolic argument. Comparing the SYMBOLIC type arguments — rather
            // than the erased `ClrType` — lets `let ch Channel[BufferEntry] = ...`
            // bind even though `BufferEntry` has a null `ClrType` during binding.
            // Read arguments from the annotated types; the peeled bases erase imported tuple leaf contracts (#5956).
            if from is ImportedTypeSymbol fromGeneric &&
                to is ImportedTypeSymbol toGeneric &&
                fromGeneric.OpenDefinition != nil &&
                toGeneric.OpenDefinition != nil &&
                (fromGeneric.HasSubstitutableTypeArgument || toGeneric.HasSubstitutableTypeArgument) &&
                AreConstructedGenericsIdentical(annotatedFrom!!, annotatedTo!!) {
                return Conversion.Identity
            }
            // Issue #1420: identity between a CLR-backed closed constructed generic
            // (e.g. `Span<System.Int32>` recovered from a BCL signature such as
            // `CollectionsMarshal.AsSpan`, whose symbolic `TypeArguments` are empty
            // because the closed shape is fully described by its `ClrType`) and a
            // SYMBOLICALLY constructed generic produced by substituting an
            // extension's open receiver (e.g. `Span[T]` with `{T: int32}` →
            // `Span[int32]`). Substitution cannot rebuild the real closed CLR type
            // via `MakeGenericType` because the primitive alias `int32` carries the
            // RUNTIME `System.Int32` while the open `Span<>` came from a
            // MetadataLoadContext (mixing the two throws), so the substituted form
            // stays symbolic with an erased `ClrType`. Comparing the two structurally
            // — normalizing the CLR-backed side's generic arguments through
            // `TypeSymbol.FromClrType` so a BCL `System.Int32` and the alias `int32`
            // collapse to the SAME `TypeSymbol` — lets the generic-extension receiver
            // bind instead of failing GS0155.
            if from is ImportedTypeSymbol fromImported &&
                to is ImportedTypeSymbol toImported &&
                AreConstructedGenericShapesIdentical(annotatedFrom!!, annotatedTo!!, fromImported, toImported) {
                return Conversion.Identity
            }
            // Issue #2523: a constructed imported reference type may carry
            // symbolic arguments that its erased CLR shape cannot represent. For
            // example, imported generic inference can surface
            // IIncludableQueryable<TEntity, TProperty?> symbolically while its
            // reflection probe shape is IIncludableQueryable<object, object>.
            // Testing that erased shape against IQueryable<TEntity> loses the
            // declared base-interface substitution and rejects a valid upcast.
            //
            // Project the source's open interface/base hierarchy through its
            // symbolic arguments, then classify the resulting constructed target
            // with ordinary CLR variance rules. This is framework-independent and
            // applies equally to imported interfaces/classes, inferred or explicit
            // method arguments, nested generic arguments, and cross-context CLR
            // identities.
            if (
                from is ImportedTypeSymbol ||
                    from is SequenceTypeSymbol ||
                    from is AsyncSequenceTypeSymbol ||
                    ConversionMetadataHelpers.IsHandleBackedType(from) ||
                    ConversionMetadataHelpers.IsHandleBackedType(to)
            ) &&
                TryClassifyConstructedImportedReferenceConversion(annotatedFrom, annotatedTo) {
                return Conversion.Implicit
            }
            // Phase 3.C.1 / ADR-0001: T → T? is an implicit widening; T? → T?
            // when underlyings match is identity. T? → T requires the bang
            // operator (Phase 3.C.3) and is not implicit here.
            if to.TryGetStatedNullableUnderlying(out var toNullableUnderlying) ||
                ConversionMetadataHelpers.TryGetValueNullableUnderlying(to, out toNullableUnderlying) {
                let toIsMetaValueNullable = !to.IsStatedNullable
                if from == TypeSymbol.Null {
                    return Conversion.Implicit
                }
                if from.TryGetStatedNullableUnderlying(out var fromNullableUnderlying) ||
                    ConversionMetadataHelpers.TryGetValueNullableUnderlying(from, out fromNullableUnderlying) {
                    if fromNullableUnderlying == toNullableUnderlying ||
                        (
                            (
                                ConversionMetadataHelpers.IsHandleBackedType(from) ||
                                    ConversionMetadataHelpers.IsHandleBackedType(to)
                            ) &&
                                ConversionMetadataHelpers.AreSameTypeIdentity(
                                    fromNullableUnderlying,
                                    toNullableUnderlying
                                ) &&
                                HaveIdenticalTypeArgumentContracts(fromNullableUnderlying, toNullableUnderlying)
                        ) {
                        return Conversion.Identity
                    }
                    if ConversionMetadataHelpers.IsValueType(fromNullableUnderlying) &&
                        ConversionMetadataHelpers.IsValueType(toNullableUnderlying) &&
                        ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(fromNullableUnderlying, out _) &&
                        ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(toNullableUnderlying, out _) {
                        let liftedUnderlying = Classify(fromNullableUnderlying, toNullableUnderlying)
                        if liftedUnderlying.Exists && !liftedUnderlying.IsIdentity {
                            return if liftedUnderlying.IsImplicit { Conversion.Implicit } else { Conversion.Explicit }
                        }
                    }
                    if toIsMetaValueNullable &&
                        ConversionMetadataHelpers.IsValueType(fromNullableUnderlying) &&
                        ConversionMetadataHelpers.IsValueType(toNullableUnderlying) {
                        let liftedValueConv = ClassifyCore(
                            fromNullableUnderlying,
                            toNullableUnderlying,
                            allowStructuralProjection: false,
                            allowExplicitReference
                        )
                        if liftedValueConv.Exists && !liftedValueConv.IsIdentity {
                            return if liftedValueConv.IsImplicit { Conversion.Implicit } else { Conversion.Explicit }
                        }
                    }
                    let fromUnderlying = fromNullableUnderlying
                    let toUnderlying = toNullableUnderlying
                    if IsReferenceLikeTarget(fromUnderlying) && IsReferenceLikeTarget(toUnderlying) {
                        let underlyingConversion = ClassifyCore(
                            fromUnderlying,
                            toUnderlying,
                            allowStructuralProjection: false,
                            allowExplicitReference
                        )
                        if underlyingConversion.Exists && underlyingConversion.IsImplicit {
                            return Conversion.Implicit
                        }
                        if allowExplicitReference && HasCheckedReferenceConversion(fromUnderlying, toUnderlying) {
                            return Conversion.Explicit
                        }
                    }
                    if fromUnderlying is TupleTypeSymbol &&
                        toUnderlying is TupleTypeSymbol &&
                        (
                            TypeSymbol.ContainsNeverType(fromUnderlying) ||
                                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                                    fromUnderlying,
                                    toUnderlying
                                )
                        ) {
                        let underlyingTupleConversion = ClassifyCore(
                            fromUnderlying,
                            toUnderlying,
                            allowStructuralProjection: false,
                            allowExplicitReference
                        )
                        if underlyingTupleConversion.Exists && underlyingTupleConversion.IsImplicit {
                            return Conversion.Implicit
                        }
                    }
                    if ConversionMetadataHelpers.IsValueTypeNullable(from) && IsReferenceLikeTarget(toUnderlying) {
                        let boxedConversion = ClassifyNonStructural(fromUnderlying, toUnderlying)
                        if boxedConversion.Exists && boxedConversion.IsImplicit {
                            return Conversion.Implicit
                        }
                    }
                    if HasExplicitUnboxingConversion(fromUnderlying, to) {
                        return Conversion.Explicit
                    }
                    return Conversion.None
                }
                // Compare the nested contracts before adding the outer nullable wrapper.
                let referenceTarget = IsReferenceLikeTarget(toNullableUnderlying)
                let liftingSource = annotatedFrom ?? from
                if ClassifyNonStructural(liftingSource, toNullableUnderlying).IsIdentity {
                    return Conversion.Implicit
                }
                // Preserve legacy value lifts only where a nested contract is oblivious.
                if !referenceTarget &&
                    (ContainsPlatformType(liftingSource) || ContainsPlatformType(toNullableUnderlying)) &&
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(liftingSource, toNullableUnderlying) &&
                    RelatePlatformArguments(liftingSource, toNullableUnderlying) is
                PlatformArgumentRelation.Same or
                    PlatformArgumentRelation.Widening or
                    PlatformArgumentRelation.IllegalFromPlatform or
                    PlatformArgumentRelation.IllegalToPlatform {
                    return Conversion.Implicit
                }
                if from is TupleTypeSymbol fromTupleToNullable &&
                    IsTupleTypeArgumentPair(fromTupleToNullable, toNullableUnderlying) &&
                    (
                        fromTupleToNullable.HasNilElement ||
                            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                                fromTupleToNullable,
                                toNullableUnderlying
                            )
                    ) &&
                    ClassifyNonStructural(fromTupleToNullable, toNullableUnderlying).IsImplicit {
                    return Conversion.Implicit
                }
                if referenceTarget {
                    let underlyingConversion = ClassifyCore(
                        liftingSource,
                        toNullableUnderlying,
                        allowStructuralProjection,
                        allowExplicitReference
                    )
                    if underlyingConversion.Exists && underlyingConversion.IsImplicit {
                        return if underlyingConversion.IsStructuralProjection {
                            Conversion.StructuralProjection
                        } else {
                            Conversion.Implicit
                        }
                    }
                    if allowExplicitReference && HasCheckedReferenceConversion(annotatedFrom, annotatedTo) {
                        return Conversion.Explicit
                    }
                }
            }
            // Issue #1455 / #1701: a nullable wrapper over an open type parameter
            // (`T?`) boxes implicitly to `object` (and reference-upcasts to any
            // interface in `T`'s effective constraint set) for EVERY constraint
            // shape EXCEPT the ones where `T` is PROVABLY a reference type: bare
            // `class` (`HasReferenceTypeConstraint`, e.g. `[T class]`) and
            // class-base constraints (`ClassConstraint`, e.g. `[T Box]` where
            // `Box` is a reference type). Both shapes are genuine nullable
            // REFERENCES per the Kotlin-model null-safety invariant, so implicit
            // boxing would erase a possibly-null `T?` into a non-nullable
            // `object`/interface target — the residual crack tracked by #1701.
            // Those cases must fall through to `Conversion.None` here so the
            // caller is forced to target `object?` (or any nullable interface
            // target, handled by the nullable-target arms above) or use `!!`.
            //
            // Every other shape — value-type-constrained (`[T struct]`, `T?`
            // erases to genuine `Nullable<T>`), interface-only-constrained, and
            // unconstrained — boxes via the CLR's ordinary generic `box !!T`
            // rule: a `null` value boxes to an actual null reference (for
            // reference instantiations) or to a boxed `Nullable<T>` (for value
            // instantiations), so no non-null value is ever fabricated. Blocking
            // those shapes regresses #1455.
            //
            // Unlike the bare `T -> object` case — deliberately excluded above
            // because an erased `!0` parameter slot is indistinguishable from a
            // genuine `object` and would inject a spurious box (#1196 regression)
            // — a `T?` argument is NEVER identity with an erased `!0`/`T` slot, so
            // the boxing here is always genuine and unambiguous. This wraps the
            // implicit-boxing argument/return/delegate-covariance positions (where
            // no explicit cast is written) in a BoundConversionExpression so emit
            // materialises the appropriate `box` instruction. Scoped to `object`
            // and constraint-satisfying interface targets so no narrowing or
            // otherwise-invalid conversion is admitted.
            if from.TryGetStatedNullableUnderlying(out var fromNullableTpUnderlying) &&
                !to.IsStatedNullable &&
                !ConversionMetadataHelpers.IsValueTypeNullable(to) {
                let nullableUnderlyingTypeParam TypeParameterSymbol? = fromNullableTpUnderlying as TypeParameterSymbol
                if nullableUnderlyingTypeParam != nil &&
                    !nullableUnderlyingTypeParam.HasReferenceTypeConstraint &&
                    nullableUnderlyingTypeParam.ClassConstraint == nil {
                    if ConversionMetadataHelpers.IsObjectType(to) {
                        return Conversion.Implicit
                    }
                    if IsInterfaceLikeType(to) &&
                        TypeParameterConvertsTo(
                            nullableUnderlyingTypeParam,
                            Invariant.Required(to, "a conversion target is present", expression: "to")
                        ) {
                        return Conversion.Implicit
                    }
                }
            }
            if from == TypeSymbol.Null && !to.IsStatedNullable && !ConversionMetadataHelpers.IsValueTypeNullable(to) {
                return Conversion.None
            }
            // ADR-0102 follow-up / issue #818: two anonymous function types that
            // share parameter types and return type but differ only in the
            // per-parameter variadic flag tuple convert implicitly. The variadic
            // flag is a call-site directive (pack / pass-through) — it does not
            // change the parameter storage shape or the underlying CLR delegate
            // erasure, so a `(int32, ...string) -> int32` value can flow into a
            // `(int32, []string) -> int32` slot and vice versa. Identity (i.e.
            // exact same FunctionTypeSymbol cache instance) was already handled
            // by the early reference-equality short circuit at the top.
            //
            // Issue #1150: also allow the conversion when the parameter types match
            // but the source's numeric return type implicitly, losslessly widens to
            // the target's return type (e.g. `(int32) -> uint16` flowing into a
            // `(int32) -> int64` slot) — mirroring C#'s implicit numeric conversion
            // of a lambda body to an expected delegate return type.
            if from is FunctionTypeSymbol fnFrom &&
                to is FunctionTypeSymbol fnTo &&
                IsFunctionShapeAssignable(fnFrom, fnTo) {
                return Conversion.Implicit
            }
            // Issue #2375: a constructed CLR delegate (`Func`/`Action`/named
            // delegate) closed over one or more same-compilation classes/structs
            // reports a type-erased (widened to `object`) `Invoke` signature via
            // plain CLR reflection on `to.ClrType` — the real backing type may
            // still be an in-flight `TypeBuilder` (#313/#939), and separately a
            // same-compilation parameter/return TypeSymbol has no `ClrType` at
            // all until emit. Both defeat the purely-reflective
            // `IsFunctionToDelegateConvertible` check below even though the
            // shapes are, symbolically, an exact match. When the target's
            // symbolic `FunctionTypeSymbol` shape can be recovered without
            // reflection (via `MemberLookup.TryGetDelegateFunctionTypeFromSymbol`,
            // which substitutes the delegate's own open generic definition against
            // its recorded symbolic type arguments instead of reflecting on the
            // possibly-erased `ClrType`), compare structurally against THAT
            // shape first — this is a strict generalization of the
            // `fnFrom`/`fnTo` check just above, not an EF- or class-specific
            // special case, and simply widens which delegate targets can be
            // resolved without depending on reflection over `ClrType`.
            if from is FunctionTypeSymbol fnFromSymbolic &&
                !(to is FunctionTypeSymbol) &&
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(
                    Invariant.Required(to, "a delegate conversion has a target type", expression: "to"),
                    out var toFnSymbolic
                ) &&
                IsFunctionShapeAssignable(
                    fnFromSymbolic,
                    toFnSymbolic,
                    ConversionClassifier.GetMethodGroupTargetRefKinds(to, fnFromSymbolic.Arity, out _)
                ) {
                return Conversion.Implicit
            }
            // Issue #295: a GSharp function value (a `func` literal or any
            // function-typed value) implicitly converts to ANY compatible CLR
            // delegate type — one deriving from System.MulticastDelegate whose
            // `Invoke` signature is assignment-compatible. This lifts the
            // materialization that previously only happened in argument position
            // into a general rule, so assignment, return, and cast positions all
            // accept func → delegate conversions (Action/Func/Predicate and named
            // delegate types alike).
            if from is FunctionTypeSymbol fnSource {
                if ConversionMetadataHelpers.TryGetMetadataDelegateFunctionType(
                    to,
                    out var metaDelegateFn,
                    out var metaDelegateRefKinds,
                    out _
                ) &&
                    IsFunctionShapeAssignable(fnSource, metaDelegateFn, metaDelegateRefKinds) {
                    return Conversion.Implicit
                }
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var toDelegateClr) &&
                    IsFunctionToDelegateConvertible(fnSource, toDelegateClr, to) {
                    return Conversion.Implicit
                }
            }
            // ADR-0059 / issue #255: same rule for user-declared named delegate
            // types. They have no ClrType during binding, so the func→delegate
            // path above does not fire — classify the conversion structurally
            // against the delegate's parameter/return signature instead.
            if from is FunctionTypeSymbol fnSource2 &&
                to is DelegateTypeSymbol toDelegate &&
                IsFunctionStructurallyAssignable(fnSource2, toDelegate) {
                return Conversion.Implicit
            }
            // ADR-0059: a named delegate VALUE (variable typed as a
            // DelegateTypeSymbol) is structurally a delegate; widening to
            // System.Delegate / System.MulticastDelegate follows the existing
            // rule and is handled below. Conversions BETWEEN two distinct
            // DelegateTypeSymbol instances are explicitly *not* implicit, per
            // CLR rules — the user must round-trip through a func value.
            // Issue #323: any delegate-typed value widens implicitly to
            // System.Delegate (and System.MulticastDelegate), since every CLR
            // delegate derives from those base types. This covers both a GSharp
            // `func` literal (FunctionTypeSymbol, which materializes as a delegate
            // instance) and a named/generic CLR delegate value such as
            // `Func[string]`. At the IL level this is a plain reference upcast,
            // so EMIT needs no conversion opcode.
            if ConversionMetadataHelpers.IsSystemDelegateBaseType(to) &&
                from.ReferenceNullability != ReferenceNullabilityKind.Nullable &&
                ConversionMetadataHelpers.IsDelegateType(from) {
                return Conversion.Implicit
            }
            // Issue #421 P2-5: user-defined and imported enums convert to/from
            // their underlying numeric primitive, and one enum converts to
            // another. Mirrors C# §10.2.4: every enum⇄numeric direction is an
            // explicit conversion (even enum→its own underlying), since enum
            // identity is intentionally distinct from the integral identity.
            if !areReferences && TryClassifyEnumConversion(from, to, out var enumConversion) {
                return enumConversion
            }
            // ADR-0044 numeric lattice. Both operands must be CLR primitives in
            // the numeric set; the widening map decides implicit vs. explicit.
            // Decimal narrowings (decimal → int etc.) and signed/unsigned
            // mismatches at the same width (int ↔ uint) are explicit per C#.
            let fromIsValueNullable = ConversionMetadataHelpers.IsValueTypeNullable(from)
            let fromNumericType = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                from,
                out var fromNumUnderlying
            ) {
                fromNumUnderlying
            } else {
                from
            }
            let toNumericType = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                to,
                out var toNumUnderlying
            ) {
                toNumUnderlying
            } else {
                to
            }
            if ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(fromNumericType, out var fromClr) &&
                ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(toNumericType, out var toClr) {
                // Issue #5400: numeric widening does not implicitly discard value optionality.
                if !fromIsValueNullable && NumericWideningLattice.IsWidening(fromClr, toClr) {
                    return Conversion.Implicit
                }
                return Conversion.Explicit
            }
            // Issue #3288: parsing text is not an explicit CLR conversion.
            // String-to-primitive code must use Parse/TryParse instead.
            // Issues #3245/#3246: the legacy builtin `string(T)` conversion
            // ("any value backed by a CLR type converts to string via
            // ToString()") was retired — CLR interop (`.ToString()`) is the
            // supported story. The `[]char → string` conversion (#1441, the G#
            // rendering of C# `new string(char[])`) is a real conversion with a
            // dedicated emit path and remains.
            if ConversionMetadataHelpers.IsWellKnownStringType(to) &&
                ConversionMetadataHelpers.TryGetArrayShape(
                    from,
                    out _,
                    out var fromIsVector,
                    out var fromCharElement
                ) &&
                fromIsVector &&
                ConversionMetadataHelpers.IsCharType(fromCharElement) {
                return Conversion.Explicit
            }
            // ADR-0045: every value-type primitive (and every user struct)
            // boxes implicitly to `object`. Non-nullable reference types
            // convert to `object` as a plain reference widening (#6419).
            if from.ReferenceNullability != ReferenceNullabilityKind.Nullable &&
                ConversionMetadataHelpers.IsObjectType(to) &&
                (
                    MetadataTypeSymbolQueries.HasLegacyClrType(from) ||
                        (
                            ConversionMetadataHelpers.IsHandleBackedType(from) &&
                                !ConversionMetadataHelpers.IsPointerOrByRef(from) &&
                                from is not MetadataFunctionPointerTypeSymbol &&
                                !MetadataTypeSymbolQueries.IsVoidType(from)
                        )
                ) {
                return Conversion.Implicit
            }
            // Symbolic elements do not change the reference representation of reference-like types (#5529, #6419).
            if from.ReferenceNullability != ReferenceNullabilityKind.Nullable &&
                IsReferenceLikeTarget(from) &&
                ConversionMetadataHelpers.IsObjectType(to) {
                return Conversion.Implicit
            }
            // Issue #3748: a tuple is unconditionally a CLR value type
            // (`System.ValueTuple<…>`) and therefore always boxes to `object`, but
            // `TupleTypeSymbol.BuildClrType` deliberately leaves `ClrType` null
            // whenever an element requires symbolic projection — most commonly a
            // nullable-reference element such as `(A int32, B string?)`, but also a
            // type parameter or a same-compilation user type. The general
            // CLR-backed rule above needs a non-null `from.ClrType`, so those
            // tuples were rejected with GS0155 in every `object` / `object?`
            // position (argument, return, assignment) while the all-CLR-backed
            // same-shape tuple boxed fine. Element names are irrelevant here.
            if from is TupleTypeSymbol &&
                !TypeSymbol.ContainsNeverType(TypeSymbol.MaterializeNeverFunctionReturns(from)) &&
                ConversionMetadataHelpers.IsObjectType(to) {
                return Conversion.Implicit
            }
            // Issue #3310 / ADR-0159: same-element `[]T → sequence[T]` for the
            // OPEN (null-ClrType) shapes — e.g. `q = []K{}` inside a generic
            // class, and the synthesized empty-sequence zero value for a bare
            // `sequence[K]` slot. Monomorphic slices already convert through the
            // CLR-backed rules below (T[] implements IEnumerable<T>), which
            // cannot fire when the element structurally references an in-scope
            // type parameter or same-compilation struct. At the IL level this is
            // a no-op reference conversion (array-to-interface); the emitter's
            // matching arm lives in MethodBodyEmitter.IsReferenceCompatible.
            if from is SliceTypeSymbol fromSliceToSeq &&
                to is SequenceTypeSymbol toSeqFromSlice &&
                fromSliceToSeq.ElementType == toSeqFromSlice.ElementType &&
                (!MetadataTypeSymbolQueries.HasLegacyClrType(from) || !MetadataTypeSymbolQueries.HasLegacyClrType(to)) {
                return Conversion.Implicit
            }
            // Boxing conversion for user value types to System.Object.
            if from is StructSymbol fromStruct && !fromStruct.IsClass && ConversionMetadataHelpers.IsObjectType(to) {
                return Conversion.Implicit
            }
            // Issue #2390: a nullable over a same-compilation value type has no
            // ClrType during binding, but its CLR storage is still Nullable<T> and
            // therefore has the standard nullable boxing conversion to object.
            if ConversionMetadataHelpers.IsValueTypeNullable(from) && ConversionMetadataHelpers.IsObjectType(to) {
                return Conversion.Implicit
            }
            // Issues #1218/#3280: value types box implicitly to System.ValueType,
            // while enum values additionally box to System.Enum. A same-compilation
            // EnumSymbol has no ClrType yet, so retain its object-boxing path too.
            if (IsValueTypeLikeFrom(from) && ConversionMetadataHelpers.IsValueTypeBaseType(to)) ||
                (ConversionMetadataHelpers.IsEnumBaseType(to) && IsEnumLikeType(from)) ||
                (from is EnumSymbol && ConversionMetadataHelpers.IsObjectType(to)) {
                return Conversion.Implicit
            }
            // ADR-0045 / issue #421: explicit unboxing from object, ValueType,
            // Enum, or a compatible interface to a value type. Issue #2492
            // includes nullable value-type targets whose real CLR storage is
            // `Nullable<T>` even when T is a same-compilation symbol without a
            // ClrType yet.
            if HasExplicitUnboxingConversion(from, to) {
                return Conversion.Explicit
            }
            // Issue #1532: an explicit cast from `object` (or `object?`) to a type
            // parameter `T` — written `T(o)` — is an explicit reference/unboxing
            // conversion checked at runtime, valid for ANY `T` (unconstrained,
            // `class`-, `struct`-, or interface/base-constrained). C# §10.3.5
            // lowers `(T)o` to `unbox.any <T>`, which the JIT specialises per
            // instantiation: a checked reference cast for reference `T`, an unbox
            // for value `T` (a null source throwing at runtime is expected). This
            // is EXPLICIT only — an implicit `object -> T` is still rejected
            // (GS0155) — and does not disturb the reverse `T -> object` erasure
            // rule (excluded above) because `from` here is a genuine `object`, not
            // a type parameter. `object?` reaches this via its `object` ClrType.
            // The emitter materialises this with `unbox.any T`.
            if ConversionMetadataHelpers.IsObjectType(from) && to is TypeParameterSymbol {
                return Conversion.Explicit
            }
            // Issue #421 P2-5: a value-typed expression implicitly boxes to any
            // interface it implements. The IL is a single `box <T>` followed by
            // a reference-level interface upcast (which is a no-op since the
            // boxed object's type implements the interface). User-declared
            // value structs reach this path once they participate in the
            // interface relation; imported value types (e.g. `int32`
            // implementing `System.IComparable`) use the CLR's
            // `IsAssignableFrom` check.
            if IsValueTypeLikeFrom(from) &&
                IsInterfaceLikeType(to) &&
                IsValueTypeAssignableToInterface(
                    Invariant.Required(from, "a value-type conversion has a source type", expression: "from"),
                    Invariant.Required(to, "a value-type conversion has a target type", expression: "to")
                ) {
                return Conversion.Implicit
            }
            // Issue #1302: a constructed BCL value struct (e.g.
            // `List[T].Enumerator`) whose element `T` is a same-compilation user
            // type has a null `ClrType` during binding — `MakeGenericType` could
            // not close the type because the argument lives in the assembly being
            // emitted — so `IsValueTypeLikeFrom`/`IsInterfaceLikeType` cannot fire
            // and the value-type → interface box above is skipped. The target
            // generic interface (`IEnumerator[T]`) is likewise unclosed. Match the
            // target interface's open definition against the generic interfaces the
            // struct's open definition implements, substituting the struct's
            // symbolic type arguments by generic-parameter position and comparing
            // each element via `AreTypeArgumentsEquivalent`, so
            // `List[Ch].Enumerator -> IEnumerator[Ch]` boxes implicitly while a
            // genuine element mismatch still reports GS0155.
            if from is ImportedTypeSymbol fromCtorStruct &&
                ClrTypeUtilities.SafeIsValueType(fromCtorStruct.OpenDefinition) &&
                to is ImportedTypeSymbol toCtorIface &&
                toCtorIface.OpenDefinition is {IsInterface: true} &&
                ConstructedValueTypeImplementsInterfaceSymbolically(fromCtorStruct, toCtorIface) {
                return Conversion.Implicit
            }
            // Reference upcast: a class implicitly converts to any interface in
            // its (transitive) implements-list or to any of its (transitive)
            // base classes. The interpreter stores instances as objects of the
            // concrete class, and on the CLR the upcast is a no-op reference
            // conversion, so no representation change is needed.
            if from is StructSymbol fromClass && fromClass.IsClass {
                // Issue #1229: every user-declared `class` is a reference type
                // whose implicit root base is System.Object. The class carries no
                // ClrType during binding (its TypeDef only exists in the assembly
                // being emitted), so the general object-widening rule above (which
                // requires `from.ClrType != null`) cannot fire. This is a plain
                // reference upcast — NO boxing, since classes are reference types —
                // mirroring the user-to-user-base case below; the emitter lowers it
                // to a no-op (Issue #990). The nullable `object?` target is routed
                // through this same path by the #1121 nullable-wrapping rule above.
                if ConversionMetadataHelpers.IsObjectType(to) {
                    return Conversion.Implicit
                }
                if to is InterfaceSymbol toInterface {
                    for c in GetStructHierarchy(fromClass) {
                        for i in c.Interfaces {
                            // Issue #2535: lift declaration-site variance through a
                            // class's implemented interface (e.g. C : IOut<object>
                            // converts to IOut<object?>). Direct interface values
                            // already use this same safe, reference-only check below.
                            if i == toInterface || IsVarianceCompatibleInterfaceConversion(i, toInterface) {
                                return Conversion.Implicit
                            }
                        }
                    }
                }
                // Issue #525: a G# class implicitly upcasts to any imported CLR
                // interface that appears in its base-type clause (or any base
                // class's base-type clause). The G# class has no ClrType during
                // binding, so the general #521 rule below cannot fire — match
                // nominally against `ImplementedClrInterfaces`, preserving
                // symbolic arguments through imported interface inheritance.
                if to != nil && !(to is InterfaceSymbol) && IsInterfaceLikeType(to) {
                    for c in GetStructHierarchy(fromClass) {
                        for iface in c.ImplementedClrInterfaces {
                            if IsRepresentationPreservingImplicit(iface, to) {
                                return Conversion.Implicit
                            }
                        }
                        for iface in c.Interfaces {
                            if IsRepresentationPreservingImplicit(iface, to) {
                                return Conversion.Implicit
                            }
                        }
                    }
                }
                if to is StructSymbol toClass && toClass.IsClass {
                    if DerivesFromConstructed(fromClass, toClass) {
                        return Conversion.Implicit
                    }
                }
                // Preserve symbolic arguments when an imported base has no faithful CLR probe.
                // Classes and interfaces share this nominal conversion path (#5388, #4731).
                for c in GetStructHierarchy(fromClass) {
                    if to != nil &&
                        c.ImportedBaseType is {} importedBase &&
                        IsRepresentationPreservingImplicit(importedBase, to) {
                        return Conversion.Implicit
                    }
                }
            }
            // Issue #1421: a user-declared interface value is a CLR reference type
            // whose implicit root base is System.Object, so it converts implicitly
            // to `object`/`object?` as a plain reference upcast (no IL op, no box —
            // an interface reference already IS an object reference). It also
            // upcasts to any of its (transitive) base interfaces, whether
            // user-declared (`BaseInterfaces`) or imported CLR (`BaseClrInterfaces`,
            // including interfaces those transitively inherit). An InterfaceSymbol
            // carries no ClrType during binding (its TypeDef only exists in the
            // assembly being emitted), so the general object-widening rule and the
            // #521 reference-upcast arm — both of which require `from.ClrType != null`
            // — cannot fire. Without this, passing an interface-typed value to a
            // `ThrowIfNull(object?, …)`-style overload failed to bind (GS0159). The
            // `object?` target is routed here by the #1121 nullable-wrapping rule.
            if from is InterfaceSymbol fromInterface {
                if ConversionMetadataHelpers.IsObjectType(to) {
                    return Conversion.Implicit
                }
                if to is InterfaceSymbol toBaseInterface {
                    for baseInterface in fromInterface.SelfAndAllBaseInterfaces() {
                        if baseInterface == toBaseInterface {
                            return Conversion.Implicit
                        }
                        // Issue #1927 / ECMA-334 §13.1.3.2: declaration-site
                        // variance. A constructed generic interface
                        // `IFoo[A1, .., An]` converts to `IFoo[B1, .., Bn]`
                        // (same generic definition, same arity) when EVERY
                        // type-argument slot is variance-compatible:
                        //   * a type parameter with no `out`/`in` modifier
                        //     requires the argument to be identical on both
                        //     sides (invariant);
                        //   * an `out` (covariant) parameter requires the
                        //     source argument to implicitly convert to the
                        //     target argument (e.g. `ISource[string]` ->
                        //     `ISource[object]`);
                        //   * an `in` (contravariant) parameter requires the
                        //     TARGET argument to implicitly convert to the
                        //     SOURCE argument (e.g. `ISink[object]` ->
                        //     `ISink[string]`).
                        // This generalizes to any arity/definition/argument
                        // combination, and applies transitively through
                        // `SelfAndAllBaseInterfaces()` so a variance-annotated
                        // base interface of a non-generic (or differently
                        // generic) derived interface still participates.
                        if IsVarianceCompatibleInterfaceConversion(baseInterface, toBaseInterface) {
                            return Conversion.Implicit
                        }
                    }
                }
                if to != nil && to is not InterfaceSymbol && IsInterfaceLikeType(to) {
                    for iface in fromInterface.SelfAndAllBaseInterfaces() {
                        for baseClrInterface in iface.BaseClrInterfaces {
                            if IsRepresentationPreservingImplicit(baseClrInterface, to) {
                                return Conversion.Implicit
                            }
                        }
                    }
                }
            }
            // Issue #528: a G# slice `[]T` is backed by a CLR `T[]` at runtime
            // (`SliceTypeSymbol.ClrType` is built via `MakeArrayType()` on the
            // element's `ClrType`). The reverse direction (`T[] → []T`) is
            // already classified above; this branch documents and enforces the
            // forward direction (`[]T → T[]`) explicitly so it survives any
            // future refactor of the generic #521 reference upcast below.
            // Element-type identity is required (runtime identity through
            // `ClrTypeUtilities.AreSame`, which bridges live ↔ MetadataLoadContext
            // types but keeps homonyms from distinct assemblies apart, #6411), preserving slice
            // invariance: `[]string` does NOT convert to `object[]` even though
            // the CLR allows array reference covariance, because G# slices are
            // invariant in their element type. The IL is a no-op since the
            // runtime representation is identical.
            // Issue #3998: `to is not ArrayTypeSymbol` — a `[N]T` target's CLR
            // backing is the same `T[]`, so without this guard every slice reached
            // every fixed length implicitly. Narrowing an unknown length to a
            // declared one is not implicit; the pair falls through to the #2516
            // guard below, which offers it as an explicit `cast[[N]T](s)`.
            if from is SliceTypeSymbol sliceSrc &&
                !(to is ArrayTypeSymbol) &&
                !RequiresSymbolicTypeArgumentIdentity(sliceSrc.ElementType) &&
                !RequiresSymbolicTypeArgumentIdentity(to) &&
                !NeedsSymbolicNominalProof(sliceSrc.ElementType) &&
                !NeedsSymbolicNominalProof(to) &&
                !(TypeSymbol.ContainsFunctionPointer(from) || TypeSymbol.ContainsFunctionPointer(to)) {
                if to is MetadataArrayTypeSymbol{IsVector: true} metaTargetArray &&
                    AreTypeArgumentsEquivalent(metaTargetArray.ElementType, sliceSrc.ElementType) &&
                    HaveIdenticalTypeArgumentContracts(sliceSrc.ElementType, metaTargetArray.ElementType) {
                    return Conversion.Implicit
                }
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var targetArray) &&
                    targetArray.IsSZArray &&
                    !(to is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}}) &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(sliceSrc.ElementType, out var sourceElement) {
                    let targetElement Type? = targetArray.GetElementType()
                    if targetElement != nil && ClrTypeUtilities.AreSame(targetElement, sourceElement) {
                        return Conversion.Implicit
                    }
                }
            }
            if from is SliceTypeSymbol sliceSrcSym &&
                (
                    !MetadataTypeSymbolQueries.HasLegacyClrType(sliceSrcSym) ||
                        NeedsSymbolicNominalProof(sliceSrcSym) ||
                        NeedsSymbolicNominalProof(to)
                ) {
                let targetElementSym TypeSymbol? = switch to {
                    case toSlice is SliceTypeSymbol: toSlice.ElementType
                    case _ is ArrayTypeSymbol: default(TypeSymbol?)
                    default: OneDimensionalArrayElement(to)
                }
                if targetElementSym != nil &&
                    AreTypeArgumentsEquivalent(targetElementSym, sliceSrcSym.ElementType) &&
                    HaveIdenticalTypeArgumentContracts(sliceSrcSym.ElementType, targetElementSym) {
                    return Conversion.Implicit
                }
            }
            // Issue #2516: the exact-element branches above are the only implicit
            // slice-to-slice/array conversions G# permits. Stop here before the
            // general CLR reference-upcast rule can admit unsafe array covariance.
            if from is SliceTypeSymbol fromSliceGuard &&
                (to is SliceTypeSymbol || to is ArrayTypeSymbol || ConversionMetadataHelpers.IsAnyArrayType(to)) {
                if to is ArrayTypeSymbol toArrayGuard &&
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        fromSliceGuard.ElementType,
                        toArrayGuard.ElementType
                    ) &&
                    !HaveIdenticalTypeArgumentContracts(fromSliceGuard.ElementType, toArrayGuard.ElementType) {
                    return InvariantArgumentMismatch
                }
                return if allowExplicitReference &&
                    (HasCheckedReferenceConversion(from, to) || IsCovariantArrayUpcast(from, to)) {
                    Conversion.Explicit
                } else {
                    Conversion.None
                }
            }
            // Issue #3998: the same guard for a FIXED-ARRAY source. `[N]T`'s CLR
            // backing is the plain `T[]` shared by `[]T` and by every other
            // length, so without this arm the pair fell through to the general
            // #521 reference-assignability rule and `[3]int32` converted to
            // `[4]int32` — the bare rule underneath #3962's generic-argument case.
            //
            // The only implicit conversions out of a `[N]T` into another G#-native
            // array shape are:
            //   * `[N]T -> [N]T` — identity, already answered at the top of
            //     `ClassifyCore` by `TryClassifyWrappedElementIdentity`;
            //   * `[N]T -> []T`  — dropping a KNOWN length for an unknown one is a
            //     widening, and a representation no-op, so it stays implicit and
            //     a fixed array still reaches every `[]T` parameter.
            // A different length, a different element, or a rectangular target is
            // a different type and stops here.
            //
            // Deliberately NOT guarded: an imported SZ-array target
            // (`ImportedTypeSymbol(T[])`, i.e. a C# `int[]` parameter). Reflection
            // records no length to disagree with, so that pair keeps the lenient
            // comparison — the same metadata-recovery line #3924's
            // `IsMetadataRecoveredElement` and #3962's `interop-*` cases draw.
            //
            // `cast[…]` remains available for an author asserting a shape the
            // compiler cannot see, exactly as it is for slice covariance.
            if from is ArrayTypeSymbol fromFixedArray &&
                (
                    to is SliceTypeSymbol ||
                        to is ArrayTypeSymbol ||
                        to is RectangularArrayTypeSymbol ||
                        DeclarationBinder.TryGetRankOneNonSzArrayElementType(to, out _)
                ) {
                let fixedTargetElement TypeSymbol? = switch to {
                    case toSliceTarget is SliceTypeSymbol: toSliceTarget.ElementType
                    case toArrayTarget is ArrayTypeSymbol: toArrayTarget.ElementType
                    default: default(TypeSymbol?)
                }
                // Review finding 1 (#4018): this gate uses the SAME element
                // comparison the identity path uses (`TryClassifyWrappedElementIdentity`
                // -> `IsCrossContextIdenticalElement`), never the looser
                // `AreTypeArgumentsEquivalent`. That helper falls back to symbol
                // kind plus simple NAME when both elements have a null `ClrType`,
                // so two distinct same-compilation homonyms — `A.Item` and
                // `B.Item`, legal per the spec's dotted-qualifier rule — compared
                // equal and `[1]A.Item` became assignable to `[1]B.Item`. That is
                // the very failure mode this issue exists to remove, one level
                // down, and it type-confuses at run time (reading `B.Item`'s field
                // off an `A.Item` value threw `NullReferenceException`).
                // `IsCrossContextIdenticalElement` compares user types by their
                // `Definition`, while still answering `true` for the cross-context
                // and reference-nullability pairs the CLR-backed elements need.
                let sameElement = fixedTargetElement != nil &&
                    IsCrossContextIdenticalElement(fromFixedArray.ElementType, fixedTargetElement)
                if !sameElement &&
                    fixedTargetElement != nil &&
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        fromFixedArray.ElementType,
                        fixedTargetElement
                    ) {
                    return InvariantArgumentMismatch
                }
                if sameElement &&
                    (
                        to is SliceTypeSymbol ||
                            (to is ArrayTypeSymbol matchingLength && matchingLength.Length == fromFixedArray.Length)
                    ) {
                    return Conversion.Implicit
                }
                // Review finding 2 (#4018): the cast the diagnostic and the spec
                // promise has to exist for a same-compilation element too. Both
                // `[3]Foo` and `[4]Foo` have a null `ClrType` while binding, so
                // `HasCheckedReferenceConversion` cannot see that they share one
                // runtime representation and the pair fell out as `None` — the
                // escape hatch existed for `[3]int32` and not for `[3]Foo`.
                // Answer it from the symbols instead: identical element, differing
                // declared length, one CLR array type underneath.
                if sameElement && to is ArrayTypeSymbol {
                    return if allowExplicitReference { Conversion.Explicit } else { Conversion.None }
                }
                // Everything else — a different element, or a rectangular target —
                // is explicit-only, the same disposition slice covariance already
                // has (`GS0156` points at `cast[…]`). The cast is a
                // representation-level reinterpretation and does NOT change the
                // value: a `[3]int32` cast to `[4]int32` still reports
                // `.Length == 3`. That is the author asserting a shape, exactly as
                // `cast[[]Base]` asserts an element; the implicit conversion is
                // what G# withdraws.
                return if allowExplicitReference &&
                    (HasCheckedReferenceConversion(from, to) || IsCovariantArrayUpcast(from, to)) {
                    Conversion.Explicit
                } else {
                    Conversion.None
                }
            }
            // Imported CLR methods/properties can surface an SZ-array or non-vector rank-1 array as either
            // `MetadataArrayTypeSymbol` or a plain `ImportedTypeSymbol`. Apply the same element-invariance guard.
            if (from is MetadataArrayTypeSymbol || from is ImportedTypeSymbol) &&
                ConversionMetadataHelpers.TryGetArrayShape(
                    from,
                    out var importedSourceRank,
                    out var importedSourceIsSz,
                    out var sourceElement
                ) &&
                importedSourceRank == 1 &&
                ConversionMetadataHelpers.TryGetArrayShape(
                    to,
                    out var importedTargetRank,
                    out var targetIsSzArray,
                    out var importedTargetElement
                ) &&
                importedTargetRank == 1 {
                if importedSourceIsSz != targetIsSzArray {
                    return Conversion.None
                }
                if AreTypeArgumentsEquivalent(sourceElement, importedTargetElement) {
                    if annotatedFrom != nil &&
                        annotatedTo != nil &&
                        !HaveIdenticalTypeArgumentContracts(annotatedFrom, annotatedTo) {
                        return InvariantArgumentMismatch
                    }
                    return Conversion.Implicit
                }
                if !allowExplicitReference {
                    return Conversion.None
                }
                let canExplicitCast = if TypeSymbol.ContainsSameCompilationUserType(sourceElement) ||
                    TypeSymbol.ContainsSameCompilationUserType(importedTargetElement) ||
                    TypeSymbol.ContainsTypeParameter(sourceElement) ||
                    TypeSymbol.ContainsTypeParameter(importedTargetElement) ||
                    ConversionMetadataHelpers.IsHandleBackedType(sourceElement) ||
                    ConversionMetadataHelpers.IsHandleBackedType(importedTargetElement) {
                    IsReferenceLikeTarget(sourceElement) &&
                        IsReferenceLikeTarget(importedTargetElement) &&
                        (
                            HasCheckedReferenceConversion(sourceElement, importedTargetElement) ||
                                ClassifyCore(
                                    sourceElement,
                                    importedTargetElement,
                                    allowStructuralProjection: false,
                                    allowExplicitReference: false
                                ).IsImplicit
                        )
                } else {
                    HasCheckedReferenceConversion(from, to) || IsCovariantArrayUpcast(from, to)
                }
                return if canExplicitCast { Conversion.Explicit } else { Conversion.None }
            }
            if from is RectangularArrayTypeSymbol rectangularSource &&
                to is RectangularArrayTypeSymbol rectangularTarget {
                if rectangularSource.Rank != rectangularTarget.Rank {
                    return Conversion.None
                }
                if AreTypeArgumentsEquivalent(rectangularSource.ElementType, rectangularTarget.ElementType) {
                    return Conversion.Implicit
                }
                // CLR array covariance reuses the array only when each element keeps its reference (#5518).
                return if IsReferenceLikeTarget(rectangularSource.ElementType) &&
                    IsReferenceLikeTarget(rectangularTarget.ElementType) &&
                    IsVarianceArgumentCompatible(
                        rectangularSource.ElementType,
                        rectangularTarget.ElementType,
                        allowPlatformNilCheck: true
                    ) {
                    Conversion.Implicit
                } else {
                    (
                        if allowExplicitReference && HasCheckedReferenceConversion(from, to) {
                            Conversion.Explicit
                        } else {
                            Conversion.None
                        }
                    )
                }
            }
            if from is RectangularArrayTypeSymbol symbolicRectangular &&
                !MetadataTypeSymbolQueries.HasLegacyClrType(symbolicRectangular) {
                if ConversionMetadataHelpers.IsArrayBaseType(to) ||
                    ConversionMetadataHelpers.IsElementIndependentArrayInterface(to) {
                    return Conversion.Implicit
                }
            }
            if (from is SliceTypeSymbol or ArrayTypeSymbol or MetadataArrayTypeSymbol) &&
                ConversionMetadataHelpers.IsArrayBaseType(to) {
                return Conversion.Implicit
            }
            if from is SliceTypeSymbol sliceForIface && ConversionMetadataHelpers.IsInterfaceType(to) {
                if SliceConvertsToInterfaceSymbolically(sliceForIface, to) ||
                    (
                        !NeedsSymbolicNominalProof(sliceForIface) &&
                            !NeedsSymbolicNominalProof(to) &&
                            !RequiresSymbolicTypeArgumentIdentity(to) &&
                            MetadataTypeSymbolQueries.HasLegacyClrType(sliceForIface) &&
                            SliceImplementsInterface(sliceForIface, to)
                    ) {
                    return Conversion.Implicit
                }
                return if allowExplicitReference &&
                    (NeedsSymbolicNominalProof(from) || NeedsSymbolicNominalProof(to)) &&
                    HasCheckedReferenceConversion(annotatedFrom, annotatedTo) {
                    Conversion.Explicit
                } else {
                    Conversion.None
                }
            }
            if from is ArrayTypeSymbol arrayForIface && ConversionMetadataHelpers.IsInterfaceType(to) {
                return if ArrayElementConvertsToInterfaceSymbolically(arrayForIface.ElementType, to) {
                    Conversion.Implicit
                } else {
                    Conversion.None
                }
            }
            if from is MetadataArrayTypeSymbol metaArrayForIface && ConversionMetadataHelpers.IsInterfaceType(to) {
                if metaArrayForIface.IsVector {
                    return if ArrayElementConvertsToInterfaceSymbolically(metaArrayForIface.ElementType, to) {
                        Conversion.Implicit
                    } else {
                        Conversion.None
                    }
                }
                return if ConversionMetadataHelpers.IsElementIndependentArrayInterface(to) {
                    Conversion.Implicit
                } else {
                    Conversion.None
                }
            }
            if from is ImportedTypeSymbol fromImportedForIface &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(fromImportedForIface, out var importedArrayForIface) &&
                importedArrayForIface.IsSZArray &&
                ConversionMetadataHelpers.IsInterfaceType(to) {
                let elementSym = if !fromImportedForIface.TypeArguments.IsDefaultOrEmpty &&
                    fromImportedForIface.TypeArguments.Length == 1 {
                    fromImportedForIface.TypeArguments[0]
                } else {
                    TypeSymbol.FromClrTypeWithoutNullability(
                        importedArrayForIface.GetElementType(),
                        NullabilityFreeReason.TypeStructure
                    )
                }
                if (
                    !TypeSymbol.RequiresSymbolicProjection(elementSym) &&
                        !RequiresSymbolicTypeArgumentIdentity(to) &&
                        !NeedsSymbolicNominalProof(to) &&
                        MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var toIfaceClr) &&
                        ClrTypeUtilities.ImplementsInterfaceByName(importedArrayForIface, toIfaceClr)
                ) ||
                    ArrayElementConvertsToInterfaceSymbolically(elementSym, to) {
                    return Conversion.Implicit
                }
                return Conversion.None
            }
            // Issue #521: standard CLR identity / reference upcast — a
            // reference-typed expression of CLR type `from` widens implicitly
            // to any base class or implemented interface `to`. The CLR
            // satisfies the contract at the reference level (no IL op
            // required), so the emitter treats this as a no-op. Restricted to
            // genuine reference types on both sides to avoid colliding with
            // the boxing / unboxing / value-type-to-interface rules above.
            //
            // Issue #1627: this arm only checks CLR-level assignability, and
            // `NullableTypeSymbol` relays its underlying CLR type (see
            // `NullableTypeSymbol.ClrType`), so an imported nullable-reference
            // source `S?` and its non-nullable form `S` looked like two ordinary
            // non-value-type CLR types — misclassifying `S? -> S` as an implicit
            // no-op upcast (Kotlin-model null safety requires GS0154/GS0155 there
            // instead; the caller must write `!!`). User-declared classes/
            // interfaces carry a null ClrType during binding and were never
            // affected by that leak. Guard this arm specifically (rather than
            // rejecting earlier in the function) so it does not disturb any later
            // EXPLICIT conversion arm — e.g. the #1532 `object?/object -> T`
            // explicit unboxing cast — which must still see a genuine `S?` source
            // and classify it on its own terms. Every `S? -> U?` (nullable
            // target) case was already handled above and never reaches this arm.
            if allowExplicitReference &&
                from.TryGetStatedNullableUnderlying(out var nullableReferenceSourceUnderlying) &&
                IsReferenceLikeTarget(nullableReferenceSourceUnderlying) &&
                to != nil &&
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(nullableReferenceSourceUnderlying, to) &&
                HasCheckedReferenceConversion(annotatedFrom, annotatedTo) {
                return Conversion.Explicit
            }
            if from.TryGetStatedNullableUnderlying(out var fromNullableUpcastUnderlying) &&
                IsReferenceLikeTarget(fromNullableUpcastUnderlying) {
                return Conversion.None
            }
            // Issue #2735: an object-erased constructed generic must not fall
            // through to the CLR assignability check below after its symbolic
            // arguments failed the hierarchy/variance checks above. For example,
            // NullLogger<Other>'s probe type NullLogger<object> implements the
            // probe ILogger<object>, but it does not implement ILogger<Store>.
            //
            // Issue #3962: the same leak exists for a type argument whose closed
            // CLR type is real but NOT injective — a fixed-length array `[N]T`,
            // whose length lives only in the symbol (see
            // `RequiresSymbolicTypeArgumentIdentity`). `List[[3]int32]` and
            // `List[[4]int32]` are both backed by `List<System.Int32[]>`, so
            // without this the CLR assignability check below would readmit the
            // very conversion the identity gate at the top of `ClassifyCore`
            // just declined.
            //
            // Issue #4024: that guard reads `from` ALONE, which sufficed while only
            // `[N]T` was retained — every pair it had to stop carried a fixed array
            // on BOTH sides. Once `[]T` is retained too the pair can be
            // ASYMMETRIC: `List[[]int32]` -> `List[[3]int32]` has nothing
            // length-bearing on the `from` side, so
            // `RequiresSymbolicTypeArgumentIdentity` said no and the CLR
            // assignability check below readmitted the exact conversion this issue
            // is about (the mirror direction was already rejected, which is how the
            // one-sidedness showed up). `IsRejectedFixedArrayShapeMismatch` is the
            // already-established TWO-sided predicate — "both sides know their
            // array shape and those shapes disagree" — and is shared with the
            // #3962 variance guard, so the two cannot drift apart.
            //
            // Review finding 1: that predicate is written for the VARIANCE call
            // site, where the two operands are already known to be corresponding
            // type arguments. Read literally it is satisfied by any pair whose
            // TARGET alone bears a fixed array — `object` against
            // `List[[3]int32]`, say — because "known on both sides" only excludes
            // metadata-recovered arrays; it does not require the other side to
            // have an array shape at all. No program was found that reaches this
            // line that way (an `object` source is classified by an earlier arm,
            // and `cast[List[[3]int32]](o)` still compiles and runs — measured),
            // so this is hardening rather than a fix. But the disjunct only ever
            // needs to fire when BOTH sides carry a G#-native array spelling, so
            // it says so, and cannot start swallowing a checked reference
            // conversion if an earlier arm is ever reordered.
            if (
                RequiresSymbolicTypeArgumentIdentity(from) ||
                    (
                        (RequiresSymbolicTypeArgumentIdentity(to) || to is ConstructedMetadataTypeSymbol) &&
                            NeedsSymbolicNominalProof(to)
                    ) ||
                    (
                        TypeSymbol.ContainsSourceArrayShape(from) &&
                            TypeSymbol.ContainsSourceArrayShape(to) &&
                            IsRejectedFixedArrayShapeMismatch(from, to)
                    )
            ) &&
                (
                    TryGetConstructedGenericShape(to, out _, out _) ||
                        ConversionMetadataHelpers.TryGetMetadataConstructedShape(to, out _, out _) ||
                        (to is FunctionTypeSymbol && MetadataTypeSymbolQueries.HasLegacyClrType(to)) ||
                        DeclarationBinder.TryGetRankOneNonSzArrayElementType(to, out _)
                ) {
                if allowExplicitReference &&
                    annotatedFrom != nil &&
                    annotatedTo != nil &&
                    (
                        to is FunctionTypeSymbol ||
                            (
                                !NeedsSymbolicNominalProof(from) &&
                                    !NeedsSymbolicNominalProof(to) &&
                                    HasUnchangedProjectedContracts(annotatedTo, annotatedFrom)
                            ) ||
                            (
                                (
                                    !(from is SequenceTypeSymbol or AsyncSequenceTypeSymbol) ||
                                        TypeSymbol.ContainsTypeParameter(from) ||
                                        TypeSymbol.ContainsTypeParameter(to)
                                ) &&
                                    HasErasedCheckedReferenceOverlap(annotatedFrom, annotatedTo)
                            ) ||
                            (
                                from is SequenceTypeSymbol tupleSequence &&
                                    tupleSequence.ElementType.IsTupleType &&
                                    IsInterfaceLikeType(to)
                            )
                    ) &&
                    HasCheckedReferenceConversion(annotatedFrom, annotatedTo) {
                    return Conversion.Explicit
                }
                if allowStructuralProjection && StructuralProjectionPlanner.CanProject(from, to) {
                    return Conversion.StructuralProjection
                }
                return Conversion.None
            }
            if (
                ConversionMetadataHelpers.IsHandleBackedType(from) || ConversionMetadataHelpers.IsHandleBackedType(to)
            ) &&
                !ConversionMetadataHelpers.IsValueType(from) &&
                !ConversionMetadataHelpers.IsValueType(to) &&
                !ConversionMetadataHelpers.IsPointerOrByRef(from) &&
                !ConversionMetadataHelpers.IsPointerOrByRef(to) &&
                from is not MetadataFunctionPointerTypeSymbol &&
                to is not MetadataFunctionPointerTypeSymbol &&
                from is not FunctionPointerTypeSymbol &&
                to is not FunctionPointerTypeSymbol &&
                to is not ConstructedMetadataTypeSymbol &&
                to is not MetadataArrayTypeSymbol &&
                !TryGetConstructedGenericShape(to, out _, out _) &&
                !ConversionMetadataHelpers.IsAnyArrayType(to) &&
                ConversionMetadataHelpers.IsMetadataAssignableTo(from, to) {
                return Conversion.Implicit
            }
            if (
                !RequiresSymbolicTypeArgumentIdentity(to) ||
                    (TypeSymbol.ContainsFixedLengthArray(to) && !TypeSymbol.ContainsSourceArrayShape(from))
            ) &&
                !NeedsSymbolicNominalProof(to) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(from, out var fromUpcastClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var toUpcastClr) &&
                (!NeedsSymbolicNominalProof(from) || !toUpcastClr.IsGenericType && !toUpcastClr.IsArray) &&
                !ClrTypeUtilities.SafeIsValueType(fromUpcastClr) &&
                !ClrTypeUtilities.SafeIsValueType(toUpcastClr) &&
                !fromUpcastClr.IsPointer &&
                !toUpcastClr.IsPointer &&
                !fromUpcastClr.IsByRef &&
                !toUpcastClr.IsByRef &&
                ClrTypeUtilities.IsAssignableByName(toUpcastClr, fromUpcastClr) {
                return Conversion.Implicit
            }
            if allowExplicitReference && HasCheckedReferenceConversion(annotatedFrom, annotatedTo) {
                return Conversion.Explicit
            }
            if allowStructuralProjection && StructuralProjectionPlanner.CanProject(from, to) {
                return Conversion.StructuralProjection
            }
            return Conversion.None
        }

        /// Issue #1927 / ECMA-334 §13.1.3.2: true when [`from`](paramref)
        /// (a constructed generic interface, e.g. `ISource[string]`)
        /// implicitly converts to [`to`](paramref) (e.g.
        /// `ISource[object]`) purely via declaration-site variance —
        /// same generic (cref:InterfaceSymbol.Definition), same arity,
        /// and every type-argument slot honoring its declared
        /// (cref:TypeParameterVariance). Works for any interface
        /// definition/arity/argument combination, not just a single hardcoded
        /// pair.
        /// @param from The source constructed interface.
        /// @param to The target constructed interface.
        /// @returns `true` when the conversion is variance-compatible.
        internal func IsVarianceCompatibleInterfaceConversion(
            from InterfaceSymbol?,
            to InterfaceSymbol?,
            nominalOnly bool = false
        ) bool {
            if from == nil || to == nil || from.Definition != to.Definition {
                return false
            }
            let def = from.Definition!!
            let enclosingParameters = StructSymbol.CollectEnclosingTypeParameters(def)
            if !enclosingParameters.IsDefaultOrEmpty {
                let fromEnclosing = if !from.EnclosingTypeArguments.IsDefaultOrEmpty {
                    from.EnclosingTypeArguments
                } else {
                    enclosingParameters.CastArray[TypeSymbol]()
                }
                let toEnclosing = if !to.EnclosingTypeArguments.IsDefaultOrEmpty {
                    to.EnclosingTypeArguments
                } else {
                    enclosingParameters.CastArray[TypeSymbol]()
                }
                if fromEnclosing.Length != toEnclosing.Length {
                    return false
                }
                for var i = 0; i < fromEnclosing.Length; i++ {
                    if !HaveIdenticalTypeArgumentContracts(fromEnclosing[i], toEnclosing[i]) {
                        return false
                    }
                }
            }
            let typeParameters = def.DeclaredTypeParameters
            if typeParameters.IsDefaultOrEmpty {
                return !enclosingParameters.IsDefaultOrEmpty
            }
            let fromArgs = from.TypeArguments
            let toArgs = to.TypeArguments
            if fromArgs.IsDefaultOrEmpty ||
                toArgs.IsDefaultOrEmpty ||
                typeParameters.Length != fromArgs.Length ||
                typeParameters.Length != toArgs.Length {
                return false
            }
            let active = activeConstructedReferenceConversions ?? {
                let created = List[ActiveConversionPair]()
                activeConstructedReferenceConversions = created
                created
            }
            if HasActiveEmbeddedPair(active, from, to, out let entry) {
                return false
            }
            active.Add(entry)
            try {
                for var i = 0; i < typeParameters.Length; i++ {
                    let fromArg = fromArgs[i]
                    let toArg = toArgs[i]
                    if fromArg == toArg {
                        continue
                    }
                    switch typeParameters[i].Variance {
                        case TypeParameterVariance.Out {
                            // CLR generic-interface variance (ECMA-335 II.9.7) is
                            // defined only for REFERENCE-typed type arguments; the
                            // emitter (MethodBodyEmitter.IsReferenceCompatible, which
                            // calls back into this same method) emits no cast/box for
                            // a variance conversion, so a value-type argument (a
                            // primitive, enum, or user struct) would produce
                            // unverifiable/unsound IL even though it boxes implicitly
                            // to `object` (ADR-0045). Reject before considering
                            // `Classify` at all — a value-type argument on either
                            // side means the two constructed interfaces are genuinely
                            // different CLR types, not variance-compatible ones.
                            // Covariant: the source argument must implicitly
                            // convert to the target argument (string -> object).
                            // #4420: an element conversion that needs ADR-0186 §4's
                            // nil check (`string!` -> `object`) is not variance: a
                            // variance conversion reads every element through the
                            // target view with no per-element check point.
                            if !IsVariantArgumentRelated(fromArg, toArg, nominalOnly, allowPlatformNilCheck: false) {
                                return false
                            }
                        }
                        case TypeParameterVariance.In {
                            // Same reference-type-only restriction as the `Out` case
                            // above, applied symmetrically to the contravariant slot.
                            // Contravariant: the TARGET argument must implicitly
                            // convert to the SOURCE argument (object -> string),
                            // so the narrower interface accepts the wider one.
                            // #4420: symmetric to the covariant arm. A view that
                            // writes `string!` (possibly nil) into a sink declared
                            // non-null `object` has no per-element check point.
                            if !IsVariantArgumentRelated(toArg, fromArg, nominalOnly, allowPlatformNilCheck: false) {
                                return false
                            }
                        }
                        default {
                            // Invariant: the arguments must be identical (already
                            // ruled out above by the `fromArg == toArg` fast path).
                            return false
                        }
                    }
                }
                return true
            } finally {
                active.RemoveAt(active.Count - 1)
            }
        }

        /// Issue #1162/#2516: symbolic slice-to-interface conversion shared by
        /// binding and emission. A one-dimensional `[]T` implements
        /// `IEnumerable<T>`, `IReadOnlyList<T>`,
        /// `IReadOnlyCollection<T>`, `IList<T>`, and
        /// `ICollection<T>`. Exact element matches always convert.
        /// Distinct reference elements convert only when the target interface's
        /// CLR generic parameter is declared covariant and the element conversion
        /// is implicit; invariant mutable interfaces therefore remain exact-only.
        ///
        /// Issue #2323: made `internal` (rather than
        /// `private`) so `MethodBodyEmitter.IsReferenceCompatible`
        /// can call this SAME symbolic rule instead of maintaining a divergent
        /// copy — the binder accepted these conversions, but the emitter's
        /// reference-compatibility check only mirrored the element-INDEPENDENT
        /// #2140 array interfaces, throwing (cref:NotSupportedException)
        /// for the five generic single-type-argument interfaces when the slice
        /// element is a generic type parameter or same-compilation user type.
        /// @param slice The source slice type `[]T`.
        /// @param targetInterface The candidate target interface type.
        /// @returns `true` when [`slice`](paramref) converts to
        /// [`targetInterface`](paramref) under the symbolic slice-to-
        /// interface rule; otherwise `false`.
        internal func SliceConvertsToInterfaceSymbolically(
            slice SliceTypeSymbol,
            targetInterface TypeSymbol
        ) bool -> ArrayElementConvertsToInterfaceSymbolically(slice.ElementType, targetInterface)

        internal func ArrayElementConvertsToInterfaceSymbolically(
            sourceElement TypeSymbol,
            targetInterface TypeSymbol,
            nominalOnly bool = false
        ) bool {
            // Issue #2140: element-INDEPENDENT non-generic array interfaces.
            // Every one-dimensional array implements these regardless of its
            // element type, so a `[]T` (generic-type-parameter or same-
            // compilation-user element, null backing ClrType) converts to them
            // unconditionally. Match by the target's full name.
            if IsElementIndependentArrayInterface(targetInterface) {
                return true
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                targetInterface,
                out var metaOpenDef,
                out var metaTargetArgs
            ) &&
                metaTargetArgs.Length == 1 {
                if !ConversionMetadataHelpers.IsSzArrayGenericInterfaceDefinition(metaOpenDef) {
                    return false
                }
                let metaTargetElement = metaTargetArgs[0]
                if AreTypeArgumentsEquivalent(metaTargetElement, sourceElement) {
                    return HaveIdenticalTypeArgumentContracts(sourceElement, metaTargetElement)
                }
                if ConversionMetadataHelpers.GetMetadataTypeParameterVariance(
                    metaOpenDef,
                    0
                ) != TypeParameterVariance.Out ||
                    !IsReferenceTypeArgument(sourceElement) ||
                    !IsReferenceTypeArgument(metaTargetElement) {
                    return false
                }
                return IsVariantArgumentRelated(
                    sourceElement,
                    metaTargetElement,
                    nominalOnly,
                    allowPlatformNilCheck: true
                )
            }
            if !TryGetConstructedGenericShape(targetInterface, out var openDefinition, out var targetArguments) ||
                targetArguments.Length != 1 {
                return false
            }
            let openName string? = openDefinition.FullName
            if openName == nil {
                return false
            }
            let isArrayInterface = string.Equals(
                openName,
                typeof(System.Collections.Generic.IEnumerable[_]).FullName,
                StringComparison.Ordinal
            ) ||
                string.Equals(
                    openName,
                    typeof(System.Collections.Generic.IReadOnlyList[_]).FullName,
                    StringComparison.Ordinal
                ) ||
                string.Equals(
                    openName,
                    typeof(System.Collections.Generic.IReadOnlyCollection[_]).FullName,
                    StringComparison.Ordinal
                ) ||
                string.Equals(
                    openName,
                    typeof(System.Collections.Generic.IList[_]).FullName,
                    StringComparison.Ordinal
                ) ||
                string.Equals(
                    openName,
                    typeof(System.Collections.Generic.ICollection[_]).FullName,
                    StringComparison.Ordinal
                )
            if !isArrayInterface {
                return false
            }
            let targetElement = targetArguments[0]
            if AreTypeArgumentsEquivalent(targetElement, sourceElement) {
                return true
            }
            let genericParameters = openDefinition.GetGenericArguments()
            if genericParameters.Length != 1 ||
                (
                    genericParameters[0].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                ) != GenericParameterAttributes.Covariant ||
                !IsReferenceTypeArgument(sourceElement) ||
                !IsReferenceTypeArgument(targetElement) {
                return false
            }
            return IsVariantArgumentRelated(sourceElement, targetElement, nominalOnly, allowPlatformNilCheck: true)
        }

        /// Issue #3505: true when [`from`](paramref) implicitly converts to
        /// [`to`](paramref) AND both ends are reference-like — the only
        /// variance a directly-created delegate can honor. Boxing, numeric
        /// widening, and nullable lifts ride the general implicit lattice but
        /// require a real coercion at the boundary, which neither CLR delegate
        /// variance nor a target-typed `ldftn`+`newobj` binding can
        /// perform. Reference nullability and platform wrappers are ignored only
        /// when deciding whether each slot is reference-like; the annotated types
        /// still drive conversion classification so nullable-to-non-nullable stays
        /// rejected. Issue #5536: the slot must also keep the same reference
        /// ((cref:ProvesNominalReference)), so a channel reader projection is not a
        /// variant slot.
        /// @param from The value-producing side of the slot.
        /// @param to The value-consuming side of the slot.
        /// @returns `true` for a strict implicit reference conversion.
        internal func IsImplicitReferenceVariantSlot(from TypeSymbol?, to TypeSymbol?) bool {
            if from == nil || to == nil {
                return false
            }
            let referenceFrom TypeSymbol? = UnwrapPlatformAndNullable(UnwrapReferenceNullable(from))
            let referenceTo TypeSymbol? = UnwrapPlatformAndNullable(UnwrapReferenceNullable(to))
            if from == TypeSymbol.Void ||
                to == TypeSymbol.Void ||
                referenceFrom == nil ||
                referenceTo == nil ||
                !IsReferenceLikeTarget(referenceFrom) ||
                !IsReferenceLikeTarget(referenceTo) {
                return false
            }
            let conversion = ClassifyCore(from, to, allowStructuralProjection: false, areReferences: true)
            return conversion.Exists &&
                conversion.IsImplicit &&
                !conversion.IsStructuralProjection &&
                ProvesNominalReference(referenceFrom, referenceTo)
        }

        // The non-recursive reference-shape guard of (cref:IsImplicitReferenceVariantSlot).
        private func IsReferenceLikeSlot(type TypeSymbol) bool {
            let reference TypeSymbol? = UnwrapPlatformAndNullable(UnwrapReferenceNullable(type))
            return type != TypeSymbol.Void && reference != nil && IsReferenceLikeTarget(reference)
        }

        internal func IsRepresentationPreservingImplicit(source TypeSymbol, target TypeSymbol) bool {
            let areReferences = IsReferenceLikeTarget(source) && IsReferenceLikeTarget(target)
            let conversion = ClassifyCore(source, target, allowStructuralProjection: true, areReferences: areReferences)
            if conversion.IsIdentity {
                return true
            }
            if !conversion.Exists ||
                !conversion.IsImplicit ||
                conversion.IsStructuralProjection ||
                conversion.RequiresPlatformNilCheck ||
                !areReferences {
                return false
            }
            return ProvesNominalReference(source, target)
        }

        /// Checks whether a predefined conversion preserves a known null payload.
        internal func PreservesNull(source TypeSymbol, target TypeSymbol) bool {
            let sourceNullable = ConversionMetadataHelpers.IsValueTypeNullable(source)
            let targetNullable = ConversionMetadataHelpers.IsValueTypeNullable(target)
            let sourceReference = source.StripReferenceNullability(deep: false)
            let targetReference = target.StripReferenceNullability(deep: false)
            if source == TypeSymbol.Null {
                return targetNullable || IsNullDefault(targetReference)
            }
            if IsRepresentationPreservingImplicit(sourceReference, targetReference) ||
                HasCheckedReferenceConversion(sourceReference, targetReference) {
                return true
            }
            let conversion = ClassifyNonStructural(source, target)
            if !conversion.Exists || conversion.IsStructuralProjection {
                return false
            }
            if targetNullable {
                return sourceNullable || HasExplicitUnboxingConversion(source, target)
            }
            return sourceNullable && conversion.IsImplicit && IsReferenceLikeTarget(targetReference)
        }

        internal func IsNullDefault(type TypeSymbol) bool -> if type.TryGetStatedNullableUnderlying(
            out var underlying
        ) {
            type.IsValueTypeNullable || IsNullDefaultReference(underlying)
        } else {
            IsNullDefaultReference(type)
        }

        private func IsNullDefaultReference(type TypeSymbol) bool -> if PlatformTypeSymbol.StripTopLevel(
            type
        ) is TypeParameterSymbol parameter {
            parameter.HasReferenceTypeConstraint && !parameter.HasValueTypeConstraint
        } else {
            Binder.IsReferenceTypeForConstraint(type)
        }

        /// Issue #5536: decides whether a function value converts to a function or delegate target without a new body.
        /// A function literal binds its body to the target, so only a literal can convert a result or parameter value.
        /// A function value or method group keeps its delegate: emission reuses the delegate
        /// ((cref:ReusesFunctionValueDelegate)) or binds its method to the target delegate. Both need each parameter
        /// and the result to keep its reference, as CLR delegate compatibility does (ADR-0108).
        /// @param source The type of the function value or method group.
        /// @param target The conversion target.
        /// @returns `false` only when [`source`](paramref) is a function type, [`target`](paramref) is a function or
        /// delegate shape, and a parameter or the result needs a value conversion.
        internal func KeepsFunctionValueDelegate(source TypeSymbol, target TypeSymbol) bool {
            let sourceFunction = source.StripToBareShape() as FunctionTypeSymbol
            if sourceFunction == nil || ReusesFunctionValueDelegate(source, target) {
                return true
            }
            // A named or imported delegate binds the method of the value again, so its Invoke shape is the target.
            if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target.StripToBareShape(), out var targetFunction) {
                return true
            }
            return KeepsFunctionSlotReferences(sourceFunction, targetFunction)
        }

        /// Issue #5536: decides whether an explicit checked reference conversion of a function value is valid.
        /// `castclass` keeps the delegate and throws (cref:InvalidCastException) when the delegate is not
        /// already a [`target`](paramref) reference. So a function or delegate target must be able to widen
        /// back to the source by (cref:ReusesFunctionValueDelegate), as for `() -> Animal` to `() -> Dog`.
        /// A cast that needs a new body, such as `() -> int32` to `() -> int64`, is not a checked conversion.
        /// @param source The type of the function value.
        /// @param target The cast target.
        /// @returns `false` only for a function value cast to a function or delegate shape that no delegate of
        /// the source can already be.
        internal func ChecksFunctionValueDelegate(source TypeSymbol, target TypeSymbol) bool {
            let bareSource = source.StripToBareShape()
            let bareTarget = target.StripToBareShape()
            if !(bareSource is FunctionTypeSymbol) ||
                !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(bareTarget, out _) {
                return true
            }
            return ReusesFunctionValueDelegate(bareTarget, bareSource)
        }

        /// Issue #5536: decides whether a function value is already a valid reference of [`target`](paramref).
        /// This is the nominal proof of (cref:IsRepresentationPreservingImplicit), or the natural `Func`/`Action`
        /// variance between two arrow function types. The variance check compares each slot with its reference
        /// nullability erased, because a nullable annotation has no runtime representation.
        /// @param source The type of the function value.
        /// @param target The conversion target.
        /// @returns `true` when emission can use the value without IL.
        internal func ReusesFunctionValueDelegate(source TypeSymbol, target TypeSymbol) bool {
            if IsRepresentationPreservingImplicit(source, target) {
                return true
            }
            let sourceFunction = source.StripToBareShape() as FunctionTypeSymbol
            let targetFunction = target.StripToBareShape() as FunctionTypeSymbol
            if sourceFunction == nil ||
                targetFunction == nil ||
                !TryGetNaturalDelegateShape(sourceFunction, out var sourceDelegate, out _) ||
                !TryGetNaturalDelegateShape(targetFunction, out var targetDelegate, out _) ||
                !ClrTypeUtilities.AreSame(sourceDelegate, targetDelegate) {
                return false
            }
            // Only the generic `Func`/`Action` definitions declare variance; other natural shapes need equal slots.
            let definition = sourceDelegate?.FullName ?? string.Empty
            let variant = sourceDelegate?.IsGenericTypeDefinition == true &&
                (
                    definition.StartsWith("System.Func`", StringComparison.Ordinal) ||
                        definition.StartsWith("System.Action`", StringComparison.Ordinal)
                )
            return KeepsFunctionSlotReferences(sourceFunction, targetFunction, allowVariance: variant)
        }

        /// Relates each slot of two function shapes as CLR delegate compatibility does. A parameter of
        /// [`target`](paramref) flows into [`source`](paramref), and the result flows out.
        /// @param source The function shape that produces the delegate.
        /// @param target The function or Invoke shape that the delegate must satisfy.
        /// @param allowVariance When `false`, each slot must have the same runtime type.
        /// @returns `true` when each slot has the same runtime type or a nominal reference conversion.
        internal func KeepsFunctionSlotReferences(
            source FunctionTypeSymbol,
            target FunctionTypeSymbol,
            allowVariance bool = true
        ) bool {
            if source.Arity != target.Arity {
                return false
            }
            for var i = 0; i < source.Arity; i++ {
                if !KeepsSlotReference(target.ParameterTypes[i], source.ParameterTypes[i], allowVariance) {
                    return false
                }
            }
            return KeepsSlotReference(source.ReturnType, target.ReturnType, allowVariance)
        }

        private func KeepsSlotReference(producer TypeSymbol, consumer TypeSymbol, allowVariance bool) bool {
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                producer.StripToBareShape(),
                consumer.StripToBareShape()
            ) {
                return true
            }
            // The caller classified the annotated pair; the slot proof is about representation only.
            return allowVariance &&
                IsRepresentationPreservingImplicit(producer.StripToBareShape(), consumer.StripToBareShape())
        }

        /// Proves that an implicit conversion keeps the same reference: a nominal base, interface, array, delegate or
        /// variant relation, not a conversion that constructs or selects another reference. It does not classify the
        /// pair; callers classify once, and nested arguments recurse only through this proof, so each pair is proven once.
        /// @param source The source type.
        /// @param target The target type.
        /// @returns `true` when the target view is the same reference.
        internal func ProvesNominalReference(source TypeSymbol, target TypeSymbol) bool {
            let sourceShape = source.StripToBareShape()
            let targetShape = target.StripToBareShape()
            let needsSymbolicProof = NeedsSymbolicNominalProof(sourceShape) || NeedsSymbolicNominalProof(targetShape)
            if !IsReferenceLikeTarget(sourceShape) || !IsReferenceLikeTarget(targetShape) {
                return false
            }
            if OneDimensionalArrayElement(sourceShape) is {} element &&
                IsInterfaceLikeType(targetShape) &&
                IsConstructedImportedReferenceTarget(targetShape) {
                return ArrayElementConvertsToInterfaceSymbolically(element, targetShape, nominalOnly: true)
            }
            // The caller classified the contracts, so one runtime type is the same reference (#5544).
            // Reference annotations have no runtime type, also inside a tuple argument. A `Nullable<V>` stays distinct.
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceShape, targetShape) ||
                (!needsSymbolicProof && AreTypeArgumentsEquivalent(sourceShape, targetShape)) {
                return true
            }
            if ConversionMetadataHelpers.IsObjectType(targetShape) {
                return true
            }
            if sourceShape is StructSymbol sourceClass && sourceClass.IsClass {
                if targetShape is StructSymbol targetClass &&
                    targetClass.IsClass &&
                    DerivesFromConstructed(sourceClass, targetClass, requireIdenticalContracts: false) {
                    return true
                }
                for c in GetStructHierarchy(sourceClass) {
                    for iface in c.Interfaces {
                        if ProvesNominalReference(iface, targetShape) {
                            return true
                        }
                    }
                    for iface in c.ImplementedClrInterfaces {
                        if ProvesNominalReference(iface, targetShape) {
                            return true
                        }
                    }
                    if c.ImportedBaseType is {} importedBase && ProvesNominalReference(importedBase, targetShape) {
                        return true
                    }
                }
            }
            if sourceShape is InterfaceSymbol sourceInterface {
                for iface in sourceInterface.SelfAndAllBaseInterfaces() {
                    if targetShape is InterfaceSymbol targetInterface &&
                        (
                            iface == targetInterface ||
                                IsVarianceCompatibleInterfaceConversion(iface, targetInterface, nominalOnly: true)
                        ) {
                        return true
                    }
                    for imported in iface.BaseClrInterfaces {
                        if ProvesNominalReference(imported, targetShape) {
                            return true
                        }
                    }
                }
            }
            // A reference-constrained type parameter is represented by its argument, which derives from each declared bound.
            if sourceShape is TypeParameterSymbol typeParameter {
                for bound in[]TypeSymbol? {
                    typeParameter.ClassConstraint,
                    typeParameter.InterfaceConstraint,
                    typeParameter.ClrInterfaceConstraint
                } {
                    if bound != nil && ProvesNominalReference(bound, targetShape) {
                        return true
                    }
                }
            }
            if (sourceShape is SliceTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol) ||
                ConversionMetadataHelpers.IsAnyArrayType(sourceShape) {
                if ConversionMetadataHelpers.IsArrayBaseType(targetShape) ||
                    IsElementIndependentArrayInterface(targetShape) {
                    return true
                }
                // `[N]T` and `[]T` are the same CLR `T[]`; slice covariance stays explicit-only.
                if targetShape is SliceTypeSymbol targetSlice &&
                    OneDimensionalArrayElement(sourceShape) is {} fixedElement &&
                    AreTypeArgumentsEquivalent(fixedElement, targetSlice.ElementType) {
                    return true
                }
                // Equal-rank rectangular arrays use CLR array covariance over reference elements.
                if sourceShape is RectangularArrayTypeSymbol sourceRectangular &&
                    targetShape is RectangularArrayTypeSymbol targetRectangular &&
                    sourceRectangular.Rank == targetRectangular.Rank &&
                    IsVariantArgumentRelated(
                        sourceRectangular.ElementType,
                        targetRectangular.ElementType,
                        nominalOnly: true,
                        allowPlatformNilCheck: false
                    ) {
                    return true
                }
                if OneDimensionalArrayElement(sourceShape) is {} sourceArrayElement &&
                    OneDimensionalArrayElement(targetShape) is {} targetArrayElement &&
                    !IsRejectedFixedArrayShapeMismatch(sourceShape, targetShape) &&
                    IsVariantArgumentRelated(
                        sourceArrayElement,
                        targetArrayElement,
                        nominalOnly: true,
                        allowPlatformNilCheck: false
                    ) {
                    return true
                }
                if OneDimensionalArrayElement(sourceShape) is {} sourceElement &&
                    ArrayElementConvertsToInterfaceSymbolically(sourceElement, targetShape, nominalOnly: true) {
                    return true
                }
            }
            if sourceShape is MapTypeSymbol && IsMapInterfaceReferenceUpcast(sourceShape, targetShape) {
                return true
            }
            // Every function value and delegate is already a System.Delegate reference.
            if ConversionMetadataHelpers.IsSystemDelegateBaseType(targetShape) &&
                ConversionMetadataHelpers.IsDelegateType(sourceShape) {
                return true
            }
            // An arrow function is its natural `Func`/`Action`, so it shares that delegate's declaration-site variance.
            if (sourceShape is FunctionTypeSymbol || targetShape is FunctionTypeSymbol) &&
                TryGetNaturalDelegateShape(sourceShape, out var sourceDelegate, out var sourceDelegateArguments) &&
                TryGetNaturalDelegateShape(targetShape, out var targetDelegate, out var targetDelegateArguments) {
                return ClrTypeUtilities.AreSame(sourceDelegate, targetDelegate) &&
                    AreConstructedReferenceArgumentsCompatible(
                        sourceDelegateArguments,
                        targetDelegateArguments,
                        targetDelegate,
                        clrArgumentBoundary: false,
                        nominalOnly: true
                    )
            }
            // IEnumerable<T> derives from the non-generic IEnumerable (#3566).
            if (
                (
                    SequenceTypeSymbol.TryGetEnumerableInterfaceShape(
                        sourceShape,
                        out var enumerableDefinition,
                        out _
                    ) &&
                        enumerableDefinition?.FullName == "System.Collections.Generic.IEnumerable`1"
                ) ||
                    (
                        ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                            sourceShape,
                            out var metaEnumDef,
                            out _
                        ) &&
                            ConversionMetadataHelpers.IsCoreLibrarySymbol(metaEnumDef) &&
                            metaEnumDef.FullName == "System.Collections.Generic.IEnumerable`1"
                    )
            ) &&
                ConversionMetadataHelpers.IsNonGenericIEnumerable(targetShape) {
                return true
            }
            if (
                sourceShape is ImportedTypeSymbol ||
                    TryGetConstructedGenericShape(sourceShape, out _, out _) ||
                    ConversionMetadataHelpers.IsHandleBackedType(sourceShape)
            ) &&
                (
                    TryGetConstructedGenericShape(targetShape, out _, out _) ||
                        ConversionMetadataHelpers.TryGetMetadataConstructedShape(targetShape, out _, out _)
                ) {
                return TryClassifyConstructedImportedReferenceConversion(sourceShape, targetShape, nominalOnly: true)
            }
            // A nongeneric base or interface is independent of the source type arguments.
            if needsSymbolicProof &&
                !NeedsSymbolicNominalProof(targetShape) &&
                MetadataTypeSymbolQueries.TryGetReflectionType(targetShape, nil, out var fixedTarget) &&
                !fixedTarget.IsGenericType &&
                !fixedTarget.IsArray {
                if TryGetConstructedGenericShape(sourceShape, out var declaredOpen, out _) {
                    return ClrTypeUtilities.IsAssignableByName(fixedTarget, declaredOpen)
                }
                if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                    sourceShape,
                    out var declaredMetadata,
                    out _
                ) &&
                    MetadataTypeSymbolQueries.TryGetReflectionType(declaredMetadata, nil, out var metadataOpen) {
                    return ClrTypeUtilities.IsAssignableByName(fixedTarget, metadataOpen)
                }
            }
            if ConversionMetadataHelpers.IsHandleBackedType(sourceShape) ||
                ConversionMetadataHelpers.IsHandleBackedType(targetShape) {
                return ConversionMetadataHelpers.IsMetadataAssignableTo(sourceShape, targetShape)
            }
            // A nongeneric target cannot depend on erased source arguments.
            let targetIsNonGeneric = !NeedsSymbolicNominalProof(targetShape) &&
                OneDimensionalArrayElement(targetShape) == nil &&
                targetShape is not RectangularArrayTypeSymbol &&
                ConversionMetadataHelpers.GetElementPositions(targetShape).IsDefaultOrEmpty
            return if (!needsSymbolicProof || targetIsNonGeneric) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(sourceShape, out var sourceClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(targetShape, out var targetClr) {
                ClrTypeUtilities.IsAssignableByName(targetClr, sourceClr)
            } else {
                false
            }
        }

        internal func NeedsSymbolicNominalProof(type TypeSymbol) bool ->
        TypeSymbol.ContainsTypeParameter(type) || TypeSymbol.ContainsSameCompilationUserType(type)

        internal func ShareImportedGenericDefinition(source TypeSymbol, target TypeSymbol) bool {
            let source = source.StripToBareShape()
            let target = target.StripToBareShape()
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(source, out var sourceMetadata, out _) {
                if ConversionMetadataHelpers.TryGetMetadataConstructedShape(target, out var targetMetadata, out _) {
                    return MetadataTypeSymbolQueries.AreSameDefinition(sourceMetadata, targetMetadata)
                }
                return TryGetConstructedGenericShape(target, out var targetOpen, out _) &&
                    MetadataTypeSymbolQueries.AreSameDefinition(sourceMetadata, targetOpen)
            }
            if !TryGetConstructedGenericShape(source, out var sourceOpen, out _) {
                return false
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(target, out var metadata, out _) {
                return MetadataTypeSymbolQueries.AreSameDefinition(metadata, sourceOpen)
            }
            return TryGetConstructedGenericShape(target, out var legacyOpen, out _) &&
                ClrTypeUtilities.AreSame(sourceOpen, legacyOpen)
        }

        private func ProvesSymbolicTupleElementConversions(source TypeSymbol, target TypeSymbol) bool {
            if !TupleTypeSymbol.TryGetTupleShape(source, out var sourceElements) ||
                !TupleTypeSymbol.TryGetTupleShape(target, out var targetElements) {
                return true
            }
            if sourceElements.Length != targetElements.Length {
                return false
            }
            for var i = 0; i < sourceElements.Length; i++ {
                let from = sourceElements[i]
                let to = targetElements[i]
                if !(NeedsSymbolicNominalProof(from) || NeedsSymbolicNominalProof(to)) {
                    continue
                }
                if IsReferenceLikeTarget(from.StripToBareShape()) &&
                    IsReferenceLikeTarget(to.StripToBareShape()) &&
                    !ProvesNominalReference(from, to) &&
                    !(
                        TryClassifyChannelConversion(
                            from.StripTopLevelReferenceNullability(),
                            to.StripTopLevelReferenceNullability(),
                            out var channelConversion
                        ) &&
                            channelConversion.IsImplicit
                    ) {
                    return false
                }
                if !ProvesSymbolicTupleElementConversions(from, to) {
                    return false
                }
            }
            return true
        }

        /// Relates one variant position. Classification checks the argument once; the nominal proof alone then
        /// rejects conversions that construct or select another reference, such as channel getter projections (#5518).
        /// With [`nominalOnly`](paramref), the caller has already classified the enclosing pair, so only the proof
        /// recurses.
        private func IsVariantArgumentRelated(
            source TypeSymbol,
            target TypeSymbol,
            nominalOnly bool,
            allowPlatformNilCheck bool
        ) bool {
            if !nominalOnly {
                return IsVarianceArgumentCompatible(source, target, allowPlatformNilCheck)
            }
            return IsReferenceTypeArgument(source) &&
                IsReferenceTypeArgument(target) &&
                ProvesNominalReference(source, target)
        }

        /// The delegate definition and arguments of an arrow function's natural `Func`/`Action` (the CLR shape
        /// (cref:FunctionTypeSymbol) builds), or of a constructed delegate.
        /// @param type The function or delegate type.
        /// @param definition The open (or non-generic) delegate definition.
        /// @param arguments The parameters followed by a non-void result.
        /// @returns `true` when the type has such a shape.
        private func TryGetNaturalDelegateShape(
            type TypeSymbol,
            @NotNullWhen(true) out definition Type?,
            out arguments ImmutableArray[TypeSymbol]
        ) bool {
            if type is not FunctionTypeSymbol function {
                return TryGetConstructedGenericShape(type, out definition, out arguments)
            }
            let isVoid = FunctionTypeSymbol.IsVoidReturn(function.ReturnType)
            if !isVoid && (function.ReturnType is ByRefTypeSymbol or PointerTypeSymbol) {
                definition = nil
                arguments = ImmutableArray[TypeSymbol].Empty
                return false
            }
            for var i = 0; i < function.Arity; i++ {
                if function.ParameterTypes[i] is ByRefTypeSymbol or PointerTypeSymbol {
                    definition = nil
                    arguments = ImmutableArray[TypeSymbol].Empty
                    return false
                }
            }
            // Source slots have no CLR type yet; the definition depends only on the arity and on a void result.
            let erased = ImmutableArray.CreateBuilder[TypeSymbol](function.Arity)
            for var i = 0; i < function.Arity; i++ {
                erased.Add(TypeSymbol.Object)
            }
            let erasedFn = FunctionTypeSymbol.Get(
                erased.MoveToImmutable(),
                if isVoid { TypeSymbol.Void } else { TypeSymbol.Object }
            )
            let natural Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(function, out var fnClr) {
                fnClr
            } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(erasedFn, out var erasedClr) {
                erasedClr
            } else {
                nil
            }
            definition = if natural is {IsGenericType: true} generic {
                generic.GetGenericTypeDefinition()
            } else {
                natural
            }
            arguments = if isVoid { function.ParameterTypes } else { function.ParameterTypes.Add(function.ReturnType) }
            return definition != nil
        }

        /// True when [`type`](paramref) is a reference-capable type for
        /// conversion purposes — a G# interface, a G# `class` (as opposed to
        /// a value-kind `struct`), a reference-constrained type parameter, or
        /// any other CLR-backed reference type (e.g. `object`, an imported
        /// class). Shared by (cref:Classify) (to admit an implicit
        /// `nil ->` conversion for issue #2354's follow-up — a
        /// non-nullable reference-capable type is always nullable at the CLR
        /// level, unlike a genuine value type which still requires an explicit
        /// `T?`) and by `MethodBodyEmitter.EmitConversion` (so emission
        /// recognizes exactly the same set of targets as an `ldnull` no-op,
        /// instead of re-deriving its own narrower subset).
        /// @param type The candidate type.
        /// @returns `true` when [`type`](paramref) is reference-capable.
        internal func IsReferenceLikeTarget(type TypeSymbol) bool {
            if type is InterfaceSymbol {
                return true
            }
            if type is StructSymbol && type.IsClass == true {
                return true
            }
            // Slices/fixed arrays are CLR array references even while a
            // same-compilation element leaves their ClrType unavailable.
            if type is SliceTypeSymbol || type is ArrayTypeSymbol || type is RectangularArrayTypeSymbol {
                return true
            }
            // Issue #3985 / ADR-0174 D2: a channel is a CLR class in every
            // direction — `Chan<T>`/`Channel<T>` and the `ChannelReader<T>` /
            // `ChannelWriter<T>` views are all reference types — but
            // `ChannelTypeSymbol.MakeClrType` returns null the moment the element
            // has no CLR backing (a type parameter, or a same-compilation user
            // type), so the `ClrType` fallback below reported `chan[T]` as NOT
            // reference-like. That is the identical hole this arm's slice/array
            // neighbour closes for `[]T`, and the delegate/function arm below
            // closes for a named delegate. The consequence was an asymmetry with
            // no defensible reading: a `chan[int32]?` argument reached a
            // non-nullable imported `Channel[int32]` parameter as an
            // explicit reference conversion that drops the annotation (the #1627
            // arm, via `HasCheckedReferenceConversion`), exactly as a `string?`
            // reaches a `string` parameter, while the SAME call with an open
            // element fell through every arm to `Conversion.None` and reported
            // GS0155 — so `chan[T]?` and `chan[int32]?` disagreed purely on
            // whether the element happened to be CLR-backed. Recognising the
            // channel here restores one answer for both spellings; the Kotlin-model
            // null-safety rules are untouched, because the #1627 arm still
            // requires an EXPLICIT conversion and a G#-declared parameter still
            // reports GS0154.
            if type is ChannelTypeSymbol {
                return true
            }
            // Issue #3997, the same drift as the two arms above: a
            // `map[K, V]` IS a `Dictionary<K, V>`, a
            // `sequence[T]` IS an `IEnumerable<T>` and an `async sequence[T]` IS
            // an `IAsyncEnumerable<T>` — a class and two interfaces, reference
            // types in every instantiation. Each one's `MakeClrType` returns null
            // the moment a key/value/element has no CLR backing (a type
            // parameter, or a same-compilation user type), so the `ClrType`
            // fallback below answered `true` for the CLOSED spelling and `false`
            // for the OPEN one — the identical hole the slice/array arm above
            // closes for `[]T` and the channel arm closes for `chan[T]`. The
            // consequence, measured on the parent commit, was that
            // `takes[K, V](m)` with an `m (map[K, V])?` compiled with no
            // diagnostic at all while its closed sibling correctly reported
            // GS0154: the Kotlin-model null-safety gate in
            // `OverloadResolver.CallBinding` bottoms out here (via
            // `IsNullableReferenceGateRejected`), and a shape it does not
            // recognise as a reference is a shape it declines to gate.
            //
            // `AsyncSequenceTypeSymbol` is a THIRD kind the issue did not name;
            // it is included because it fails and succeeds for exactly the same
            // reason as its synchronous sibling. `TupleTypeSymbol` and
            // `FunctionPointerTypeSymbol` are deliberately NOT here — a tuple is
            // a `System.ValueTuple<…>` and a function pointer is a value type, so
            // the `ClrType` fallback's `IsValueType` answer is already the right
            // one for both spellings.
            if type is MapTypeSymbol || type is SequenceTypeSymbol || type is AsyncSequenceTypeSymbol {
                return true
            }
            // Issue #2841: a user-declared named delegate (ADR-0059 / issue #255) is
            // emitted as a sealed class deriving from `System.MulticastDelegate`, so
            // it is unconditionally a reference type. Like `StructSymbol`/
            // `InterfaceSymbol` above it carries NO `ClrType` at bind time (its
            // TypeDef only exists after emit), so the CLR-backing fallback below
            // cannot recognise it. Without this arm the `T -> U?` reference-wrap arm
            // (issue #1121) never ran for a `D?` target, and every delegate
            // conversion path downstream tested the still-wrapped
            // `NullableTypeSymbol`, so a lambda bound fine against `D` but not `D?`.
            //
            // Issue #2840: a structural function type `(P…) -> R` is likewise always
            // a reference type — it materialises as a delegate instance. Its
            // `ClrType` is only available when EVERY type in its signature is
            // CLR-backed, so a single source-declared class anywhere in the
            // parameter or return list (e.g. `(Src) -> void`) leaves it null and the
            // fallback below reported it as non-reference. That silently disabled
            // the `T? -> U?` reference arm, so `((Src) -> void)?` would not convert
            // to `Action[Src]?` even though the bare, non-nullable conversion was
            // fine.
            if type is DelegateTypeSymbol || type is FunctionTypeSymbol {
                return true
            }
            // Issue #2188: a reference-constrained type parameter (`[T class …]`,
            // i.e. `HasReferenceTypeConstraint`, or a class-base constraint such as
            // `[T Box]`) is PROVABLY a reference type. It therefore participates in
            // the reference-conversion arms exactly like any other reference type:
            // `T -> object`/`T? -> object?`, `T -> Base`/`T? -> Base?`, and
            // `T -> IFace`/`T? -> IFace?` for any interface in its constraint set.
            // The type parameter carries no `ClrType` during binding (it is an open
            // VAR/MVAR), so the CLR-backing check below cannot recognise it — this
            // arm supplies the missing classification. Unconstrained and
            // value-type-constrained parameters are intentionally excluded (their
            // `T?` erases to `Nullable<T>`, a value type), so they keep their
            // value-type conversion rules.
            if IsReferenceConstrainedTypeParameter(type) {
                return true
            }
            // Imported / CLR-backed types are reference-like when the CLR backing
            // is a class or interface (not a value type, pointer, or by-ref). User
            // value structs carry a null ClrType during binding and fall through.
            return ConversionMetadataHelpers.IsImportedReferenceBacking(type)
        }

        /// Returns whether `to(fromValue)` is a checked CLR <em>unboxing</em>
        /// cast — the value-type mirror of
        /// (cref:HasCheckedReferenceConversion). Issue #3684 (family F8):
        /// the conversion-call spelling `T(expr)` over a value-typed `T`
        /// (e.g. `ImmutableArray[P](method.Invoke(…))`, the G# form of a C#
        /// `(ImmutableArray<P>)` cast) needs this alongside the
        /// reference case, because the constructor-overload fallback in
        /// `ExpressionBinder` can only offer a conversion it can name.
        /// @param from Static source type.
        /// @param to Requested target type.
        /// @returns `true` for an explicit checked unboxing conversion.
        internal func HasCheckedUnboxingConversion(
            from TypeSymbol?,
            to TypeSymbol?
        ) bool -> HasExplicitUnboxingConversion(from, to) ||
            HasExplicitNullableValueUnwrap(from, to)

        internal func HasExplicitNullableValueUnwrap(from TypeSymbol?, to TypeSymbol?) bool -> from != nil &&
            from.TryGetValueNullableUnderlying(out var sourceUnderlying) &&
            to != nil &&
            !to.IsStatedNullable &&
            !IsReferenceLikeTarget(to) &&
            ClassifyNonStructural(sourceUnderlying, to).Exists

        internal func HasCheckedReferenceConversion(from TypeSymbol?, to TypeSymbol?) bool {
            let rawFrom = from
            let rawTo = to
            var from = from
            var to = to
            if from != nil && to != nil && !HaveCompatibleOptionalContracts(from, to) {
                return false
            }
            if from != nil && to != nil {
                let arrayOverlap = ClassifyCheckedArrayInterfaceOverlap(from, to) ??
                    ClassifyCheckedArrayInterfaceOverlap(to, from)
                if arrayOverlap is {} overlap {
                    return overlap
                }
            }
            let removesReferenceNullability = from != nil &&
                from.TryGetStatedNullableUnderlying(out var nullableFromUnderlying) &&
                IsReferenceLikeTarget(nullableFromUnderlying) &&
                to?.IsStatedNullable != true
            from = UnwrapReferenceNullable(from)
            to = UnwrapReferenceNullable(to)
            if from == nil || to == nil || !IsReferenceLikeTarget(from) || !IsReferenceLikeTarget(to) {
                return false
            }
            let contractFrom = UnwrapPlatformAndNullable(rawFrom)
            let contractTo = UnwrapPlatformAndNullable(rawTo)
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(from, to) {
                if !removesReferenceNullability {
                    return false
                }
                return contractFrom != nil &&
                    contractTo != nil &&
                    HaveIdenticalTypeArgumentContracts(contractFrom, contractTo)
            }
            // Slice covariance must be explicitly spelled, including when either
            // array reference is nullable. Reuse the same element relationship as
            // the bare-array cast; lifting it preserves nil and reference identity.
            if IsCovariantArrayUpcast(from, to) {
                return true
            }
            // Issue #3843 / #6419: the UPCAST direction of the same checked reference
            // conversion, reached only when the source is reference-nullable and
            // the target is not — `cast[Node](blockOrNil)`, `cast[object](xs)`,
            // `cast[Delegate](f)`. Preserve inner nullability contracts on the
            // probe so nullable-container upcasts cannot narrow inner arguments.
            if removesReferenceNullability &&
                contractFrom != nil &&
                contractTo != nil &&
                (
                    (IsNominalReferenceShape(from) && IsNominalReferenceShape(to)) ||
                        (ProvesNominalReference(from, to) && !IsDelegateToDelegatePair(contractFrom, contractTo))
                ) &&
                ClassifyCore(
                    contractFrom,
                    contractTo,
                    allowStructuralProjection: false,
                    allowExplicitReference: false,
                    areReferences: true
                ).IsImplicit {
                return true
            }
            // Issue #4321: reject checked casts (both downcasts and upcasts) whose
            // visible generic or array inner nullability contract is incompatible
            // (`IEnumerable[string?]` -> `List[string]`, `IEnumerable[object?]` ->
            // `List[string]` / `IEnumerable[string]`, `List[string?]` -> `IEnumerable[string]`).
            if HasIncompatibleCheckedReferenceContract(contractFrom, contractTo) {
                return false
            }
            if (NeedsSymbolicNominalProof(from) || NeedsSymbolicNominalProof(to)) &&
                OneDimensionalArrayElement(from) != nil &&
                OneDimensionalArrayElement(to) != nil &&
                (ProvesNominalReference(from, to) || ProvesNominalReference(to, from)) {
                return true
            }
            // A checked downcast exists whenever the target widens back to the
            // source. Disable this same explicit-reference fallback during the
            // reverse probe so unrelated reference pairs cannot recurse forever.
            if ClassifyCore(to, from, allowStructuralProjection: false, allowExplicitReference: false).IsImplicit {
                return true
            }
            if !(RequiresSymbolicTypeArgumentIdentity(from) || RequiresSymbolicTypeArgumentIdentity(to)) {
                if (
                    ConversionMetadataHelpers.IsHandleBackedType(from) ||
                        ConversionMetadataHelpers.IsHandleBackedType(to)
                ) &&
                    !ConversionMetadataHelpers.IsValueType(from) &&
                    !ConversionMetadataHelpers.IsValueType(to) &&
                    ConversionMetadataHelpers.IsMetadataAssignableTo(to, from) {
                    return true
                }
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(from, out var fromClr) &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var toClr) &&
                    !ClrTypeUtilities.SafeIsValueType(fromClr) &&
                    !ClrTypeUtilities.SafeIsValueType(toClr) &&
                    ClrTypeUtilities.IsAssignableByName(fromClr, toClr) {
                    return true
                }
            }
            let fromInterface = IsInterfaceLikeType(from)
            let toInterface = IsInterfaceLikeType(to)
            if fromInterface && toInterface {
                return true
            }
            // CLR permits a cross-cast between an interface and an open class.
            // A sealed class is eligible only when it implements the interface,
            // which the reverse implicit-conversion probe above already proved.
            if fromInterface && IsClassLikeReferenceType(to) {
                return !IsSealedReferenceType(to)
            }
            if toInterface && IsClassLikeReferenceType(from) {
                return !IsSealedReferenceType(from)
            }
            return HasErasedCheckedReferenceOverlap(from, to)
        }

        /// An erased relationship can admit a runtime test but cannot prove an implicit conversion.
        internal func HasErasedCheckedReferenceOverlap(from TypeSymbol, to TypeSymbol) bool {
            let source = from.StripReferenceNullability(deep: false)
            let target = to.StripReferenceNullability(deep: false)
            // Erasure cannot make two invariant native carriers overlap.
            if MapTypeSymbol.TryGetMapShape(source, out _, out _) &&
                MapTypeSymbol.TryGetMapShape(target, out _, out _) {
                return false
            }
            if ChannelTypeSymbol.TryGetChannelShape(source, out var sourceElement, out _, out _) &&
                ChannelTypeSymbol.TryGetChannelShape(target, out var targetElement, out _, out _) &&
                !AreTypeArgumentsEquivalent(sourceElement, targetElement) {
                return false
            }
            if ClassifyCheckedArrayInterfaceOverlap(from, to) == true ||
                ClassifyCheckedArrayInterfaceOverlap(to, from) == true {
                return true
            }
            // A cast of a constructed covariant delegate to a nongeneric interface result
            // keeps the existing runtime test; it does not relax implicit delegate variance.
            if NeedsSymbolicNominalProof(source) &&
                IsDelegateToDelegatePair(source, target) &&
                ShareImportedGenericDefinition(source, target) &&
                CheckedOverlapPreservesNestedNullability(source, target) &&
                ConversionMetadataHelpers.GetElementPositions(target) is {Length: 1} targetSlots &&
                GetPositionVariance(target, 0) == TypeParameterVariance.Out &&
                IsInterfaceLikeType(targetSlots[0]) &&
                ConversionMetadataHelpers.GetElementPositions(targetSlots[0]).IsDefaultOrEmpty {
                return true
            }
            return source is not TypeParameterSymbol &&
                target is not TypeParameterSymbol &&
                !IsRejectedFixedArrayShapeMismatch(source, target) &&
                (
                    RequiresSymbolicTypeArgumentIdentity(source) ||
                        RequiresSymbolicTypeArgumentIdentity(target) ||
                        NeedsSymbolicNominalProof(source) ||
                        NeedsSymbolicNominalProof(target)
                ) &&
                (
                    TypeSymbol.ContainsTypeParameter(source) ||
                        TypeSymbol.ContainsTypeParameter(target) ||
                        TypeSymbol.ContainsSameCompilationUserType(source) ||
                        TypeSymbol.ContainsSameCompilationUserType(target)
                ) &&
                IsReferenceLikeTarget(source) &&
                IsReferenceLikeTarget(target) &&
                !ShareImportedGenericDefinition(source, target) &&
                (
                    !IsClassLikeReferenceType(source) ||
                        !IsClassLikeReferenceType(target) ||
                        TypeSymbol.ContainsTypeParameter(source) ||
                        TypeSymbol.ContainsTypeParameter(target)
                ) &&
                !(
                    HasIncompatibleCheckedUpcastView(source, target) ||
                        HasIncompatibleCheckedDowncastView(source, target)
                ) &&
                CheckedOverlapPreservesNestedNullability(source, target) &&
                MemberLookup.TryProjectErasedClrType(source, out var sourceClr) &&
                MemberLookup.TryProjectErasedClrType(target, out var targetClr) &&
                // An erased leaf is not a nominal type, even for a checked cast.
            (!ClrTypeUtilities.AreSame(sourceClr, typeof(object)) || ConversionMetadataHelpers.IsObjectType(source)) &&
                (
                    !ClrTypeUtilities.AreSame(targetClr, typeof(object)) ||
                        ConversionMetadataHelpers.IsObjectType(target)
                ) &&
                (
                    ClrTypeUtilities.IsAssignableByName(sourceClr, targetClr) ||
                        ClrTypeUtilities.IsAssignableByName(targetClr, sourceClr)
                )
        }

        private func CheckedOverlapPreservesNestedNullability(source TypeSymbol, target TypeSymbol) bool ->
        (!HasNestedReferenceAnnotation(source) && !HasNestedReferenceAnnotation(target)) ||
            HasUnchangedProjectedContracts(source, target) ||
            HasUnchangedProjectedContracts(target, source)

        private func HasNestedReferenceAnnotation(type TypeSymbol) bool ->
        ConversionMetadataHelpers.GetElementPositions(type).Any(TypeSymbol.ContainsReferenceNullableAnnotation)

        private func HasUnchangedProjectedContracts(source TypeSymbol, target TypeSymbol) bool {
            let views = List[ImmutableArray[TypeSymbol]]()
            let _ = TryProjectTypeArgumentsToSupertype(
                source,
                target,
                out _,
                out var targetArguments,
                includeAllPositions: true,
                acceptProjection: (projected ImmutableArray[TypeSymbol]) -> {
                    views.Add(projected)
                    return false
                }
            )
            for projected in views {
                if projected.Length != targetArguments.Length {
                    continue
                }
                var unchanged = true
                for var i = 0; i < projected.Length; i++ {
                    if !HaveIdenticalTypeArgumentContracts(projected[i], targetArguments[i]) {
                        unchanged = false
                        break
                    }
                }
                if unchanged {
                    return true
                }
            }
            return false
        }

        private func ClassifyCheckedArrayInterfaceOverlap(array TypeSymbol, iface TypeSymbol) bool? {
            if OneDimensionalArrayElement(array.StripTopLevelReferenceNullability()) is not{} arrayElement {
                return nil
            }
            let bare = iface.StripTopLevelReferenceNullability()
            let positions = ConversionMetadataHelpers.GetElementPositions(bare)
            if positions.Length != 1 ||
                !IsInterfaceLikeType(bare) ||
                !(NeedsSymbolicNominalProof(iface) || NeedsSymbolicNominalProof(array)) ||
                !ArrayElementConvertsToInterfaceSymbolically(positions[0], bare.StripToBareShape(), nominalOnly: true) {
                return nil
            }
            if !CheckedOverlapPreservesNestedNullability(array.StripReferenceNullability(deep: false), bare) {
                return false
            }
            let interfaceElement = positions[0]
            let arrayParameter = arrayElement.StripToBareShape() is TypeParameterSymbol
            let interfaceParameter = interfaceElement.StripToBareShape() is TypeParameterSymbol
            if interfaceParameter &&
                !arrayParameter &&
                !ConversionMetadataHelpers.IsObjectType(arrayElement) &&
                !ProvesNominalReference(arrayElement, interfaceElement) &&
                !ProvesNominalReference(interfaceElement, arrayElement) {
                return false
            }
            let hasCovariantElement = GetPositionVariance(bare, 0) == TypeParameterVariance.Out
            if !hasCovariantElement &&
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(arrayElement, interfaceElement) &&
                arrayElement.StripToBareShape() is not TypeParameterSymbol &&
                interfaceElement.StripToBareShape() is not TypeParameterSymbol {
                return false
            }
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(arrayElement, interfaceElement) ||
                ProvesNominalReference(arrayElement, interfaceElement) ||
                ProvesNominalReference(interfaceElement, arrayElement) ||
                CanMatchOpenRuntimeType(arrayElement, interfaceElement) {
                return true
            }
            let nestedOverlap = ClassifyCheckedArrayInterfaceOverlap(arrayElement, interfaceElement) ??
                ClassifyCheckedArrayInterfaceOverlap(interfaceElement, arrayElement)
            if nestedOverlap is {} overlap {
                return overlap
            }
            return if arrayParameter || interfaceParameter { arrayParameter != interfaceParameter } else { nil }
        }

        private func CanMatchOpenRuntimeType(source TypeSymbol, target TypeSymbol) bool {
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) {
                return true
            }
            if IsRejectedFixedArrayShapeMismatch(source, target) ||
                !(TypeSymbol.ContainsTypeParameter(source) || TypeSymbol.ContainsTypeParameter(target)) {
                return false
            }
            let source = source.StripToBareShape()
            let target = target.StripToBareShape()
            if source is TypeParameterSymbol parameter {
                return target is not TypeParameterSymbol &&
                    (!parameter.HasValueTypeConstraint || ConversionMetadataHelpers.IsValueType(target)) &&
                    (!parameter.ProvesNonUniversalReferenceConstraint || IsReferenceTypeArgument(target))
            }
            if target is TypeParameterSymbol {
                return CanMatchOpenRuntimeType(target, source)
            }
            if !TryGetIdenticalTypeArgumentPositions(
                source,
                target,
                out var sourcePositions,
                out var targetPositions
            ) ||
                sourcePositions.Length != targetPositions.Length ||
                sourcePositions.IsEmpty {
                return false
            }
            for var i = 0; i < sourcePositions.Length; i++ {
                if !CanMatchOpenRuntimeType(sourcePositions[i], targetPositions[i]) {
                    return false
                }
            }
            return true
        }

        private func IsDelegateToDelegatePair(contractFrom TypeSymbol, contractTo TypeSymbol) bool {
            let bareFrom = contractFrom.StripToBareShape()
            let bareTo = contractTo.StripToBareShape()
            let sourceIsDelegate = bareFrom is FunctionTypeSymbol ||
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(bareFrom, out _)
            let targetIsDelegate = bareTo is FunctionTypeSymbol ||
                MemberLookup.TryGetDelegateFunctionTypeFromSymbol(bareTo, out _)
            return sourceIsDelegate && targetIsDelegate
        }

        internal func HasIncompatibleCheckedReferenceContract(contractFrom TypeSymbol?, contractTo TypeSymbol?) bool {
            let from = UnwrapPlatformAndNullable(contractFrom)
            let to = UnwrapPlatformAndNullable(contractTo)
            if from == nil || to == nil || IsDelegateConformanceBoundary(from) || IsDelegateConformanceBoundary(to) {
                return false
            }
            if (NeedsSymbolicNominalProof(from) || NeedsSymbolicNominalProof(to)) &&
                !HasNestedReferenceAnnotation(from) &&
                !HasNestedReferenceAnnotation(to) &&
                from is not StructSymbol &&
                to is not StructSymbol {
                return false
            }
            if ClassifyCore(from, to, allowStructuralProjection: false, allowExplicitReference: false).IsImplicit {
                return false
            }
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(from, to) {
                return !HaveIdenticalTypeArgumentContracts(from, to)
            }
            if HasIncompatibleCheckedUpcastView(from, to) {
                return true
            }
            return HasIncompatibleCheckedDowncastView(from, to)
        }

        private func ComposeVariance(
            outer TypeParameterVariance,
            inner TypeParameterVariance
        ) TypeParameterVariance -> switch outer {
            case TypeParameterVariance.Out: inner
            case TypeParameterVariance.In: switch inner {
                case TypeParameterVariance.Out: TypeParameterVariance.In
                case TypeParameterVariance.In: TypeParameterVariance.Out
                default: TypeParameterVariance.None
            }
            default: TypeParameterVariance.None
        }

        private func IsProvenValueKind(type TypeSymbol?) bool -> type != nil &&
            NullabilityImportRule.ClassifyArgument(type) == TypeArgumentKind.Value

        private func IsReferenceAssignableIgnoringNullability(target TypeSymbol, source TypeSymbol) bool {
            let targetBare = UnwrapPlatformAndNullable(target)
            let sourceBare = UnwrapPlatformAndNullable(source)
            if targetBare == nil ||
                sourceBare == nil ||
                IsProvenValueKind(targetBare) ||
                IsProvenValueKind(sourceBare) {
                return false
            }
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(targetBare, sourceBare) {
                return true
            }
            if ConversionMetadataHelpers.IsHandleBackedType(targetBare) ||
                ConversionMetadataHelpers.IsHandleBackedType(sourceBare) {
                return ConversionMetadataHelpers.IsMetadataAssignableTo(sourceBare, targetBare)
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(targetBare, out var targetClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(sourceBare, out var sourceClr) {
                return IsClrReferenceViewAssignable(targetClr, sourceClr)
            }
            // Two references are never an enum conversion, and the bases of a class can be missing (#7415).
            return ClassifyCore(
                sourceBare,
                targetBare,
                allowStructuralProjection: false,
                allowExplicitReference: false,
                areReferences: IsReferenceLikeTarget(sourceBare) && IsReferenceLikeTarget(targetBare)
            ).IsImplicit
        }

        private func HasErasedReferenceNullabilityPosition(contract TypeSymbol) bool {
            let positions = ConversionMetadataHelpers.GetElementPositions(contract)
            if positions.IsDefaultOrEmpty {
                return false
            }
            for pos in positions {
                let bare = UnwrapPlatformAndNullable(pos)
                if bare != nil && (!IsProvenValueKind(bare) || HasErasedReferenceNullabilityPosition(bare)) {
                    return true
                }
            }
            return false
        }

        private func GetProjectedTargetPositionVariance(
            contractTo TypeSymbol,
            contractFrom TypeSymbol,
            index int32,
            defaultWhenFixed TypeParameterVariance
        ) TypeParameterVariance {
            if !IsInterfaceLikeType(contractTo) {
                return TypeParameterVariance.None
            }
            if contractTo is InterfaceSymbol toIface {
                let openTo = toIface.Definition ?? toIface
                if contractFrom is InterfaceSymbol fromIface &&
                    object.ReferenceEquals(openTo, fromIface.Definition ?? fromIface) {
                    return GetPositionVariance(contractTo, index)
                }
                let openViews = List[ImmutableArray[TypeSymbol]]()
                let _ = TryProjectTypeArgumentsToSupertype(
                    openTo,
                    contractFrom,
                    out _,
                    out _,
                    includeAllPositions: true,
                    acceptProjection: (projected ImmutableArray[TypeSymbol]) -> {
                        openViews.Add(projected)
                        return false
                    }
                )
                return CombineOpenSymbolSlotVariances(openViews, index, defaultWhenFixed)
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(contractTo, out var metaToDef, out _) &&
                ConversionMetadataHelpers.TryGetMetadataConstructedShape(contractFrom, out var metaFromDef, out _) {
                if MetadataTypeSymbolQueries.AreSameDefinition(metaToDef, metaFromDef) {
                    return GetPositionVariance(contractTo, index)
                }
                let openMetaViews = ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(
                    metaToDef,
                    metaFromDef
                )
                return CombineOpenSymbolSlotVariances(openMetaViews, index, defaultWhenFixed)
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(contractTo, out var toClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(contractFrom, out var fromClr) &&
                toClr.IsGenericType &&
                fromClr.IsGenericType {
                let openToClr = if toClr.IsGenericTypeDefinition { toClr } else { toClr.GetGenericTypeDefinition() }
                let openFromClr = if fromClr.IsGenericTypeDefinition {
                    fromClr
                } else {
                    fromClr.GetGenericTypeDefinition()
                }
                if ClrTypeUtilities.AreSame(openToClr, openFromClr) {
                    return GetPositionVariance(contractTo, index)
                }
                var sawAny = false
                var combined = TypeParameterVariance.None
                for candidate in SupertypesOf(openToClr).Prepend(openToClr) {
                    if !candidate.IsGenericType ||
                        !ClrTypeUtilities.AreSame(candidate.GetGenericTypeDefinition(), openFromClr) {
                        continue
                    }
                    let openArgs = candidate.GetGenericArguments()
                    if index < 0 || index >= openArgs.Length {
                        continue
                    }
                    let slotVar = GetOpenClrSlotTargetVariance(
                        openArgs[index],
                        TypeParameterVariance.Out,
                        defaultWhenFixed
                    )
                    if !sawAny {
                        combined = slotVar
                        sawAny = true
                    } else if combined != slotVar {
                        return TypeParameterVariance.None
                    }
                }
                if sawAny {
                    return combined
                }
            }
            return TypeParameterVariance.None
        }

        private func CombineOpenSymbolSlotVariances(
            openViews List[ImmutableArray[TypeSymbol]],
            index int32,
            defaultWhenFixed TypeParameterVariance
        ) TypeParameterVariance {
            var sawAny = false
            var combined = TypeParameterVariance.None
            for view in openViews {
                if index < 0 || index >= view.Length {
                    continue
                }
                let slotVar = GetOpenSymbolSlotTargetVariance(view[index], TypeParameterVariance.Out, defaultWhenFixed)
                if !sawAny {
                    combined = slotVar
                    sawAny = true
                } else if combined != slotVar {
                    return TypeParameterVariance.None
                }
            }
            return if sawAny { combined } else { TypeParameterVariance.None }
        }

        private func GetOpenSymbolSlotTargetVariance(
            slotType TypeSymbol,
            outerVariance TypeParameterVariance,
            defaultWhenFixed TypeParameterVariance
        ) TypeParameterVariance {
            let bare = UnwrapPlatformAndNullable(slotType) ?? slotType
            if bare is TypeParameterSymbol tp {
                return ComposeVariance(outerVariance, tp.Variance)
            }
            if !TypeSymbol.ContainsTypeParameter(bare) {
                return defaultWhenFixed
            }
            let positions = ConversionMetadataHelpers.GetElementPositions(bare)
            if positions.IsDefaultOrEmpty {
                return TypeParameterVariance.None
            }
            var sawAny = false
            var combined = TypeParameterVariance.None
            for var k = 0; k < positions.Length; k++ {
                if !TypeSymbol.ContainsTypeParameter(positions[k]) {
                    continue
                }
                let innerVar = GetOpenSymbolSlotTargetVariance(
                    positions[k],
                    ComposeVariance(outerVariance, GetPositionVariance(bare, k)),
                    defaultWhenFixed
                )
                if !sawAny {
                    combined = innerVar
                    sawAny = true
                } else if combined != innerVar {
                    return TypeParameterVariance.None
                }
            }
            return if sawAny { combined } else { defaultWhenFixed }
        }

        private func GetOpenClrSlotTargetVariance(
            slotType Type,
            outerVariance TypeParameterVariance,
            defaultWhenFixed TypeParameterVariance
        ) TypeParameterVariance {
            if slotType.IsGenericParameter {
                let attrs = slotType.GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                let paramVar = switch attrs {
                    case GenericParameterAttributes.Covariant: TypeParameterVariance.Out
                    case GenericParameterAttributes.Contravariant: TypeParameterVariance.In
                    default: TypeParameterVariance.None
                }
                return ComposeVariance(outerVariance, paramVar)
            }
            if !slotType.ContainsGenericParameters {
                return defaultWhenFixed
            }
            if slotType.IsArray {
                return TypeParameterVariance.None
            }
            if slotType.IsGenericType {
                let openDef = slotType.GetGenericTypeDefinition()
                let openParams = openDef.GetGenericArguments()
                let args = slotType.GetGenericArguments()
                let hasDeclaredVariance = openDef.IsInterface || ClrTypeUtilities.IsDelegateType(openDef)
                var sawAny = false
                var combined = TypeParameterVariance.None
                for var k = 0; k < args.Length && k < openParams.Length; k++ {
                    if !args[k].ContainsGenericParameters {
                        continue
                    }
                    let posVar = if hasDeclaredVariance {
                        let attrs = openParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                        switch attrs {
                            case GenericParameterAttributes.Covariant: TypeParameterVariance.Out
                            case GenericParameterAttributes.Contravariant: TypeParameterVariance.In
                            default: TypeParameterVariance.None
                        }
                    } else {
                        TypeParameterVariance.None
                    }
                    let innerVar = GetOpenClrSlotTargetVariance(
                        args[k],
                        ComposeVariance(outerVariance, posVar),
                        defaultWhenFixed
                    )
                    if !sawAny {
                        combined = innerVar
                        sawAny = true
                    } else if combined != innerVar {
                        return TypeParameterVariance.None
                    }
                }
                return if sawAny { combined } else { defaultWhenFixed }
            }
            return TypeParameterVariance.None
        }

        private func HasIncompatibleCheckedUpcastView(contractFrom TypeSymbol, contractTo TypeSymbol) bool {
            let views = List[ImmutableArray[TypeSymbol]]()
            let _ = TryProjectTypeArgumentsToSupertype(
                contractFrom,
                contractTo,
                out _,
                out var targetArguments,
                includeAllPositions: true,
                acceptProjection: (projected ImmutableArray[TypeSymbol]) -> {
                    views.Add(projected)
                    return false
                }
            )
            if views.Count == 0 {
                return false
            }
            var sawNullabilityConflict = false
            for projected in views {
                if projected.Length != targetArguments.Length {
                    continue
                }
                var viewCompatible = true
                var viewNullabilityConflict = false
                for var i = 0; i < projected.Length; i++ {
                    let fromArg = projected[i]
                    let toArg = targetArguments[i]
                    let relation = RelatePlatformViewArgument(contractTo, i, fromArg, toArg)
                    if relation is PlatformArgumentRelation.Same or PlatformArgumentRelation.Widening {
                        continue
                    }
                    viewCompatible = false
                    if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(fromArg, toArg) ||
                        ConversionMetadataHelpers.AreSameTypeIdentity(fromArg, toArg) {
                        viewNullabilityConflict = true
                        continue
                    }
                    let variance = GetPositionVariance(contractTo, i)
                    if variance == TypeParameterVariance.Out &&
                        IsReferenceAssignableIgnoringNullability(toArg, fromArg) {
                        viewNullabilityConflict = true
                    } else if variance == TypeParameterVariance.In &&
                        IsReferenceAssignableIgnoringNullability(fromArg, toArg) {
                        viewNullabilityConflict = true
                    }
                }
                if viewCompatible {
                    return false
                }
                sawNullabilityConflict |= viewNullabilityConflict
            }
            return sawNullabilityConflict
        }

        internal func HasIncompatibleCheckedDowncastView(
            contractFrom TypeSymbol?,
            contractTo TypeSymbol?
        ) bool -> HasIncompatibleCheckedDowncastViewCore(
            contractFrom,
            contractTo,
            TypeParameterVariance.Out,
            TypeParameterVariance.Out
        )

        private func HasIncompatibleCheckedDowncastViewCore(
            contractFrom TypeSymbol?,
            contractTo TypeSymbol?,
            sourceOuterVariance TypeParameterVariance,
            targetOuterVariance TypeParameterVariance
        ) bool {
            let contractFrom = UnwrapPlatformAndNullable(contractFrom)
            let contractTo = UnwrapPlatformAndNullable(contractTo)
            if contractFrom == nil || contractTo == nil {
                return false
            }
            if OneDimensionalArrayElement(contractFrom) is {} sourceArrayElem &&
                OneDimensionalArrayElement(contractTo) is {} targetArrayElem {
                if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(targetArrayElem, sourceArrayElem) {
                    return !HaveIdenticalTypeArgumentContracts(targetArrayElem, sourceArrayElem)
                }
                if IsReferenceAssignableIgnoringNullability(sourceArrayElem, targetArrayElem) {
                    let sourceCanBeNull = sourceArrayElem.IsStatedNullable ||
                        sourceArrayElem.ReferenceNullability == ReferenceNullabilityKind.Platform
                    let targetIsNullable = targetArrayElem.IsStatedNullable
                    if sourceCanBeNull != targetIsNullable {
                        return true
                    }
                    return HasIncompatibleCheckedDowncastViewCore(
                        UnwrapPlatformAndNullable(sourceArrayElem),
                        UnwrapPlatformAndNullable(targetArrayElem),
                        TypeParameterVariance.None,
                        TypeParameterVariance.None
                    )
                }
            }
            let views = List[ImmutableArray[TypeSymbol]]()
            let _ = TryProjectTypeArgumentsToSupertype(
                contractTo,
                contractFrom,
                out _,
                out var sourceArguments,
                includeAllPositions: true,
                acceptProjection: (projected ImmutableArray[TypeSymbol]) -> {
                    views.Add(projected)
                    return false
                }
            )
            if views.Count == 0 {
                return false
            }
            let targetHasErasedRefContract = HasErasedReferenceNullabilityPosition(contractTo)
            for projected in views {
                if projected.Length != sourceArguments.Length {
                    continue
                }
                var viewCompatible = true
                for var i = 0; i < projected.Length; i++ {
                    let sourceArg = sourceArguments[i]
                    let targetArg = projected[i]
                    let slotSourceVar = ComposeVariance(sourceOuterVariance, GetPositionVariance(contractFrom, i))
                    let slotTargetVar = if targetHasErasedRefContract {
                        ComposeVariance(
                            targetOuterVariance,
                            GetProjectedTargetPositionVariance(contractTo, contractFrom, i, slotSourceVar)
                        )
                    } else {
                        slotSourceVar
                    }
                    if HasVarianceConcealedDowncastMismatch(sourceArg, targetArg, slotSourceVar, slotTargetVar) {
                        viewCompatible = false
                        break
                    }
                }
                if viewCompatible {
                    return false
                }
            }
            return true
        }

        private func HasVarianceConcealedDowncastMismatch(
            sourceArg TypeSymbol,
            targetArg TypeSymbol,
            sourceVariance TypeParameterVariance,
            targetVariance TypeParameterVariance
        ) bool {
            let sourceBare = UnwrapPlatformAndNullable(sourceArg)
            let targetBare = UnwrapPlatformAndNullable(targetArg)
            let sourceCanBeNull = sourceArg.IsStatedNullable ||
                sourceArg.ReferenceNullability == ReferenceNullabilityKind.Platform
            let targetIsNullable = targetArg.IsStatedNullable
            let isErasedRefPosition = sourceBare != nil &&
                targetBare != nil &&
                !IsProvenValueKind(sourceBare) &&
                !IsProvenValueKind(targetBare)
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(targetArg, sourceArg) {
                if !HaveIdenticalTypeArgumentContracts(targetArg, sourceArg) {
                    return true
                }
                if isErasedRefPosition {
                    if sourceVariance == TypeParameterVariance.Out &&
                        sourceCanBeNull &&
                        targetIsNullable &&
                        targetVariance != TypeParameterVariance.Out {
                        return true
                    }
                    if sourceVariance == TypeParameterVariance.In &&
                        !sourceCanBeNull &&
                        !targetIsNullable &&
                        targetVariance != TypeParameterVariance.In {
                        return true
                    }
                }
                if sourceBare != nil && targetBare != nil {
                    let sourcePositions = sourceBare.GetElementPositions()
                    let targetPositions = targetBare.GetElementPositions()
                    if sourcePositions.Length == targetPositions.Length && !sourcePositions.IsDefaultOrEmpty {
                        for var k = 0; k < sourcePositions.Length; k++ {
                            let innerSourceVar = ComposeVariance(sourceVariance, GetPositionVariance(sourceBare, k))
                            let innerTargetVar = ComposeVariance(targetVariance, GetPositionVariance(targetBare, k))
                            if HasVarianceConcealedDowncastMismatch(
                                sourcePositions[k],
                                targetPositions[k],
                                innerSourceVar,
                                innerTargetVar
                            ) {
                                return true
                            }
                        }
                    }
                }
                return false
            }
            if sourceVariance == TypeParameterVariance.Out &&
                IsReferenceAssignableIgnoringNullability(sourceArg, targetArg) {
                if sourceCanBeNull && !targetIsNullable {
                    return true
                }
                if isErasedRefPosition && targetIsNullable && targetVariance != TypeParameterVariance.Out {
                    return true
                }
                return HasIncompatibleCheckedDowncastViewCore(sourceBare, targetBare, sourceVariance, targetVariance)
            }
            if sourceVariance == TypeParameterVariance.In &&
                IsReferenceAssignableIgnoringNullability(targetArg, sourceArg) {
                if targetIsNullable && !sourceCanBeNull {
                    return true
                }
                if isErasedRefPosition && !targetIsNullable && targetVariance != TypeParameterVariance.In {
                    return true
                }
                return HasIncompatibleCheckedDowncastViewCore(
                    targetBare,
                    sourceBare,
                    ComposeVariance(sourceVariance, TypeParameterVariance.In),
                    ComposeVariance(targetVariance, TypeParameterVariance.In)
                )
            }
            return false
        }

        private func IsRepresentationPreservingTupleWidening(
            fromElements ImmutableArray[TypeSymbol],
            toElements ImmutableArray[TypeSymbol]
        ) bool {
            if fromElements.Length != toElements.Length {
                return false
            }
            for var i = 0; i < fromElements.Length; i++ {
                let fromElement = fromElements[i]
                let toElement = toElements[i]
                if object.ReferenceEquals(fromElement, toElement) {
                    continue
                }
                if TupleTypeSymbol.TryGetTupleShape(fromElement, out var nestedFrom) &&
                    TupleTypeSymbol.TryGetTupleShape(toElement, out var nestedTo) {
                    if !IsRepresentationPreservingTupleWidening(nestedFrom, nestedTo) {
                        return false
                    }
                    continue
                }
                if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(fromElement, toElement) {
                    return false
                }
                let elementConversion = Classify(fromElement, toElement)
                if !elementConversion.IsImplicit ||
                    elementConversion.RequiresPlatformNilCheck ||
                    elementConversion.IsStructuralProjection {
                    return false
                }
            }
            return true
        }

        /// Issue #3685: reports whether a one-dimensional array/slice pair forms a
        /// CLR-covariant reference UPCAST — the source element is a reference type
        /// that converts to the target element by an implicit reference conversion
        /// (`[]DirectoryInfo` → `[]FileSystemInfo`).
        /// @remarks G# slices stay INVARIANT for IMPLICIT conversions (issue #2516): an
        /// unannounced covariant assignment is the classic
        /// (cref:ArrayTypeMismatchException) hazard, and no implicit branch
        /// consults this predicate. But the runtime representation of `[]T` is
        /// exactly a CLR `T[]` (ADR-0016), which the CLR already treats as a
        /// `B[]` for any base `B` of `T`, so the conversion cannot
        /// fail — it is a no-op reference upcast. Requiring it to be SPELLED
        /// (`cast[[]FileSystemInfo](dirs)`) keeps the hazard visible at the
        /// use site while giving migrated C# (whose array covariance is implicit)
        /// a faithful, identity-preserving target — the alternative, a projecting
        /// copy, would silently change reference identity.
        /// @param from Static source type.
        /// @param to Requested target type.
        /// @returns `true` for a covariant one-dimensional array upcast.
        internal func IsCovariantArrayUpcast(from TypeSymbol?, to TypeSymbol?) bool {
            let rawSourceElement = OneDimensionalArrayElement(from)
            let rawTargetElement = OneDimensionalArrayElement(to)
            if rawSourceElement == nil || rawTargetElement == nil {
                return false
            }
            let sourceIsNullable = rawSourceElement.IsStatedNullable
            let sourceIsPlatform = rawSourceElement.ReferenceNullability == ReferenceNullabilityKind.Platform
            let targetIsNullable = rawTargetElement.IsStatedNullable
            let targetIsPlatform = rawTargetElement.ReferenceNullability == ReferenceNullabilityKind.Platform
            if sourceIsPlatform {
                if !targetIsNullable {
                    return false
                }
            } else if targetIsPlatform {
                return false
            } else if sourceIsNullable != targetIsNullable {
                return false
            }
            let sourceElement TypeSymbol? = UnwrapPlatformAndNullable(rawSourceElement)
            let targetElement TypeSymbol? = UnwrapPlatformAndNullable(rawTargetElement)
            if sourceElement == nil ||
                targetElement == nil ||
                !IsReferenceLikeTarget(sourceElement) ||
                !IsReferenceLikeTarget(targetElement) ||
                AreTypeArgumentsEquivalent(sourceElement, targetElement) {
                return false
            }
            // A mutable array alias `cast[[]B](xs)` supports both reads (`A -> B`) and
            // CLR `stelem.ref` writes (`B -> cast[A]`): reject nested inner-nullability
            // widening or narrowing in either direction (e.g., `[]List[string]` ->
            // `cast[[]IEnumerable[string?]]`), which would allow storing `List[string?]{nil}`
            // into `[]List[string]` without triggering ArrayTypeMismatchException.
            if HasIncompatibleCheckedUpcastView(sourceElement, targetElement) ||
                HasIncompatibleCheckedDowncastView(targetElement, sourceElement) {
                return false
            }
            if NeedsSymbolicNominalProof(sourceElement) || NeedsSymbolicNominalProof(targetElement) {
                return ProvesNominalReference(sourceElement, targetElement)
            }
            // The relationship must be a genuine CLR REFERENCE widening, not merely
            // "some implicit conversion exists". When both elements are CLR-backed,
            // metadata assignability is the authority — it excludes an imported
            // `op_Implicit` between two unrelated classes, which converts values but
            // establishes no array relationship, so treating it as a no-op upcast
            // would hand out a type-unsafe array. Only when an element's `ClrType`
            // is still unavailable (a same-compilation class during binding) does
            // the symbolic probe stand in; owned reference types cannot declare
            // conversion operators (those require an owned STRUCT), so no
            // user-defined conversion can slip through that arm.
            //
            // The probe runs WITHOUT the explicit-reference fallback either way:
            // only a widening (upcast) element relationship is covariant.
            if ConversionMetadataHelpers.IsHandleBackedType(sourceElement) ||
                ConversionMetadataHelpers.IsHandleBackedType(targetElement) {
                return ConversionMetadataHelpers.IsMetadataAssignableTo(sourceElement, targetElement)
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(sourceElement, out var sourceClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(targetElement, out var targetClr) {
                return ClrTypeUtilities.IsAssignableByName(targetClr, sourceClr)
            }
            let element = ClassifyCore(
                sourceElement,
                targetElement,
                allowStructuralProjection: false,
                allowExplicitReference: false
            )
            return element.Exists && element.IsImplicit
        }

        /// Returns the element type of a one-dimensional array-like type
        /// ((cref:SliceTypeSymbol), (cref:ArrayTypeSymbol), or an
        /// imported SZ-array surfaced through metadata), or `null`
        /// when [`type`](paramref) is not one.
        /// @param type The candidate array-like type.
        /// @returns The element type, or `null`.
        internal func OneDimensionalArrayElement(type TypeSymbol?) TypeSymbol? {
            if type != nil &&
                type.TryGetNullabilityAnnotationBase(out var annotatedBase) &&
                OneDimensionalArrayElement(annotatedBase) != nil &&
                ConversionMetadataHelpers.GetElementPositions(type) is {Length: 1} positions {
                return positions[0]
            }
            // Read the symbolic element below the annotation before falling back to erased CLR storage.
            if type != nil && type.IsStatedNullable {
                let bare = type.StripReferenceNullability(deep: false)
                if !bare.IsStatedNullable {
                    return OneDimensionalArrayElement(bare)
                }
            }
            let unwrapped = ConversionMetadataHelpers.StripModifiers(type)
            return switch unwrapped {
                case slice is SliceTypeSymbol: slice.ElementType
                case array is ArrayTypeSymbol: array.ElementType
                case _ is RectangularArrayTypeSymbol: default(TypeSymbol?)
                case metaArr is MetadataArrayTypeSymbol when metaArr.IsVector: metaArr.ElementType
                case imported is ImportedTypeSymbol when MetadataTypeSymbolQueries.TryGetLegacyClrType(
                    imported,
                    out var clrArray
                ) &&
                    clrArray.IsSZArray: if !imported.TypeArguments.IsDefaultOrEmpty &&
                        imported.TypeArguments.Length == 1 {
                        imported.TypeArguments[0]
                    } else {
                        MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                            clrArray.GetElementType(),
                            openDefinition: nil,
                            ImmutableArray[TypeSymbol].Empty,
                            openMethodDefinition: nil,
                            default(ImmutableArray[TypeSymbol?]),
                            NullabilityFreeReason.TypeStructure,
                            preserveReferenceTupleIdentity: true
                        )
                    }
                default: if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var legacyArray) &&
                    legacyArray.IsSZArray {
                    MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        legacyArray.GetElementType(),
                        openDefinition: nil,
                        ImmutableArray[TypeSymbol].Empty,
                        openMethodDefinition: nil,
                        default(ImmutableArray[TypeSymbol?]),
                        NullabilityFreeReason.TypeStructure,
                        preserveReferenceTupleIdentity: true
                    )
                } else {
                    default(TypeSymbol?)
                }
            }
        }

        /// Issue #2354 follow-up: true when [`from`](paramref) and
        /// [`to`](paramref) denote the exact same (possibly self-referential,
        /// possibly open-generic) G# (cref:StructSymbol) type, even though
        /// they may be two non-reference-equal instances. This normalizes the
        /// asymmetry between an OPEN generic definition (whose
        /// (cref:StructSymbol.TypeArguments) is empty by construction —
        /// e.g. the type used for a generic class's own `this` parameter) and
        /// the SAME type spelled out explicitly with its own type parameters as
        /// arguments (e.g. a member signature written `Box[T]` inside
        /// `class Box[T]`, which binds through
        /// (cref:StructSymbol.Construct)). Both must share the same
        /// (cref:StructSymbol.Definition), and every type-argument slot
        /// (defaulting an open definition's missing arguments to its own
        /// (cref:StructSymbol.TypeParameters)) must itself convert as
        /// identity — recursing through (cref:Classify) so a nested
        /// self-reference (e.g. `Wrapper[Box[T]]`) also unwinds correctly.
        /// @param from The source struct/class type.
        /// @param to The target struct/class type.
        /// @returns `true` when both sides denote the same type.
        internal func AreSameConstructedStructIdentity(from StructSymbol?, to StructSymbol?) bool {
            if from == nil || to == nil || !object.ReferenceEquals(from.Definition, to.Definition) {
                return false
            }
            let fromArgs = GetEffectiveStructTypeArguments(from)
            let toArgs = GetEffectiveStructTypeArguments(to)
            if fromArgs.IsDefaultOrEmpty && toArgs.IsDefaultOrEmpty {
                // Non-generic struct/class: same Definition already suffices.
                return true
            }
            if fromArgs.Length != toArgs.Length {
                return false
            }
            for var i = 0; i < fromArgs.Length; i++ {
                if (fromArgs[i] == toArgs[i]) {
                    continue
                }
                let slotConversion = Classify(fromArgs[i], toArgs[i])
                if !slotConversion.Exists || !slotConversion.IsIdentity {
                    return false
                }
            }
            return true
        }

        internal func AreSameConstructedDelegateIdentity(from DelegateTypeSymbol?, to DelegateTypeSymbol?) bool {
            if from == nil || to == nil || !object.ReferenceEquals(from.Definition ?? from, to.Definition ?? to) {
                return false
            }
            let fromArgs = if !from.TypeArguments.IsDefaultOrEmpty {
                from.TypeArguments
            } else {
                (from.Definition ?? from).TypeParameters.CastArray[TypeSymbol]()
            }
            let toArgs = if !to.TypeArguments.IsDefaultOrEmpty {
                to.TypeArguments
            } else {
                (to.Definition ?? to).TypeParameters.CastArray[TypeSymbol]()
            }
            if fromArgs.IsDefaultOrEmpty && toArgs.IsDefaultOrEmpty {
                return true
            }
            if fromArgs.Length != toArgs.Length {
                return false
            }
            for var i = 0; i < fromArgs.Length; i++ {
                if fromArgs[i] == toArgs[i] {
                    continue
                }
                let slotConversion = Classify(fromArgs[i], toArgs[i])
                if !slotConversion.Exists || !slotConversion.IsIdentity {
                    return false
                }
            }
            return true
        }

        internal func GetEffectiveStructTypeArguments(s StructSymbol) ImmutableArray[TypeSymbol] {
            let def = s.Definition ?? s
            let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(def)
            let ownParams = def.DeclaredTypeParameters
            if enclosingParams.IsDefaultOrEmpty {
                return if !s.TypeArguments.IsDefaultOrEmpty {
                    s.TypeArguments
                } else {
                    ownParams.CastArray[TypeSymbol]()
                }
            }
            if s.EnclosingTypeArguments.IsDefaultOrEmpty &&
                !s.TypeArguments.IsDefaultOrEmpty &&
                s.TypeArguments.Length == enclosingParams.Length +
                ownParams.Length {
                return s.TypeArguments
            }
            let enclosingArgs = if !s.EnclosingTypeArguments.IsDefaultOrEmpty {
                s.EnclosingTypeArguments
            } else {
                enclosingParams.CastArray[TypeSymbol]()
            }
            if ownParams.IsDefaultOrEmpty {
                return enclosingArgs
            }
            let ownArgs = if !s.TypeArguments.IsDefaultOrEmpty {
                s.TypeArguments
            } else {
                ownParams.CastArray[TypeSymbol]()
            }
            return enclosingArgs.AddRange(ownArgs)
        }

        internal func GetEffectiveInterfaceTypeArguments(i InterfaceSymbol) ImmutableArray[TypeSymbol] {
            let def = i.Definition ?? i
            let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(def)
            let ownParams = def.DeclaredTypeParameters
            if enclosingParams.IsDefaultOrEmpty {
                return if !i.TypeArguments.IsDefaultOrEmpty {
                    i.TypeArguments
                } else {
                    ownParams.CastArray[TypeSymbol]()
                }
            }
            let enclosingArgs = if !i.EnclosingTypeArguments.IsDefaultOrEmpty {
                i.EnclosingTypeArguments
            } else {
                enclosingParams.CastArray[TypeSymbol]()
            }
            if ownParams.IsDefaultOrEmpty {
                return enclosingArgs
            }
            let ownArgs = if !i.TypeArguments.IsDefaultOrEmpty {
                i.TypeArguments
            } else {
                ownParams.CastArray[TypeSymbol]()
            }
            return enclosingArgs.AddRange(ownArgs)
        }

        internal func IsClassLikeReferenceType(type TypeSymbol) bool -> ConversionMetadataHelpers.IsClassType(type)

        /// Issue #4011: whether the pair is a `map[K, V]` flowing into one of
        /// the interfaces its `Dictionary<K, V>` backing implements.
        /// @remarks The emitter's counterpart to
        /// (cref:TryClassifyMapInterfaceConversion). A
        /// `Dictionary<K, V>` reference already IS every one of these
        /// interfaces at run time, so the conversion is representation-preserving
        /// and emits no IL — the same disposition the identity arm beside it takes.
        /// Exposed rather than re-derived so the two cannot drift apart.
        /// @param from The source type.
        /// @param to The target type.
        /// @returns `true` when the pair is that upcast.
        internal func IsMapInterfaceReferenceUpcast(from TypeSymbol?, to TypeSymbol?) bool -> from != nil &&
            to != nil &&
            TryClassifyMapInterfaceConversion(from, to, out _)

        internal func IsSealedReferenceType(type TypeSymbol) bool -> ConversionMetadataHelpers.IsSealedClassType(type)

        /// Issue #3843: whether [`type`](paramref) is a NOMINAL reference
        /// shape — a class or interface a CLR `castclass` can name. G#'s
        /// STRUCTURAL shapes are deliberately excluded even when they look
        /// class-like: a (cref:FunctionTypeSymbol) carries a
        /// `Func<…>`/`Action<…>` CLR backing, so
        /// (cref:IsClassLikeReferenceType) answers `true`
        /// for it, but its conversion to a named delegate is a MATERIALISATION
        /// (issue #2850) that emits `newobj` rather than a reference
        /// conversion; slices, arrays, rectangular arrays and function pointers
        /// likewise convert by element/signature rules of their own, each with a
        /// dedicated arm in (cref:ClassifyCore). Only the
        /// nullable-source WIDENING arm of
        /// (cref:HasCheckedReferenceConversion) consults this — the
        /// pre-existing identity and downcast arms are unchanged.
        /// @param type The type to test.
        /// @returns `true` for a nominal class/interface shape.
        private func IsNominalReferenceShape(type TypeSymbol?) bool -> type != nil &&
            (
                type is ChannelTypeSymbol ||
                    (
                        !(type is FunctionTypeSymbol) &&
                            !(type is FunctionPointerTypeSymbol) &&
                            !(type is SliceTypeSymbol) &&
                            !(type is ArrayTypeSymbol) &&
                            !(type is RectangularArrayTypeSymbol) &&
                            !(type is TupleTypeSymbol) &&
                            !(type is SequenceTypeSymbol) &&
                            !(type is AsyncSequenceTypeSymbol) &&
                            !(type is TypeParameterSymbol) &&
                            (IsClassLikeReferenceType(type) || IsInterfaceLikeType(type))
                    )
            )

        private func UnwrapReferenceNullable(type TypeSymbol?) TypeSymbol? {
            var current = type?.StripNullabilityAnnotation()
            while current != nil &&
                current.TryGetStatedNullableUnderlying(out var underlying) &&
                IsReferenceLikeTarget(underlying) {
                current = underlying
            }
            return current
        }

        private func IsReferenceTypeArgument(type TypeSymbol) bool ->
        ConversionMetadataHelpers.IsReferenceTypeForVariance(type)

        /// Issue #1196: determines whether a generic type parameter
        /// [`typeParam`](paramref) is implicitly convertible (identity /
        /// implicit reference conversion) to [`target`](paramref) on the
        /// strength of its declared constraints alone. Returns `true`
        /// when [`target`](paramref) is (transitively) contained in the type
        /// parameter's effective interface set, or is a (transitive) base class of
        /// its class constraint. Mirrors C# §10.2.12.
        /// @remarks Deliberately excludes `object`: the binder erases open generic
        /// parameter slots (such as the `!0` element type of
        /// `List[T].Add(!0)`) to the `object` singleton, so a
        /// `T -> object` rule here cannot be distinguished from the identity
        /// argument conversion `T -> !0` and would cause the emitter to box
        /// the argument, yielding invalid IL.
        internal func TypeParameterCanForwardTo(source TypeParameterSymbol, target TypeParameterSymbol) bool {
            let visited = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            var bound = source.TypeParameterBound
            while bound != nil && visited.Add(bound) {
                if object.ReferenceEquals(bound, target) {
                    return true
                }
                bound = bound.TypeParameterBound
            }
            return false
        }

        private func TypeParameterConvertsTo(typeParam TypeParameterSymbol, target TypeSymbol) bool {
            // `object` (and any target whose CLR type erases to `object`) is
            // excluded: an erased open generic parameter slot is represented as the
            // `object` singleton, so converting `T -> object` here is ambiguous with
            // the identity argument conversion `T -> !0` and would cause a spurious
            // box. `T -> object` needs no special-casing — it is a plain reference
            // conversion handled by the value-type/box paths in the emitter.
            if ConversionMetadataHelpers.IsObjectType(target) {
                return false
            }
            let targetIsNullable = target.IsStatedNullable ||
                target.ReferenceNullability == ReferenceNullabilityKind.Platform
            let lookupTarget = target.UnwrapAnyNullability()
            if ConversionMetadataHelpers.IsObjectType(lookupTarget) {
                return false
            }
            let satisfiesNotNull = Binder.SatisfiesNotNullConstraint(typeParam)
            // G#-declared interface bound: include the bound and all of its
            // transitive base interfaces (plus any imported CLR base interfaces).
            if typeParam.InterfaceConstraint is InterfaceSymbol gInterface &&
                (targetIsNullable || !typeParam.HasNullableInterfaceConstraint || satisfiesNotNull) {
                if gInterface == lookupTarget || Classify(gInterface, lookupTarget).IsImplicit {
                    return true
                }
                for iface in gInterface.SelfAndAllBaseInterfaces() {
                    if iface == lookupTarget ||
                        (
                            iface.TypeArguments.IsDefaultOrEmpty &&
                                !ConversionMetadataHelpers.TryGetMetadataConstructedShape(lookupTarget, out _, out _) &&
                                !(
                                    MetadataTypeSymbolQueries.TryGetLegacyClrType(
                                        lookupTarget,
                                        out var lookupTargetClr
                                    ) &&
                                        lookupTargetClr.IsGenericType
                                ) &&
                                ClrInterfaceMatches(iface, lookupTarget)
                        ) {
                        return true
                    }
                    if !iface.BaseClrInterfaces.IsDefaultOrEmpty {
                        for clrBase in iface.BaseClrInterfaces {
                            if clrBase == lookupTarget ||
                                Binder.SatisfiesClrInterfaceConstraint(clrBase, lookupTarget, typeParam) {
                                return true
                            }
                        }
                    }
                }
            }
            // Imported CLR interface bound: a `T : ISomeClrInterface` constraint.
            if typeParam.ClrInterfaceConstraint is TypeSymbol clrInterface &&
                (targetIsNullable || !clrInterface.IsStatedNullable || satisfiesNotNull) {
                let unwrappedClrInterface = if clrInterface.TryGetStatedNullableUnderlying(out var nullableClrIface) {
                    nullableClrIface
                } else {
                    clrInterface
                }
                if unwrappedClrInterface == lookupTarget ||
                    Binder.SatisfiesClrInterfaceConstraint(unwrappedClrInterface, lookupTarget, typeParam) {
                    return true
                }
            }
            if typeParam.EffectiveClassConstraint is TypeSymbol rawClassConstraint &&
                (targetIsNullable || !rawClassConstraint.IsStatedNullable || satisfiesNotNull) {
                let unwrappedClassConstraint = if rawClassConstraint.TryGetStatedNullableUnderlying(
                    out var nullableClass
                ) {
                    nullableClass
                } else {
                    rawClassConstraint
                }
                if unwrappedClassConstraint == lookupTarget {
                    return true
                }
                if MetadataTypeSymbolQueries.HasLegacyClrType(unwrappedClassConstraint) &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(lookupTarget, out var targetClr) {
                    return if targetClr.IsInterface {
                        Binder.SatisfiesClrInterfaceConstraint(unwrappedClassConstraint, lookupTarget, typeParam)
                    } else {
                        Binder.SatisfiesClassConstraint(unwrappedClassConstraint, lookupTarget)
                    }
                }
                let classConstraint = if satisfiesNotNull &&
                    rawClassConstraint.TryGetStatedNullableUnderlying(out var nc) {
                    nc
                } else {
                    rawClassConstraint
                }
                let underlyingConversion = Classify(
                    classConstraint,
                    Invariant.Required(target, "a type-parameter conversion has a target type", expression: "target")
                )
                if underlyingConversion.Exists && underlyingConversion.IsImplicit {
                    return true
                }
            }
            if IsInterfaceLikeType(lookupTarget) &&
                typeParam.TypeParameterBound is {} outer &&
                !TypeParameterCanForwardTo(outer, typeParam) &&
                TypeParameterConvertsTo(outer, target) {
                return true
            }
            // Handle-backed metadata constraints (`TypeParameterSymbol.MetadataConstraintTypes`).
            if !typeParam.MetadataConstraintTypes.IsDefaultOrEmpty &&
                ConversionMetadataHelpers.IsMetadataAssignableTo(typeParam, lookupTarget) {
                return true
            }
            return false
        }

        /// Issue #1196: matches a G#-declared interface symbol against a target that
        /// may itself be an imported CLR interface (e.g. when the interface bound's
        /// own `ClrType` is populated during a later phase).
        private func ClrInterfaceMatches(iface InterfaceSymbol, target TypeSymbol?) bool {
            if target == nil {
                return false
            }
            if ConversionMetadataHelpers.IsHandleBackedType(target) {
                return ConversionMetadataHelpers.IsMetadataAssignableTo(iface, target)
            }
            return MetadataTypeSymbolQueries.TryGetLegacyClrType(iface, out var ifaceClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) &&
                ClrTypeUtilities.IsAssignableByName(targetClr, ifaceClr)
        }

        /// Issue #1196: determines whether an imported CLR-typed constraint source is
        /// assignable to the target via the cross-context-safe by-name check.
        private func ClrAssignableTarget(source TypeSymbol?, target TypeSymbol?) bool {
            if source == target {
                return true
            }
            if source == nil || target == nil {
                return false
            }
            if ConversionMetadataHelpers.IsHandleBackedType(source) ||
                ConversionMetadataHelpers.IsHandleBackedType(target) {
                return ConversionMetadataHelpers.IsMetadataAssignableTo(source, target)
            }
            return MetadataTypeSymbolQueries.TryGetLegacyClrType(source, out var sourceClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) &&
                ClrTypeUtilities.IsAssignableByName(targetClr, sourceClr)
        }

        /// Issue #1420: determines whether two (cref:ImportedTypeSymbol)
        /// instances denote the same closed constructed generic when ONE side
        /// carries symbolic (cref:ImportedTypeSymbol.TypeArguments) (produced
        /// by substituting an extension's open generic receiver) while the OTHER is a
        /// plain CLR-backed closed generic whose arguments are described only by its
        /// (cref:TypeSymbol.ClrType). The CLR-backed side's generic arguments
        /// are normalized through (cref:TypeSymbol.FromClrType) so a BCL
        /// primitive (e.g. `System.Int32`) and the corresponding G# alias (e.g.
        /// `int32`) resolve to the SAME (cref:TypeSymbol). Requires at
        /// least one side to be symbolic so genuinely CLR-backed comparisons keep
        /// flowing through the existing (variance-aware) rules.
        private func AreConstructedGenericShapesIdentical(
            annotatedFrom TypeSymbol,
            annotatedTo TypeSymbol,
            from ImportedTypeSymbol,
            to ImportedTypeSymbol
        ) bool {
            let fromSymbolic = !from.TypeArguments.IsDefaultOrEmpty
            let toSymbolic = !to.TypeArguments.IsDefaultOrEmpty
            // Scope to the asymmetric case: the symmetric symbolic/symbolic and the
            // symmetric CLR/CLR paths are already handled above and elsewhere.
            if fromSymbolic == toSymbolic {
                return false
            }
            if !TryGetConstructedGenericShape(annotatedFrom, out var fromOpen, out var fromArgs) ||
                !TryGetConstructedGenericShape(annotatedTo, out var toOpen, out var toArgs) {
                return false
            }
            if !fromOpen.IsSameAs(toOpen) || fromArgs.Length != toArgs.Length {
                return false
            }
            for var i = 0; i < fromArgs.Length; i++ {
                if !AreTypeArgumentsEquivalent(fromArgs[i], toArgs[i]) {
                    return false
                }
            }
            return true
        }

        /// Extracts the open CLR definition and semantic arguments of an imported generic, aggregate, or native generic alias.
        /// Reuses (cref:TryGetConstructedGenericArguments) to preserve annotation-backed contracts and CLR argument slots.
        private func TryGetConstructedGenericShape(
            symbol TypeSymbol?,
            @NotNullWhen(true) out openDefinition Type?,
            out typeArguments ImmutableArray[TypeSymbol]
        ) bool {
            let shape = symbol?.StripNullabilityAnnotation()
            // #4731: aliases must use the same symbolic relation AND rejection
            // guard as their imported interface spellings, never erased CLR probes.
            if (symbol is SequenceTypeSymbol or AsyncSequenceTypeSymbol) &&
                SequenceTypeSymbol.TryGetEnumerableInterfaceShape(symbol!!, out openDefinition, out var elementType) {
                typeArguments = ImmutableArray.Create(elementType)
                return openDefinition != nil
            }
            if shape is ChannelTypeSymbol channel {
                openDefinition = ChannelTypeSymbol.OpenClrDefinition(channel.Direction)
                typeArguments = ImmutableArray.Create(channel.ElementType)
                return true
            }
            if shape is not ImportedTypeSymbol &&
                !(shape is StructSymbol structShape && MetadataTypeSymbolQueries.IsImportedAggregate(structShape)) {
                openDefinition = nil
                typeArguments = ImmutableArray[TypeSymbol].Empty
                return false
            }
            if shape is ImportedTypeSymbol imported &&
                imported.OpenDefinition != nil &&
                !imported.TypeArguments.IsDefaultOrEmpty {
                openDefinition = imported.OpenDefinition
                return TryGetConstructedGenericArguments(symbol!!, out typeArguments, out _)
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(shape, out var clr) &&
                clr.IsGenericType &&
                !clr.IsGenericTypeDefinition {
                openDefinition = clr.GetGenericTypeDefinition()
                return TryGetConstructedGenericArguments(symbol!!, out typeArguments, out _)
            }
            openDefinition = nil
            typeArguments = ImmutableArray[TypeSymbol].Empty
            return false
        }

        private func IsTupleTypeArgumentPair(from TypeSymbol, to TypeSymbol) bool ->
        TupleTypeSymbol.TryGetTupleShape(from, out _) && TupleTypeSymbol.TryGetTupleShape(to, out _)

        private func TryGetIdenticalTypeArgumentPositions(
            from TypeSymbol,
            to TypeSymbol,
            out fromPositions ImmutableArray[TypeSymbol],
            out toPositions ImmutableArray[TypeSymbol]
        ) bool {
            fromPositions = ImmutableArray[TypeSymbol].Empty
            toPositions = ImmutableArray[TypeSymbol].Empty
            // Only native tuples need logical positions; the recognizer proves the imported ValueTuple layout.
            if (from.StripToBareShape() is TupleTypeSymbol || to.StripToBareShape() is TupleTypeSymbol) &&
                IsTupleTypeArgumentPair(from, to) {
                fromPositions = ConversionMetadataHelpers.GetElementPositions(from)
                toPositions = ConversionMetadataHelpers.GetElementPositions(to)
                return true
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                UnwrapPlatformAndNullable(from),
                out var metaFromDef,
                out var metaFromArgs
            ) &&
                ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                    UnwrapPlatformAndNullable(to),
                    out var metaToDef,
                    out var metaToArgs
                ) {
                fromPositions = metaFromArgs
                toPositions = metaToArgs
                return MetadataTypeSymbolQueries.AreSameDefinition(metaFromDef, metaToDef)
            }
            // Imported generic contracts retain annotated physical slots, including TRest.
            let fromGeneric = TryGetConstructedGenericShape(
                UnwrapPlatformAndNullable(from),
                out var fromOpen,
                out fromPositions
            )
            let toGeneric = TryGetConstructedGenericShape(
                UnwrapPlatformAndNullable(to),
                out var toOpen,
                out toPositions
            )
            if fromGeneric && toGeneric {
                return ClrTypeUtilities.AreSame(fromOpen, toOpen)
            }
            if !HaveSameTypeArgumentDefinition(from, to) {
                return false
            }
            if !fromGeneric {
                fromPositions = ConversionMetadataHelpers.GetElementPositions(from)
            }
            if !toGeneric {
                toPositions = ConversionMetadataHelpers.GetElementPositions(to)
            }
            return true
        }

        private func HaveSameTypeArgumentDefinition(from TypeSymbol, to TypeSymbol) bool {
            let a = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(from.StripToBareShape()) ??
                from.StripToBareShape()
            let b = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(to.StripToBareShape()) ?? to.StripToBareShape()
            if a is SliceTypeSymbol && b is SliceTypeSymbol {
                return true
            }
            if a is ArrayTypeSymbol arrayA && b is ArrayTypeSymbol arrayB {
                return arrayA.Length == arrayB.Length
            }
            if (a is SliceTypeSymbol && ConversionMetadataHelpers.IsSzArrayType(b) && b is not ArrayTypeSymbol) ||
                (b is SliceTypeSymbol && ConversionMetadataHelpers.IsSzArrayType(a) && a is not ArrayTypeSymbol) {
                return true
            }
            if a is MetadataArrayTypeSymbol metaArrA && b is MetadataArrayTypeSymbol metaArrB {
                return metaArrA.IsVector == metaArrB.IsVector
            }
            if (
                a is ArrayTypeSymbol &&
                    (
                        (b is MetadataArrayTypeSymbol metaB && metaB.IsVector) ||
                            (
                                b is ImportedTypeSymbol impB &&
                                    impB.TypeArguments.IsDefaultOrEmpty &&
                                    ConversionMetadataHelpers.IsSzArrayType(impB)
                            )
                    )
            ) ||
                (
                    b is ArrayTypeSymbol &&
                        (
                            (a is MetadataArrayTypeSymbol metaA && metaA.IsVector) ||
                                (
                                    a is ImportedTypeSymbol impA &&
                                        impA.TypeArguments.IsDefaultOrEmpty &&
                                        ConversionMetadataHelpers.IsSzArrayType(impA)
                                )
                        )
                ) {
                return true
            }
            if a is RectangularArrayTypeSymbol rectA && b is RectangularArrayTypeSymbol rectB {
                return rectA.Rank == rectB.Rank
            }
            if a is SequenceTypeSymbol && b is SequenceTypeSymbol {
                return true
            }
            if a is AsyncSequenceTypeSymbol && b is AsyncSequenceTypeSymbol {
                return true
            }
            if a is ChannelTypeSymbol chanA && b is ChannelTypeSymbol chanB {
                return chanA.Direction == chanB.Direction
            }
            if a is MapTypeSymbol && b is MapTypeSymbol {
                return true
            }
            if a is ConstructedMetadataTypeSymbol conA && b is ConstructedMetadataTypeSymbol conB {
                return MetadataTypeSymbolQueries.AreSameDefinition(conA.Definition, conB.Definition)
            }
            if a is MetadataTypeSymbol metaDefA && b is MetadataTypeSymbol metaDefB {
                return MetadataTypeSymbolQueries.AreSameDefinition(metaDefA, metaDefB)
            }
            if MetadataTypeSymbolQueries.HasLegacyClrType(a) || MetadataTypeSymbolQueries.HasLegacyClrType(b) {
                return AreTypeArgumentsEquivalent(a, b)
            }
            if a is StructSymbol fromStruct && b is StructSymbol toStruct {
                return object.ReferenceEquals(fromStruct.Definition ?? fromStruct, toStruct.Definition ?? toStruct)
            }
            if a is InterfaceSymbol fromInterface && b is InterfaceSymbol toInterface {
                return object.ReferenceEquals(
                    fromInterface.Definition ?? fromInterface,
                    toInterface.Definition ?? toInterface
                )
            }
            if a is DelegateTypeSymbol fromDelegate && b is DelegateTypeSymbol toDelegate {
                return object.ReferenceEquals(
                    fromDelegate.Definition ?? fromDelegate,
                    toDelegate.Definition ?? toDelegate
                )
            }
            return AreTypeArgumentsEquivalent(a, b)
        }

        private func TryUnwrapValueTypeNullable(type TypeSymbol?, @NotNullWhen(true) out underlying TypeSymbol?) bool ->
        ConversionMetadataHelpers.TryGetValueNullableUnderlying(type, out underlying)

        internal func HaveIdenticalTypeArgumentContracts(from TypeSymbol, to TypeSymbol) bool {
            let from = ConversionMetadataHelpers.StripModifiers(from) ?? from
            let to = ConversionMetadataHelpers.StripModifiers(to) ?? to
            if (from is ByRefTypeSymbol) != (to is ByRefTypeSymbol) {
                return false
            }
            if from is ByRefTypeSymbol fromByRef && to is ByRefTypeSymbol toByRef {
                return HaveIdenticalTypeArgumentContracts(fromByRef.PointeeType, toByRef.PointeeType)
            }
            let fromIsValueNullable = TryUnwrapValueTypeNullable(from, out var fromValueUnderlying)
            let toIsValueNullable = TryUnwrapValueTypeNullable(to, out var toValueUnderlying)
            if fromIsValueNullable || toIsValueNullable {
                return fromIsValueNullable &&
                    toIsValueNullable &&
                    HaveIdenticalTypeArgumentContracts(fromValueUnderlying!!, toValueUnderlying!!)
            }
            let fromBare = from.StripReferenceNullability(deep: false)
            let toBare = to.StripReferenceNullability(deep: false)
            if fromBare is FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol ||
                toBare is FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol {
                let fromFpCandidate = if fromBare.TryGetStatedNullableUnderlying(out var fromFpUnderlying) {
                    fromFpUnderlying
                } else {
                    fromBare
                }
                let toFpCandidate = if toBare.TryGetStatedNullableUnderlying(out var toFpUnderlying) {
                    toFpUnderlying
                } else {
                    toBare
                }
                return from.ReferenceNullability == to.ReferenceNullability &&
                    fromBare.IsValueTypeNullable == toBare.IsValueTypeNullable &&
                    fromFpCandidate is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    toFpCandidate is FunctionPointerTypeSymbol or
                    MetadataFunctionPointerTypeSymbol &&
                    ConversionMetadataHelpers.AreFunctionPointerContractsIdentical(
                        fromFpCandidate,
                        toFpCandidate,
                        HaveIdenticalTypeArgumentContracts
                    )
            }
            if fromBare is PointerTypeSymbol || toBare is PointerTypeSymbol {
                let fromPtrCandidate = if fromBare.TryGetStatedNullableUnderlying(out var fromPtrUnderlying) {
                    fromPtrUnderlying as PointerTypeSymbol
                } else {
                    fromBare as PointerTypeSymbol
                }
                let toPtrCandidate = if toBare.TryGetStatedNullableUnderlying(out var toPtrUnderlying) {
                    toPtrUnderlying as PointerTypeSymbol
                } else {
                    toBare as PointerTypeSymbol
                }
                return from.ReferenceNullability == to.ReferenceNullability &&
                    fromBare.IsValueTypeNullable == toBare.IsValueTypeNullable &&
                    fromPtrCandidate is {} fromPtr &&
                    toPtrCandidate is {} toPtr &&
                    HaveIdenticalTypeArgumentContracts(fromPtr.PointeeType, toPtr.PointeeType)
            }
            // Value optionality changes storage even when the symbol relays its underlying CLR type.
            if from.ReferenceNullability != to.ReferenceNullability ||
                fromBare.IsValueTypeNullable != toBare.IsValueTypeNullable ||
                !TryGetIdenticalTypeArgumentPositions(from, to, out var fromPositions, out var toPositions) {
                return false
            }
            if fromPositions.Length != toPositions.Length {
                return false
            }
            for var i = 0; i < fromPositions.Length; i++ {
                if !HaveIdenticalTypeArgumentContracts(fromPositions[i], toPositions[i]) {
                    return false
                }
            }
            return true
        }

        /// Issue #1088: determines whether two constructed generic
        /// imported types or sequence aliases denote the same closed type
        /// by comparing their open definitions and SYMBOLIC type arguments, rather
        /// than their (possibly erased) (cref:TypeSymbol.ClrType). A
        /// same-compilation user type used as a CLR generic argument has a
        /// `null` `ClrType` and erases to `object` on the
        /// closed shape, so a purely CLR-based comparison spuriously fails for
        /// otherwise identical instantiations (e.g. the declared variable type
        /// `Channel[BufferEntry]` vs. a factory method's return type).
        private func AreConstructedGenericsIdentical(from TypeSymbol, to TypeSymbol) bool {
            if !TryGetConstructedGenericShape(from, out var fromOpen, out var fromArguments) ||
                !TryGetConstructedGenericShape(to, out var toOpen, out var toArguments) ||
                !fromOpen.IsSameAs(toOpen) {
                return false
            }
            if fromArguments.IsDefaultOrEmpty ||
                toArguments.IsDefaultOrEmpty ||
                fromArguments.Length != toArguments.Length {
                return false
            }
            for var i = 0; i < fromArguments.Length; i++ {
                if !AreTypeArgumentsEquivalent(fromArguments[i], toArguments[i]) {
                    return false
                }
            }
            return true
        }

        /// Issue #2523: classifies a reference conversion between constructed
        /// imported generic types from their symbolic open-definition hierarchy
        /// instead of their possibly-erased CLR probe types.
        /// @param from The actual source shape.
        /// @param to The actual target shape.
        /// @param clrArgumentBoundary Whether CLR applicability already admitted reference annotations.
        /// @param nominalOnly Whether the caller already classified the pair, so variant arguments use only the nominal proof.
        /// @returns Whether the symbolic hierarchy and variance admit the relation.
        @ThreadStatic
        private var activeConstructedReferenceConversions List[ActiveConversionPair]?

        internal func IsConstructedImportedReferenceTarget(target TypeSymbol) bool ->
        TryGetConstructedGenericShape(target, out _, out _) ||
            ConversionMetadataHelpers.TryGetMetadataConstructedShape(target, out _, out _)

        internal func TryClassifyConstructedImportedReferenceConversion(
            from TypeSymbol?,
            to TypeSymbol?,
            clrArgumentBoundary bool = false,
            nominalOnly bool = false
        ) bool {
            if from == nil || to == nil {
                return false
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                to,
                out var targetMetaDef,
                out var targetMetaArgs
            ) {
                return TryClassifyConstructedMetadataReferenceConversion(
                    from,
                    to,
                    targetMetaDef,
                    targetMetaArgs,
                    clrArgumentBoundary,
                    nominalOnly
                )
            }
            if !TryGetNaturalDelegateShape(to, out var targetOpen, out var targetArguments) ||
                targetOpen == nil ||
                ClrTypeUtilities.SafeIsValueType(targetOpen) {
                return false
            }
            // Mixed handle-backed source against a legacy constructed generic or alias target (e.g. handle-backed
            // List[int32] -> sequence[int32], or List[string?] -> legacy ImportedTypeSymbol(IList[string])):
            // project through metadata hierarchy while keeping targetArguments' exact nullability contracts so
            // #4321 invariance and variance apply uniformly.
            if ConversionMetadataHelpers.IsHandleBackedType(from) &&
                ConversionMetadataHelpers.TryGetSharedImageSetAndContext(
                    from,
                    to,
                    out var mixedSet,
                    out var mixedCtx
                ) &&
                ConversionMetadataHelpers.TryResolveMetadataDefinitionForTarget(
                    mixedSet,
                    mixedCtx,
                    to,
                    out var mixedTargetDef
                ) {
                return TryClassifyConstructedMetadataReferenceConversion(
                    from,
                    to,
                    mixedTargetDef,
                    targetArguments,
                    clrArgumentBoundary,
                    nominalOnly
                )
            }
            let active = activeConstructedReferenceConversions ?? {
                let created = List[ActiveConversionPair]()
                activeConstructedReferenceConversions = created
                created
            }
            if HasActiveEmbeddedPair(active, from, to, out let entry) {
                return false
            }
            active.Add(entry)
            try {
                // Issue #3501 (Track A6 keystone): a VALUE-TYPE source converting to a
                // variant INTERFACE target is C#'s boxing conversion composed with
                // interface variance (`ImmutableArray[IMethodSymbol]` →
                // `IEnumerable[ISymbol]`); the emitter's struct→interface arm already
                // boxes, and the boxed reference is runtime-assignment-compatible with
                // the variant interface, so only classification was missing. Non-
                // interface targets keep the value-type exclusion.
                // Closed CLR signatures have no symbolic owner vector to map.
                // Project their real hierarchy; symbolic sources must
                // keep the owner-aware path and never fall back to erased probes.
                if TryGetConstructedGenericShape(from, out var sourceOpen, out var sourceTypeArguments) &&
                    (!ClrTypeUtilities.SafeIsValueType(sourceOpen) || targetOpen.IsInterface) &&
                    ClrTypeUtilities.AreSame(sourceOpen, targetOpen) {
                    return AreConstructedReferenceArgumentsCompatible(
                        sourceTypeArguments,
                        targetArguments,
                        targetOpen,
                        clrArgumentBoundary,
                        nominalOnly
                    )
                }
                if MemberLookup.GetProjectionReceiverImportedType(from) is not{} importedSource {
                    return false
                }
                for arguments in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(
                    importedSource,
                    targetOpen
                ) {
                    if AreConstructedReferenceArgumentsCompatible(
                        arguments,
                        targetArguments,
                        targetOpen,
                        clrArgumentBoundary,
                        nominalOnly
                    ) {
                        return true
                    }
                }
                return false
            } finally {
                active.RemoveAt(active.Count - 1)
            }
        }

        private func TryClassifyConstructedMetadataReferenceConversion(
            from TypeSymbol,
            to TypeSymbol,
            targetDefinition MetadataTypeSymbol,
            targetArguments ImmutableArray[TypeSymbol],
            clrArgumentBoundary bool,
            nominalOnly bool
        ) bool {
            if targetDefinition.Kinds.IsValueType {
                return false
            }
            if !clrArgumentBoundary &&
                !nominalOnly &&
                from.ReferenceNullability == ReferenceNullabilityKind.Nullable &&
                to.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                return false
            }
            let active = activeConstructedReferenceConversions ?? {
                let created = List[ActiveConversionPair]()
                activeConstructedReferenceConversions = created
                created
            }
            if HasActiveEmbeddedPair(active, from, to, out let entry) {
                return false
            }
            active.Add(entry)
            try {
                if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                    from,
                    out var sourceDefinition,
                    out var sourceArguments
                ) &&
                    (!sourceDefinition.Kinds.IsValueType || targetDefinition.IsInterface) &&
                    MetadataTypeSymbolQueries.AreSameDefinition(sourceDefinition, targetDefinition) {
                    return AreConstructedMetadataReferenceArgumentsCompatible(
                        sourceArguments,
                        targetArguments,
                        targetDefinition,
                        clrArgumentBoundary,
                        nominalOnly
                    )
                }
                for supertypeArgs in ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(
                    from,
                    targetDefinition
                ) {
                    if AreConstructedMetadataReferenceArgumentsCompatible(
                        supertypeArgs,
                        targetArguments,
                        targetDefinition,
                        clrArgumentBoundary,
                        nominalOnly
                    ) {
                        return true
                    }
                }
                return false
            } finally {
                active.RemoveAt(active.Count - 1)
            }
        }

        private func AreConstructedMetadataReferenceArgumentsCompatible(
            sourceArguments ImmutableArray[TypeSymbol],
            targetArguments ImmutableArray[TypeSymbol],
            targetDefinition MetadataTypeSymbol,
            clrArgumentBoundary bool,
            nominalOnly bool
        ) bool {
            if sourceArguments.Length != targetArguments.Length ||
                targetDefinition.GenericParameters.Length != sourceArguments.Length {
                return false
            }
            let isDelegateConformanceBoundary = targetDefinition.Kinds.IsDelegate
            for var i = 0; i < sourceArguments.Length; i++ {
                let sourceArgument = sourceArguments[i]
                let targetArgument = targetArguments[i]
                if AreTypeArgumentsEquivalent(sourceArgument, targetArgument) {
                    if !isDelegateConformanceBoundary &&
                        !clrArgumentBoundary &&
                        !nominalOnly &&
                        !HaveIdenticalTypeArgumentContracts(sourceArgument, targetArgument) {
                        let variance = targetDefinition.GenericParameters[i].Variance
                        if variance == GenericParameterAttributes.None {
                            return false
                        }
                        let variantOk = switch variance {
                            case GenericParameterAttributes.Covariant: IsVariantArgumentRelated(
                                sourceArgument,
                                targetArgument,
                                nominalOnly,
                                isDelegateConformanceBoundary
                            )
                            case GenericParameterAttributes.Contravariant: IsVariantArgumentRelated(
                                targetArgument,
                                sourceArgument,
                                nominalOnly,
                                isDelegateConformanceBoundary
                            )
                            default: false
                        }
                        if !variantOk {
                            return false
                        }
                    }
                    continue
                }
                if IsRejectedFixedArrayShapeMismatch(sourceArgument, targetArgument) {
                    return false
                }
                let variance = targetDefinition.GenericParameters[i].Variance
                let clrReferenceArguments = clrArgumentBoundary &&
                    IsReferenceTypeArgument(sourceArgument) &&
                    IsReferenceTypeArgument(targetArgument)
                let compatible = switch variance {
                    case GenericParameterAttributes.Covariant: IsVariantArgumentRelated(
                        sourceArgument,
                        targetArgument,
                        nominalOnly,
                        isDelegateConformanceBoundary
                    ) ||
                        (clrReferenceArguments && HasClrArgumentRuntimeRelation(sourceArgument, targetArgument))
                    case GenericParameterAttributes.Contravariant: IsVariantArgumentRelated(
                        targetArgument,
                        sourceArgument,
                        nominalOnly,
                        isDelegateConformanceBoundary
                    ) ||
                        (clrReferenceArguments && HasClrArgumentRuntimeRelation(targetArgument, sourceArgument))
                    default: false
                }
                if !compatible {
                    return false
                }
            }
            return true
        }

        private func AreConstructedReferenceArgumentsCompatible(
            sourceArguments ImmutableArray[TypeSymbol],
            targetArguments ImmutableArray[TypeSymbol],
            targetOpen Type,
            clrArgumentBoundary bool,
            nominalOnly bool
        ) bool {
            if sourceArguments.Length != targetArguments.Length {
                return false
            }
            let genericParameters = targetOpen.GetGenericArguments()
            if genericParameters.Length != sourceArguments.Length {
                return false
            }
            let isDelegateConformanceBoundary = ClrTypeUtilities.IsDelegateType(targetOpen)
            for var i = 0; i < sourceArguments.Length; i++ {
                let sourceArgument = sourceArguments[i]
                let targetArgument = targetArguments[i]
                if AreTypeArgumentsEquivalent(sourceArgument, targetArgument) {
                    continue
                }
                // Issue #3962: variance must not readmit a fixed-length mismatch
                // that the identity comparison above just rejected. `[3]int32` and
                // `[4]int32` are one CLR type, so the bare pair classifies as an
                // implicit conversion (issue #3998) and a COVARIANT slot would
                // accept it — `IEnumerable[[3]int32] -> IEnumerable[[4]int32]`.
                // Variance exists to relate two DIFFERENT runtime types through a
                // real reference conversion; here there is no reference conversion
                // to lean on, only two spellings of one `int32[]` that the language
                // says are different types. A contravariant slot is rejected for
                // the same reason. A metadata-recovered array keeps the leniency,
                // as everywhere else in this issue.
                if IsRejectedFixedArrayShapeMismatch(sourceArgument, targetArgument) {
                    return false
                }
                // Variance eligibility is about CLR reference-ness, NOT the
                // `where T : class` constraint: a nullable-annotated reference
                // argument (`ISymbol?` in `IEqualityComparer[ISymbol?]`) is
                // reference-shaped and variance-convertible (the annotation has no
                // runtime representation), while `Binder.IsReferenceTypeForConstraint`
                // deliberately rejects `T?`. Use the same `IsReferenceTypeArgument`
                // gate as the source-interface variance path (#1927) so
                // `IEqualityComparer[ISymbol?] -> IEqualityComparer[IMethodSymbol]`
                // classifies, matching C# (issue #3501 Translator burn-down).
                let variance = genericParameters[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                let clrReferenceArguments = clrArgumentBoundary &&
                    IsReferenceTypeArgument(sourceArgument) &&
                    IsReferenceTypeArgument(targetArgument)
                let compatible = switch variance {
                    case GenericParameterAttributes.Covariant: IsVariantArgumentRelated(
                        sourceArgument,
                        targetArgument,
                        nominalOnly,
                        isDelegateConformanceBoundary
                    ) ||
                        (clrReferenceArguments && HasClrArgumentRuntimeRelation(sourceArgument, targetArgument))
                    case GenericParameterAttributes.Contravariant: IsVariantArgumentRelated(
                        targetArgument,
                        sourceArgument,
                        nominalOnly,
                        isDelegateConformanceBoundary
                    ) ||
                        (clrReferenceArguments && HasClrArgumentRuntimeRelation(targetArgument, sourceArgument))
                    default: false
                }
                if !compatible {
                    return false
                }
            }
            return true
        }

        // Issue #4172: this used to be its own unguarded copy of the hierarchy
        // walk. Forwards to StructSymbol's single guarded walk (fixed by #4162,
        // and the pattern PR #4170 already applied to ExternalClrOverrideResolver's
        // near-identical duplicate) instead of keeping a second copy that can
        // drift out of sync with its fix again.
        private func GetStructHierarchy(type StructSymbol) List[StructSymbol] -> type.GetHierarchy()

        /// Issue #1248: determines whether a (possibly constructed generic) class
        /// [`fromClass`](paramref) implicitly upcasts to a constructed generic
        /// base class [`toClass`](paramref) by walking the inheritance chain
        /// while substituting type arguments at each level.
        ///
        /// A base-type reference is declared in terms of the derived class's OWN
        /// type parameters (e.g. `TransformBase[TIn, TOut] : FilterBase[TIn]`),
        /// and a constructed instance keeps that base reference unsubstituted
        /// ((cref:StructSymbol.BaseClass) is the open definition's base). A
        /// naive reference-equality walk therefore compares `FilterBase[TIn]`
        /// against the target `FilterBase[int32]` and fails. This walk threads
        /// a substitution map mapping each class's declaration type parameters onto
        /// the concrete type arguments seen at the most-derived level, composing the
        /// map down every hop, so the base reference is fully substituted before the
        /// comparison. Handles multi-level chains (concrete leaf → generic mid →
        /// generic base), type-parameter renaming, and partial type-parameter flow
        /// (only some of the derived's parameters reaching the base). A wrong type
        /// argument or an unrelated definition still fails (GS0155).
        private func DerivesFromConstructed(
            fromClass StructSymbol,
            toClass StructSymbol,
            requireIdenticalContracts bool = true
        ) bool {
            let targetArgs = GetEffectiveStructTypeArguments(toClass)
            if !TryProjectConstructedBaseArguments(fromClass, toClass, out var projected) ||
                projected.Length != targetArgs.Length {
                return false
            }
            for var i = 0; i < projected.Length; i++ {
                let matches = if requireIdenticalContracts {
                    HaveIdenticalTypeArgumentContracts(projected[i], targetArgs[i])
                } else {
                    AreTypeArgumentsEquivalent(projected[i], targetArgs[i])
                }
                if !matches {
                    return false
                }
            }
            return true
        }

        /// Projects a constructed G# class onto a same-compilation generic base,
        /// preserving symbolic type arguments through every inheritance hop.
        private func TryProjectConstructedBaseArguments(
            fromClass StructSymbol,
            toClass StructSymbol,
            out projected ImmutableArray[TypeSymbol]
        ) bool {
            projected = ImmutableArray[TypeSymbol].Empty
            let targetArgs = GetEffectiveStructTypeArguments(toClass)
            for c in GetStructHierarchy(fromClass) {
                // The most-derived class itself is the identity case (handled by the
                // caller); only its base chain is an upcast target.
                if !object.ReferenceEquals(c, fromClass) && object.ReferenceEquals(c.Definition, toClass.Definition) {
                    let currentArgs = GetEffectiveStructTypeArguments(c)
                    if currentArgs.IsDefaultOrEmpty {
                        return targetArgs.IsDefaultOrEmpty
                    }
                    projected = currentArgs
                    return true
                }
            }
            return false
        }

        /// ADR-0186 §3: the whole conversion table for the platform type
        /// `T!`, in one place.
        ///
        /// The governing rule is a single line — <em>a check is inserted exactly
        /// when a platform value flows into a destination whose declared type is a
        /// non-null reference type</em> — and every row below is its expansion.
        /// Stating it over the DESTINATION's nullability rather than over the
        /// literal type `T` is what makes the upcast rows
        /// (`T! -> object`, `T! -> BaseClass`,
        /// `T! -> IFace`) check rather than silently storing a nil into a
        /// slot the program may read back as non-null indefinitely.
        /// @param from The source type, possibly platform-wrapped.
        /// @param to The target type, possibly platform-wrapped.
        /// @param allowStructuralProjection Whether ADR-0148 projection is eligible.
        /// @param allowExplicitReference Whether checked reference downcasts are eligible.
        /// @returns The classified conversion.
        private func ClassifyPlatformType(
            from TypeSymbol,
            to TypeSymbol,
            allowStructuralProjection bool,
            allowExplicitReference bool
        ) Conversion {
            // `nil -> T!`: an ordinary null store, no check. Small and
            // load-bearing — an oblivious position admits nil BY CONSTRUCTION, so
            // depositing one is not a forgiveness at all, and without this row
            // ADR-0186 §9's oblivious scope would be unusable (ADR-0155 A9 records
            // that `!!` cannot bridge a literal `nil`).
            if from == TypeSymbol.Null {
                return if to.TryGetPlatformUnderlying(out var toPlatform) &&
                    !(
                        toPlatform is TypeParameterSymbol &&
                            NullabilityImportRule.ClassifyArgument(toPlatform) == TypeArgumentKind.Unknown
                    ) {
                    Conversion.Implicit
                } else {
                    Conversion.None
                }
            }
            if to.TryGetPlatformUnderlying(out var toPlatformUnderlying) {
                let source = if from.TryGetPlatformUnderlying(out var sourcePlatformUnderlying) {
                    sourcePlatformUnderlying
                } else {
                    (
                        if from.TryGetStatedNullableUnderlying(out var sourceNullableUnderlying) &&
                            IsReferenceLikeTarget(sourceNullableUnderlying) {
                            sourceNullableUnderlying
                        } else {
                            from
                        }
                    )
                }
                let toTarget = ClassifyCore(
                    source,
                    toPlatformUnderlying,
                    allowStructuralProjection,
                    allowExplicitReference
                )
                return if toTarget.IsIdentity || !toTarget.Exists {
                    toTarget
                } else {
                    Conversion(
                        toTarget.Exists,
                        isIdentity: false,
                        toTarget.IsImplicit,
                        toTarget.IsStructuralProjection,
                        requiresPlatformNilCheck: false
                    )
                }
            }
            let underlying = if from.TryGetPlatformUnderlying(out var fromPlatformUnderlying) {
                fromPlatformUnderlying
            } else {
                from
            }
            if to.IsStatedNullable {
                let nilable = ClassifyCore(underlying, to, allowStructuralProjection, allowExplicitReference)
                return if nilable.Exists && nilable.IsIdentity { Conversion.Implicit } else { nilable }
            }
            let classified = ClassifyCore(underlying, to, allowStructuralProjection, allowExplicitReference)
            if !classified.Exists || !IsNonNullReferenceDestination(to) {
                return classified
            }
            return if classified.IsImplicit && !classified.IsStructuralProjection {
                Conversion.PlatformChecked
            } else {
                Conversion(
                    classified.Exists,
                    isIdentity: false,
                    classified.IsImplicit,
                    classified.IsStructuralProjection,
                    requiresPlatformNilCheck: true
                )
            }
        }

        private func IsNonNullReferenceDestination(destination TypeSymbol?) bool {
            if destination == nil ||
                destination.IsStatedNullable ||
                destination.ReferenceNullability == ReferenceNullabilityKind.Platform ||
                destination == TypeSymbol.Error ||
                destination == TypeSymbol.Void {
                return false
            }
            let unwrapped = destination.StripNullabilityAnnotation()
            if unwrapped is TypeParameterSymbol tp {
                return tp.ProvesNotNullConstraint &&
                    NullabilityImportRule.ClassifyArgument(tp) != TypeArgumentKind.Value
            }
            return ConversionMetadataHelpers.IsImportedReferenceBacking(unwrapped) || IsReferenceLikeTarget(unwrapped)
        }

        /// ADR-0186 §3 rule 3: `C[T!]`, `C[T]` and `C[T?]` are three
        /// distinct constructed types, and exactly one implicit conversion exists
        /// between them — `C[T!] -> C[T?]`, recursively for nested
        /// arguments.
        ///
        /// <b>Why a dedicated arm rather than a tweak to the equivalence
        /// helpers.</b> Every existing comparison this pair would otherwise reach
        /// answers a question about RUNTIME shape, and for that question
        /// `string!` and `string` genuinely <em>are</em> one type:
        /// `PlatformTypeSymbol` relays its underlying's `ClrType`,
        /// `AreRuntimeEquivalentIgnoringReferenceNullability` strips the
        /// wrapper on purpose, and `AreTypeArgumentsEquivalent` compares CLR
        /// types by name. Teaching each of them about the wrapper would be wrong
        /// (they would then disagree with the emitter, which erases it) and is the
        /// per-site-predicate shape ADR-0186 removes. The conversion question is a
        /// different question, so it gets its own answer, once.
        ///
        /// <b>Scope.</b> This arm is inert unless a `PlatformTypeSymbol`
        /// appears somewhere in one of the two types, which — while
        /// `--nullability=platform-types` is off — is never. In particular it
        /// deliberately does <b>not</b> touch `C[T] ↔ C[T?]`, which ADR-0186
        /// §3 rule 4 leaves "unchanged by this ADR". (Measured on this baseline
        /// that pair converts freely in both directions, for imported and
        /// G#-declared generics alike, because the annotation strip at the top of
        /// (cref:ClassifyCore) discards inner nullability before any
        /// conversion rule runs. That is a real pre-existing aliasing hole of
        /// exactly the shape ADR-0186 §3 describes — and the ADR's assertion that
        /// "plain invariance has always and correctly rejected" it does not hold
        /// for this compiler — but closing it is a change to `T?`'s own
        /// semantics, which this ADR puts explicitly out of scope.)
        /// @param from The source type, before the annotation strip.
        /// @param to The target type, before the annotation strip.
        /// @param conversion The decided conversion when this arm owns the pair.
        /// @returns `true` when this arm decides the pair.
        private func TryClassifyPlatformTypeArgumentMismatch(
            from TypeSymbol?,
            to TypeSymbol?,
            out conversion Conversion
        ) bool -> TryClassifyPlatformTypeArgumentMismatch(from, to, out conversion, out _)

        @ThreadStatic
        private var activeTypeArgumentMismatchPairs List[ActiveConversionPair]?

        private func HasActiveEmbeddedPair(
            active List[ActiveConversionPair],
            from TypeSymbol,
            to TypeSymbol,
            out entry ActiveConversionPair
        ) bool {
            entry = ActiveConversionPair(from, to)
            if active.Count == 0 {
                return false
            }
            for pair in active {
                if pair.From == from && pair.To == to {
                    return true
                }
            }
            let curFromTree = BuildTypeSymbolShapeTree(from)
            entry.FromTree = curFromTree
            var curToTree TypeSymbolShapeTree? = nil
            for pair in active {
                let prevFromTree = pair.FromTree ?? {
                    let built = BuildTypeSymbolShapeTree(pair.From)
                    pair.FromTree = built
                    built
                }
                if !TypeSymbolTreeEmbeds(prevFromTree, curFromTree) {
                    continue
                }
                curToTree ??= BuildTypeSymbolShapeTree(to)
                entry.ToTree = curToTree
                let prevToTree = pair.ToTree ?? {
                    let built = BuildTypeSymbolShapeTree(pair.To)
                    pair.ToTree = built
                    built
                }
                if TypeSymbolTreeEmbeds(prevToTree, curToTree) {
                    return true
                }
            }
            return false
        }

        // Builds the complete post-order bare-shape tree iteratively with zero depth
        // truncation, so finite deep generic hierarchies never collide under embedding
        // while genuine expanding cycles still embed and terminate.
        private func BuildTypeSymbolShapeTree(root TypeSymbol) TypeSymbolShapeTree {
            let clrHeads = List[Type?]()
            let symbolHeads = List[TypeSymbol?]()
            let arrayRanks = List[int32]()
            let arrayIsSz = List[bool]()
            let childStarts = List[int32]()
            let childCounts = List[int32]()
            let childIndices = List[int32]()
            let depths = List[int32]()
            let sizes = List[int32]()

            let workTypes = Stack[TypeSymbol]()
            let workChildren = Stack[ImmutableArray[TypeSymbol]]()
            let workExpanded = Stack[bool]()
            let builtIndices = Stack[int32]()
            workTypes.Push(root)
            workChildren.Push(default(ImmutableArray[TypeSymbol]))
            workExpanded.Push(false)
            while workTypes.Count > 0 {
                let current = workTypes.Pop()
                let children = workChildren.Pop()
                let expanded = workExpanded.Pop()
                if !expanded {
                    let elems = ConversionMetadataHelpers.GetElementPositions(current)
                    workTypes.Push(current)
                    workChildren.Push(elems)
                    workExpanded.Push(true)
                    if !elems.IsDefaultOrEmpty {
                        for var i = elems.Length - 1; i >= 0; i-- {
                            workTypes.Push(elems[i])
                            workChildren.Push(default(ImmutableArray[TypeSymbol]))
                            workExpanded.Push(false)
                        }
                    }
                    continue
                }
                let index = sizes.Count
                let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current.StripToBareShape()) ??
                    current.StripToBareShape()
                if bare is SliceTypeSymbol {
                    clrHeads.Add(nil)
                    symbolHeads.Add(nil)
                    arrayRanks.Add(1)
                    arrayIsSz.Add(true)
                } else if bare is RectangularArrayTypeSymbol rect {
                    clrHeads.Add(nil)
                    symbolHeads.Add(nil)
                    arrayRanks.Add(rect.Rank)
                    arrayIsSz.Add(false)
                } else if bare is MetadataArrayTypeSymbol metaArr {
                    clrHeads.Add(nil)
                    symbolHeads.Add(nil)
                    arrayRanks.Add(1)
                    arrayIsSz.Add(metaArr.IsVector)
                } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var arrClr) && arrClr.IsArray {
                    clrHeads.Add(nil)
                    symbolHeads.Add(nil)
                    arrayRanks.Add(arrClr.GetArrayRank())
                    arrayIsSz.Add(arrClr.IsSZArray)
                } else if bare is ConstructedMetadataTypeSymbol metaCon {
                    clrHeads.Add(nil)
                    symbolHeads.Add(metaCon.Definition)
                    arrayRanks.Add(0)
                    arrayIsSz.Add(false)
                } else if bare is MetadataTypeSymbol metaDef {
                    clrHeads.Add(nil)
                    symbolHeads.Add(metaDef)
                    arrayRanks.Add(0)
                    arrayIsSz.Add(false)
                } else if bare is ImportedTypeSymbol{OpenDefinition: {} openDef} {
                    clrHeads.Add(openDef)
                    symbolHeads.Add(nil)
                    arrayRanks.Add(0)
                    arrayIsSz.Add(false)
                } else if bare is StructSymbol userStruct {
                    clrHeads.Add(nil)
                    symbolHeads.Add(userStruct.Definition ?? userStruct)
                    arrayRanks.Add(0)
                    arrayIsSz.Add(false)
                } else if bare is InterfaceSymbol userIface {
                    clrHeads.Add(nil)
                    symbolHeads.Add(userIface.Definition ?? userIface)
                    arrayRanks.Add(0)
                    arrayIsSz.Add(false)
                } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var genClr) && genClr.IsGenericType {
                    clrHeads.Add(genClr.GetGenericTypeDefinition())
                    symbolHeads.Add(nil)
                    arrayRanks.Add(0)
                    arrayIsSz.Add(false)
                } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
                    clrHeads.Add(clr)
                    symbolHeads.Add(nil)
                    arrayRanks.Add(0)
                    arrayIsSz.Add(false)
                } else {
                    clrHeads.Add(nil)
                    symbolHeads.Add(bare)
                    arrayRanks.Add(0)
                    arrayIsSz.Add(false)
                }
                let childCount = if children.IsDefaultOrEmpty { 0 } else { children.Length }
                if childCount == 0 {
                    childStarts.Add(0)
                    childCounts.Add(0)
                    depths.Add(1)
                    sizes.Add(1)
                } else {
                    let localChildren = [childCount]int32
                    for var i = childCount - 1; i >= 0; i-- {
                        localChildren[i] = builtIndices.Pop()
                    }
                    let start = childIndices.Count
                    var maxDepth = 0
                    var totalSize = 1
                    for var i = 0; i < childCount; i++ {
                        let childIdx = localChildren[i]
                        childIndices.Add(childIdx)
                        if depths[childIdx] > maxDepth {
                            maxDepth = depths[childIdx]
                        }
                        totalSize += sizes[childIdx]
                    }
                    childStarts.Add(start)
                    childCounts.Add(childCount)
                    depths.Add(maxDepth + 1)
                    sizes.Add(totalSize)
                }
                builtIndices.Push(index)
            }
            return TypeSymbolShapeTree(
                clrHeads.ToArray(),
                symbolHeads.ToArray(),
                arrayRanks.ToArray(),
                arrayIsSz.ToArray(),
                childStarts.ToArray(),
                childCounts.ToArray(),
                childIndices.ToArray(),
                depths.ToArray(),
                sizes.ToArray()
            )
        }

        // Bottom-up iterative Kruskal homeomorphic embedding over post-order trees
        // (root is at index Length - 1, every child index < parent index).
        private func TypeSymbolTreeEmbeds(left TypeSymbolShapeTree, right TypeSymbolShapeTree) bool {
            let leftCount = left.Sizes.Length
            let rightCount = right.Sizes.Length
            let leftRoot = leftCount - 1
            let rightRoot = rightCount - 1
            if left.Sizes[leftRoot] > right.Sizes[rightRoot] || left.Depths[leftRoot] > right.Depths[rightRoot] {
                return false
            }
            let dp = [leftCount * rightCount]bool
            for var i = 0; i < leftCount; i++ {
                let leftSize = left.Sizes[i]
                let leftDepth = left.Depths[i]
                let leftChildCount = left.ChildCounts[i]
                let leftStart = left.ChildStarts[i]
                let leftRow = i * rightCount
                for var j = 0; j < rightCount; j++ {
                    if leftSize > right.Sizes[j] || leftDepth > right.Depths[j] {
                        continue
                    }
                    let rightChildCount = right.ChildCounts[j]
                    let rightStart = right.ChildStarts[j]
                    let sameHead = if left.ArrayRanks[i] != 0 || right.ArrayRanks[j] != 0 {
                        left.ArrayRanks[i] == right.ArrayRanks[j] && left.ArrayIsSz[i] == right.ArrayIsSz[j]
                    } else if left.ClrHeads[i] != nil || right.ClrHeads[j] != nil {
                        left.ClrHeads[i] != nil &&
                            right.ClrHeads[j] != nil &&
                            ClrTypeUtilities.AreSame(left.ClrHeads[i]!!, right.ClrHeads[j]!!)
                    } else {
                        object.ReferenceEquals(left.SymbolHeads[i], right.SymbolHeads[j]) ||
                            DeclarationBinder.TypeSignaturesEquivalent(left.SymbolHeads[i], right.SymbolHeads[j])
                    }
                    if sameHead && leftChildCount == rightChildCount {
                        var allMatched = true
                        for var k = 0; k < leftChildCount; k++ {
                            if !dp[left.ChildIndices[leftStart + k] * rightCount + right.ChildIndices[rightStart + k]] {
                                allMatched = false
                                break
                            }
                        }
                        if allMatched {
                            dp[leftRow + j] = true
                            continue
                        }
                    }
                    if !(sameHead && leftChildCount == 1 && rightChildCount == 1) {
                        for var k = 0; k < rightChildCount; k++ {
                            if dp[leftRow + right.ChildIndices[rightStart + k]] {
                                dp[leftRow + j] = true
                                break
                            }
                        }
                    }
                }
            }
            return dp[leftRoot * rightCount + rightRoot]
        }

        private func TryClassifyPlatformTypeArgumentMismatch(
            from TypeSymbol?,
            to TypeSymbol?,
            out conversion Conversion,
            out rejectsImportedParameter bool
        ) bool {
            conversion = Conversion.None
            rejectsImportedParameter = false
            if from == nil || to == nil || object.ReferenceEquals(from, to) {
                return false
            }
            // ADR-0186 open question 13: function and delegate conversions are
            // conformance boundaries, not container value conversions. They have
            // no expression-level point at which rule 3's nested nil check could
            // be inserted, so this arm must consistently decline them whether the
            // delegate is represented as a FunctionTypeSymbol, DelegateTypeSymbol,
            // or imported CLR type.
            if IsDelegateConformanceBoundary(from) || IsDelegateConformanceBoundary(to) {
                return false
            }
            // Tuple values use elementwise conversions. An invariant argument containing a tuple still uses the recursive relation.
            if UnwrapPlatformAndNullable(from) is {} unwrappedFrom &&
                UnwrapPlatformAndNullable(to) is {} unwrappedTo &&
                (
                    (unwrappedFrom is TupleTypeSymbol && unwrappedTo is TupleTypeSymbol) ||
                        (
                            unwrappedFrom.GetType() != unwrappedTo.GetType() &&
                                IsTupleTypeArgumentPair(unwrappedFrom, unwrappedTo)
                        )
                ) {
                return false
            }
            let active = activeTypeArgumentMismatchPairs ?? {
                let created = List[ActiveConversionPair]()
                activeTypeArgumentMismatchPairs = created
                created
            }
            if HasActiveEmbeddedPair(active, from, to, out let entry) {
                return false
            }
            active.Add(entry)
            try {
                // Issue #4321 and ADR-0186 §3: same-shape generic containers and
                // magic collections enforce both stated nullability (`C[T]` vs `C[T?]`)
                // and platform nullability (`C[T!]` -> `C[T?]`) before the annotation
                // carrier is stripped. Checking same-shape first avoids repeating the
                // comparison through supertype projection on nested views (#5413).
                let valueContainer = IsValueTypeLikeFrom(UnwrapPlatformAndNullable(from))
                if TryGetPlatformArgumentPairs(from, to, out var fromArguments, out var toArguments) {
                    var widens = false
                    var hasIllegal = false
                    var hasIncompatible = false
                    var hasUnrelated = false
                    for var i = 0; i < fromArguments.Length; i++ {
                        if IsCovariantPlatformEscape(fromArguments[i], toArguments[i]) {
                            conversion = InvariantArgumentMismatch
                            if IsVariantPlatformEscape(fromArguments[i], toArguments[i]) {
                                rejectsImportedParameter = true
                            }
                            hasIllegal = true
                            continue
                        }
                        switch RelatePlatformViewArgument(to, i, fromArguments[i], toArguments[i]) {
                            case PlatformArgumentRelation.Same { }
                            case PlatformArgumentRelation.Unrelated {
                                hasUnrelated = true
                            }
                            case PlatformArgumentRelation.Widening {
                                widens = true
                            }
                            case PlatformArgumentRelation.IllegalFromPlatform {
                                rejectsImportedParameter = true
                                conversion = InvariantArgumentMismatch
                                hasIllegal = true
                            }
                            case PlatformArgumentRelation.IllegalToPlatform {
                                // A stated source reaches a platform target. The relation
                                // remains illegal, but imported CLR targets deliberately
                                // keep this direction lenient.
                                conversion = InvariantArgumentMismatch
                                hasIllegal = true
                            }
                            case PlatformArgumentRelation.IllegalUnknown {
                                conversion = InvariantArgumentMismatch
                                hasIllegal = true
                            }
                            case PlatformArgumentRelation.IllegalMixed {
                                rejectsImportedParameter = true
                                conversion = InvariantArgumentMismatch
                                hasIllegal = true
                            }
                            case PlatformArgumentRelation.Incompatible {
                                hasIncompatible = true
                            }
                            default {
                                throw InvalidOperationException("Unknown platform argument relation.")
                            }
                        }
                    }
                    if hasIncompatible {
                        conversion = InvariantArgumentMismatch
                        rejectsImportedParameter = true
                        return true
                    }
                    if hasUnrelated {
                        rejectsImportedParameter = false
                        return false
                    }
                    if hasIllegal {
                        if valueContainer {
                            rejectsImportedParameter = false
                            return false
                        }
                        return true
                    }
                    if !widens {
                        return false
                    }
                    if from?.IsStatedNullable == true && to?.IsStatedNullable != true {
                        return false
                    }
                    conversion = Conversion.Implicit
                    return true
                }
                // #4420 / #4321: an upcast through a base or interface view must obey
                // the same invariance and variance rules for both stated (`T?`) and
                // platform (`T!`) arguments. Collect every projection onto `to`'s
                // definition so multi-instantiation interfaces accept any valid view
                // before rejecting incompatible views.
                if !valueContainer || IsInterfaceLikeType(UnwrapPlatformAndNullable(to)) {
                    let views = List[ImmutableArray[TypeSymbol]]()
                    let _ = TryProjectTypeArgumentsToSupertype(
                        from,
                        to,
                        out _,
                        out var supertypeArguments,
                        includeAllPositions: true,
                        acceptProjection: (projected ImmutableArray[TypeSymbol]) -> {
                            views.Add(projected)
                            return false
                        }
                    )
                    if views.Count > 0 {
                        var anyExactLegal = false
                        var anyWideningLegal = false
                        var anyLegalWithOuterNullable = false
                        var anyIncompatible = false
                        var anyIllegalOnly = false
                        var anyRejectsImported = false
                        for projected in views {
                            if projected.Length != supertypeArguments.Length {
                                continue
                            }
                            var hasIllegalProjection = false
                            var hasIncompatibleProjection = false
                            var hasUnrelatedProjection = false
                            var allProjectionsLegal = true
                            var widensProjection = false
                            var viewRejectsImported = false
                            for var i = 0; i < projected.Length; i++ {
                                let directionalEscape = IsVariantPlatformEscape(projected[i], supertypeArguments[i])
                                if IsProjectedPlatformArgumentIllegal(
                                    projected[i],
                                    supertypeArguments[i],
                                    to,
                                    i,
                                    out var projectedRejectsImported,
                                    out var projectedIsUnrelated,
                                    out var projectedIsIncompatible,
                                    out var projectedRelation
                                ) ||
                                    IsCovariantPlatformEscape(projected[i], supertypeArguments[i]) {
                                    hasIllegalProjection = true
                                    viewRejectsImported |= projectedRejectsImported || directionalEscape
                                } else {
                                    hasUnrelatedProjection |= projectedIsUnrelated
                                }
                                hasIncompatibleProjection |= projectedIsIncompatible
                                widensProjection |= projectedRelation == PlatformArgumentRelation.Widening
                                allProjectionsLegal &= projectedRelation is PlatformArgumentRelation.Same or
                                    PlatformArgumentRelation.Widening
                            }
                            if allProjectionsLegal && !hasIllegalProjection && !hasIncompatibleProjection {
                                if !widensProjection {
                                    anyExactLegal = true
                                    break
                                }
                                if from?.IsStatedNullable == true && to?.IsStatedNullable != true {
                                    anyLegalWithOuterNullable = true
                                } else {
                                    anyWideningLegal = true
                                }
                                continue
                            }
                            if hasIncompatibleProjection {
                                anyIncompatible = true
                                anyRejectsImported = true
                            } else if hasIllegalProjection && !hasUnrelatedProjection {
                                anyIllegalOnly = true
                                anyRejectsImported |= viewRejectsImported
                            }
                        }
                        if anyExactLegal {
                            return false
                        }
                        if anyWideningLegal {
                            conversion = Conversion.Implicit
                            return true
                        }
                        if anyLegalWithOuterNullable {
                            return false
                        }
                        if anyIncompatible {
                            conversion = InvariantArgumentMismatch
                            rejectsImportedParameter = true
                            return true
                        }
                        if anyIllegalOnly {
                            conversion = InvariantArgumentMismatch
                            rejectsImportedParameter = anyRejectsImported
                            return true
                        }
                    }
                }
                return false
            } finally {
                active.RemoveAt(active.Count - 1)
            }
        }

        /// Relates one pair of corresponding type arguments.
        /// @param a The source argument.
        /// @param b The target argument.
        /// @returns The relation.
        private func RelatePlatformArguments(a TypeSymbol?, b TypeSymbol?) PlatformArgumentRelation {
            if a == nil || b == nil {
                return PlatformArgumentRelation.Unrelated
            }
            let aIsValueNullable = TryUnwrapValueTypeNullable(a, out var aValueUnderlying)
            let bIsValueNullable = TryUnwrapValueTypeNullable(b, out var bValueUnderlying)
            if aIsValueNullable && bIsValueNullable {
                return RelatePlatformArguments(aValueUnderlying, bValueUnderlying)
            }
            if aIsValueNullable != bIsValueNullable {
                let unwrappedA = if aIsValueNullable { aValueUnderlying } else { UnwrapPlatformAndNullable(a) }
                let unwrappedB = if bIsValueNullable { bValueUnderlying } else { UnwrapPlatformAndNullable(b) }
                return if TryGetPlatformArgumentPairs(unwrappedA, unwrappedB, out _, out _) ||
                    AreTypeArgumentsEquivalent(unwrappedA, unwrappedB) {
                    PlatformArgumentRelation.Incompatible
                } else {
                    PlatformArgumentRelation.Unrelated
                }
            }
            // Stated outer contracts remain invariant even when a descendant is platform-typed.
            if a.ReferenceNullability != ReferenceNullabilityKind.Platform &&
                b.ReferenceNullability != ReferenceNullabilityKind.Platform &&
                a.ReferenceNullability != b.ReferenceNullability {
                return if TryGetPlatformArgumentPairs(a, b, out _, out _) ||
                    AreTypeArgumentsEquivalent(UnwrapPlatformAndNullable(a), UnwrapPlatformAndNullable(b)) {
                    PlatformArgumentRelation.Incompatible
                } else {
                    PlatformArgumentRelation.Unrelated
                }
            }
            if !ContainsPlatformType(a) && !ContainsPlatformType(b) {
                // A widening elsewhere must not change this position's stated contract (issue #5413).
                let equivalent = AreTypeArgumentsEquivalent(a, b)
                let sameShape = TryGetPlatformArgumentPairs(a, b, out _, out _)
                if !equivalent && !sameShape {
                    return PlatformArgumentRelation.Unrelated
                }
                // Semantic positions cannot replace a known CLR storage contract.
                if equivalent &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(a, out var sourceClr) &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(b, out var targetClr) &&
                    !sourceClr.IsGenericTypeDefinition &&
                    !targetClr.IsGenericTypeDefinition &&
                    !TypeSymbol.ContainsTypeParameter(a) &&
                    !TypeSymbol.ContainsTypeParameter(b) &&
                    !TypeSymbol.ContainsSameCompilationUserType(a) &&
                    !TypeSymbol.ContainsSameCompilationUserType(b) &&
                    !ClrTypeUtilities.AreSame(sourceClr, targetClr) {
                    return PlatformArgumentRelation.Incompatible
                }
                let sourcePositions = ConversionMetadataHelpers.GetElementPositions(a)
                let targetPositions = ConversionMetadataHelpers.GetElementPositions(b)
                if sourcePositions.Length != targetPositions.Length {
                    return PlatformArgumentRelation.Incompatible
                }
                let relation = RelatePlatformArgumentLists(sourcePositions, targetPositions)
                return if relation == PlatformArgumentRelation.Same && !equivalent {
                    PlatformArgumentRelation.Unrelated
                } else {
                    relation
                }
            }
            let hasSourcePlatform = a.TryGetPlatformUnderlying(out var sourcePlatformUnderlying)
            let hasTargetPlatform = b.TryGetPlatformUnderlying(out var targetPlatformUnderlying)
            if hasSourcePlatform && !hasTargetPlatform {
                if b.TryGetStatedNullableUnderlying(out var nilableTargetUnderlying) &&
                    (
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                            sourcePlatformUnderlying!!,
                            nilableTargetUnderlying
                        ) ||
                            TryGetPlatformArgumentPairs(
                                sourcePlatformUnderlying!!,
                                nilableTargetUnderlying,
                                out _,
                                out _
                            )
                    ) {
                    let nestedRelation = RelateNestedPlatformArguments(
                        sourcePlatformUnderlying!!,
                        nilableTargetUnderlying
                    )
                    return if nestedRelation is PlatformArgumentRelation.Same or PlatformArgumentRelation.Widening {
                        PlatformArgumentRelation.Widening
                    } else {
                        nestedRelation
                    }
                }
                return if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                    sourcePlatformUnderlying!!,
                    UnwrapPlatformAndNullable(b) ?? b
                ) {
                    PlatformArgumentRelation.IllegalFromPlatform
                } else {
                    PlatformArgumentRelation.Unrelated
                }
            }
            if hasTargetPlatform && !hasSourcePlatform {
                return if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                    UnwrapPlatformAndNullable(a) ?? a,
                    targetPlatformUnderlying!!
                ) {
                    PlatformArgumentRelation.IllegalToPlatform
                } else {
                    PlatformArgumentRelation.Unrelated
                }
            }
            return RelateNestedPlatformArguments(
                if hasSourcePlatform { sourcePlatformUnderlying!! } else { a },
                if hasTargetPlatform { targetPlatformUnderlying!! } else { b }
            )
        }

        /// Applies rule 3 one level further in, for nested generic arguments.
        /// @param a The source type.
        /// @param b The target type.
        /// @returns The combined relation of the nested arguments.
        private func RelateNestedPlatformArguments(a TypeSymbol?, b TypeSymbol?) PlatformArgumentRelation {
            if !ContainsPlatformType(a) && !ContainsPlatformType(b) {
                return RelatePlatformArguments(a, b)
            }
            if !TryGetPlatformArgumentPairs(a, b, out var nestedFrom, out var nestedTo) {
                // One side carries platform-ness at a position the other cannot be
                // compared against at all. Refuse rather than guess — but note
                // this is the NESTED walk, reached only after the two types were
                // already established as the same constructed shape, so it cannot
                // reject an ordinary upcast. The top-level entry point declines
                // (returns false, leaving the pair to the arms below) instead,
                // which is what keeps `[]string! -> object` and
                // `[]string! -> IEnumerable[string]` legal.
                return PlatformArgumentRelation.IllegalUnknown
            }
            return RelatePlatformArgumentLists(nestedFrom, nestedTo)
        }

        private func RelatePlatformArgumentLists(
            from ImmutableArray[TypeSymbol],
            to ImmutableArray[TypeSymbol]
        ) PlatformArgumentRelation {
            var widens = false
            var hasIllegalFromPlatform = false
            var hasIllegalToPlatform = false
            var hasIllegalUnknown = false
            var hasIncompatible = false
            var hasUnrelated = false
            for var i = 0; i < from.Length; i++ {
                switch RelatePlatformArguments(from[i], to[i]) {
                    case PlatformArgumentRelation.Same { }
                    case PlatformArgumentRelation.Unrelated {
                        hasUnrelated = true
                    }
                    case PlatformArgumentRelation.Widening {
                        widens = true
                    }
                    case PlatformArgumentRelation.IllegalFromPlatform {
                        hasIllegalFromPlatform = true
                    }
                    case PlatformArgumentRelation.IllegalToPlatform {
                        hasIllegalToPlatform = true
                    }
                    case PlatformArgumentRelation.IllegalUnknown {
                        hasIllegalUnknown = true
                    }
                    case PlatformArgumentRelation.IllegalMixed {
                        hasIllegalFromPlatform = true
                        hasIllegalToPlatform = true
                    }
                    case PlatformArgumentRelation.Incompatible {
                        hasIncompatible = true
                    }
                    default {
                        throw InvalidOperationException("Unknown platform argument relation.")
                    }
                }
            }
            if hasIncompatible {
                return PlatformArgumentRelation.Incompatible
            }
            if hasUnrelated {
                return PlatformArgumentRelation.Unrelated
            }
            if hasIllegalFromPlatform && (hasIllegalToPlatform || hasIllegalUnknown) {
                return PlatformArgumentRelation.IllegalMixed
            }
            if hasIllegalUnknown {
                return PlatformArgumentRelation.IllegalUnknown
            }
            if hasIllegalFromPlatform {
                return PlatformArgumentRelation.IllegalFromPlatform
            }
            if hasIllegalToPlatform {
                return PlatformArgumentRelation.IllegalToPlatform
            }
            return if widens { PlatformArgumentRelation.Widening } else { PlatformArgumentRelation.Same }
        }

        private func IsIllegalPlatformArgumentRelation(
            relation PlatformArgumentRelation
        ) bool -> relation == PlatformArgumentRelation.IllegalFromPlatform ||
            relation == PlatformArgumentRelation.IllegalToPlatform ||
            relation == PlatformArgumentRelation.IllegalUnknown ||
            relation == PlatformArgumentRelation.IllegalMixed ||
            relation == PlatformArgumentRelation.Incompatible

        /// #4420: whether a supertype view reads a platform element as a
        /// DIFFERENT non-null reference type through CLR variance
        /// (`List[string!]` to `IEnumerable[object]`).
        /// (cref:RelatePlatformArguments) only compares the same underlying
        /// type, so it calls this pair unrelated and hands it to the ordinary
        /// covariance rule, which admits it. The view is then a non-null read of
        /// an element that may be nil, which is rule 3's hazard. A nilable
        /// (`object?`) or platform target argument is not an escape.
        /// @param projected The source element, projected onto the target's definition.
        /// @param target The target's argument at the same position.
        /// @returns `true` when the view must be rejected.
        private func IsCovariantPlatformEscape(
            projected TypeSymbol?,
            target TypeSymbol?
        ) bool -> IsVariantPlatformEscape(projected, target) ||
            IsVariantPlatformEscape(target, projected)

        // One direction of the escape: a platform element on one side, a
        // different non-null reference type on the other, related by an implicit
        // conversion from the platform's underlying type. Read as covariance
        // (`List[string!]` -> `IEnumerable[object]`) or, reversed, as
        // contravariance (`IIn[object]` -> `IIn[string!]`, which writes a
        // possibly-nil `string!` into a sink declared non-null `object`).
        private func IsVariantPlatformEscape(
            platformSide TypeSymbol?,
            otherSide TypeSymbol?
        ) bool -> platformSide != nil &&
            platformSide.TryGetPlatformUnderlying(out var platformUnderlying) &&
            otherSide != nil &&
            !otherSide.IsStatedNullable &&
            otherSide.ReferenceNullability != ReferenceNullabilityKind.Platform &&
            !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(platformUnderlying, otherSide) &&
            IsNonNullReferenceDestination(otherSide) &&
            ClassifyCore(platformUnderlying, otherSide, allowStructuralProjection: false).IsImplicit

        private func AnyContainsPlatformType(types ImmutableArray[TypeSymbol]) bool {
            for type in types {
                if ContainsPlatformType(type) {
                    return true
                }
            }
            return false
        }

        private func SupertypesOf(definition Type) sequence[Type] {
            // The repository's cached reader completes interfaces inherited
            // through a base class, which `GetInterfaces` does not under every
            // MetadataLoadContext.
            for candidate in ClrTypeUtilities.SafeGetInterfaces(definition) {
                yield candidate
            }
            for var current Type? = ClrTypeUtilities.SafeGetBaseType(definition);
                current != nil && current.FullName != "System.Object";
                current = ClrTypeUtilities.SafeGetBaseType(current) {
                yield current
            }
        }

        /// #4420: projects a same-compilation type's substituted imported
        /// supertype (an implemented CLR interface or an imported base class)
        /// onto [`to`](paramref). The supertype either IS the target's
        /// definition, or reaches it through its own CLR hierarchy, which the
        /// imported arm of (cref:TryProjectTypeArgumentsToSupertype)
        /// walks; an imported symbol is never a same-compilation one, so that
        /// recursion is one level.
        /// @param implemented The substituted imported supertype.
        /// @param to The conversion target.
        /// @param targetDefinition The target's generic definition.
        /// @param targetArguments The target's arguments.
        /// @param projected The supertype's arguments at the target's definition.
        /// @param projectedTargetArguments The target arguments to compare against.
        /// @returns `true` when a projection was found.
        private func TryProjectOntoImportedSupertype(
            implemented TypeSymbol,
            to TypeSymbol,
            targetDefinition Type,
            targetArguments ImmutableArray[TypeSymbol],
            out projected ImmutableArray[TypeSymbol],
            out projectedTargetArguments ImmutableArray[TypeSymbol],
            includeCallableContracts bool = false,
            includeAllPositions bool = false,
            acceptProjection Func[ImmutableArray[TypeSymbol], bool]? = nil
        ) bool {
            projectedTargetArguments = targetArguments
            if TryGetConstructedGenericArguments(implemented, out var implementedArguments, out var implementedClr) &&
                implementedClr != nil &&
                implementedClr.IsGenericType == true &&
                ClrTypeUtilities.AreSame(
                    if implementedClr.IsGenericTypeDefinition {
                        implementedClr
                    } else {
                        implementedClr.GetGenericTypeDefinition()
                    },
                    targetDefinition
                ) &&
                implementedArguments.Length == targetArguments.Length {
                projected = implementedArguments
                return acceptProjection?.Invoke(projected) ?? true
            }
            projected = ImmutableArray[TypeSymbol].Empty
            return !(implemented is StructSymbol) &&
                !(implemented is InterfaceSymbol) &&
                TryProjectTypeArgumentsToSupertype(
                    implemented,
                    to,
                    out projected,
                    out projectedTargetArguments,
                    includeCallableContracts,
                    includeAllPositions,
                    acceptProjection
                )
        }

        private func GetSourceInterfaceHierarchy(source TypeSymbol) sequence[InterfaceSymbol] {
            if source is InterfaceSymbol sourceInterface {
                for candidate in sourceInterface.SelfAndAllBaseInterfaces() {
                    yield candidate
                }
            } else if source is StructSymbol sourceClass {
                for level in GetStructHierarchy(sourceClass) {
                    for implemented in level.Interfaces {
                        for candidate in implemented.SelfAndAllBaseInterfaces() {
                            yield candidate
                        }
                    }
                }
            }
        }

        /// #4420: projects [`from`](paramref)'s element positions onto the
        /// generic definition of [`to`](paramref), when that definition is a
        /// base type or interface of the source's (or an array-compatible
        /// interface of an array or slice source). The positions are the source's
        /// own, read through (cref:TypeSymbol.GetElementPositions), so a
        /// nested `T!` survives the projection; a CLR-shape projection would
        /// erase it.
        /// @param from The conversion source.
        /// @param to The conversion target.
        /// @param projected The source's arguments at the target's definition.
        /// @param targetArguments The target's arguments.
        /// @param includeCallableContracts Include inferred optional callable contracts.
        /// @param includeAllPositions Project stated-nullability positions even when no platform or optional contract exists.
        /// @param acceptProjection Select a projection, or continue through the remaining constructed views.
        /// @returns `true` when a projection was found.
        internal func TryProjectTypeArgumentsToSupertype(
            from TypeSymbol?,
            to TypeSymbol?,
            out projected ImmutableArray[TypeSymbol],
            out targetArguments ImmutableArray[TypeSymbol],
            includeCallableContracts bool = false,
            includeAllPositions bool = false,
            acceptProjection Func[ImmutableArray[TypeSymbol], bool]? = nil
        ) bool {
            var from = from
            var to = to
            projected = ImmutableArray[TypeSymbol].Empty
            targetArguments = ImmutableArray[TypeSymbol].Empty
            from = UnwrapPlatformAndNullable(from)
            to = UnwrapPlatformAndNullable(to)
            if from == nil || to == nil || IsValueTypeLikeFrom(to) {
                return false
            }
            if (includeCallableContracts || includeAllPositions) && to is InterfaceSymbol targetInterface {
                for candidate in GetSourceInterfaceHierarchy(from) {
                    if object.ReferenceEquals(
                        candidate.Definition ?? candidate,
                        targetInterface.Definition ?? targetInterface
                    ) {
                        projected = GetEffectiveInterfaceTypeArguments(candidate)
                        targetArguments = GetEffectiveInterfaceTypeArguments(targetInterface)
                        if projected.Length == targetArguments.Length && (acceptProjection?.Invoke(projected) ?? true) {
                            return true
                        }
                    }
                }
                return false
            }
            // A same-compilation G# base class has no CLR type while binding.
            // Reuse the same symbolic hierarchy projection as the ordinary class
            // upcast so rule 3 sees `Parent[string!]`, not the erased match that
            // DerivesFromConstructed intentionally uses for runtime identity.
            if from is StructSymbol sourceClass && to is StructSymbol targetClass {
                let effectiveTargetArguments = GetEffectiveStructTypeArguments(targetClass)
                if !effectiveTargetArguments.IsDefaultOrEmpty &&
                    TryProjectConstructedBaseArguments(sourceClass, targetClass, out projected) &&
                    projected.Length == effectiveTargetArguments.Length &&
                    (
                        includeAllPositions ||
                            AnyContainsPlatformType(projected) ||
                            AnyContainsPlatformType(effectiveTargetArguments) ||
                            (
                                includeCallableContracts &&
                                    (
                                        projected.Any(FunctionTypeSymbol.ContainsOptionalContract) ||
                                            effectiveTargetArguments.Any(FunctionTypeSymbol.ContainsOptionalContract)
                                    )
                            )
                    ) {
                    targetArguments = effectiveTargetArguments
                    return acceptProjection?.Invoke(projected) ?? true
                }
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                to,
                out var metaTargetDef,
                out var metaTargetArgs
            ) &&
                !metaTargetArgs.IsDefaultOrEmpty {
                let metaPositions = ConversionMetadataHelpers.GetElementPositions(from)
                if !includeAllPositions && metaPositions.IsDefaultOrEmpty && !AnyContainsPlatformType(metaTargetArgs) {
                    return false
                }
                if !includeAllPositions &&
                    !AnyContainsPlatformType(metaPositions) &&
                    !AnyContainsPlatformType(metaTargetArgs) &&
                    (
                        !includeCallableContracts ||
                            (
                                !metaPositions.Any(FunctionTypeSymbol.ContainsOptionalContract) &&
                                    !metaTargetArgs.Any(FunctionTypeSymbol.ContainsOptionalContract)
                            )
                    ) {
                    return false
                }
                targetArguments = metaTargetArgs
                let metaSourceIsArray = (from is SliceTypeSymbol or ArrayTypeSymbol) ||
                    (from is MetadataArrayTypeSymbol metaArr && metaArr.IsVector)
                if metaSourceIsArray {
                    if targetArguments.Length == 1 &&
                        metaPositions.Length == 1 &&
                        ConversionMetadataHelpers.IsSzArrayGenericInterfaceDefinition(metaTargetDef) {
                        projected = metaPositions
                        return acceptProjection?.Invoke(projected) ?? true
                    }
                    return false
                }
                for superArgs in ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(from, metaTargetDef) {
                    projected = superArgs
                    if projected.Length == targetArguments.Length && (acceptProjection?.Invoke(projected) ?? true) {
                        return true
                    }
                }
                return false
            }
            if !TryGetConstructedGenericArguments(to, out targetArguments, out var targetClr) ||
                targetArguments.IsDefaultOrEmpty ||
                !(targetClr != nil && targetClr.IsGenericType == true) {
                return false
            }
            let targetDefinition = if targetClr.IsGenericTypeDefinition {
                targetClr
            } else {
                targetClr.GetGenericTypeDefinition()
            }
            let positions = ConversionMetadataHelpers.GetElementPositions(from)
            if positions.IsDefaultOrEmpty && !includeAllPositions {
                return false
            }
            // Hot path: ordinary generic upcasts carry no platform position, so
            // decline before any hierarchy walk. The vectors are checked rather
            // than the outer types, because a flags-annotated array hides its
            // element from the outer-type test.
            if !includeAllPositions &&
                !AnyContainsPlatformType(positions) &&
                !AnyContainsPlatformType(targetArguments) &&
                (
                    !includeCallableContracts ||
                        (
                            !positions.Any(FunctionTypeSymbol.ContainsOptionalContract) &&
                                !targetArguments.Any(FunctionTypeSymbol.ContainsOptionalContract)
                        )
                ) {
                return false
            }
            // Mixed handle-backed source against a legacy constructed generic or alias target: project through
            // metadata hierarchy while retaining `targetArguments` contracts for #4321 enforcement.
            if ConversionMetadataHelpers.IsHandleBackedType(from) &&
                ConversionMetadataHelpers.TryGetSharedImageSetAndContext(from, to, out var projSet, out var projCtx) &&
                ConversionMetadataHelpers.TryResolveMetadataDefinitionForTarget(
                    projSet,
                    projCtx,
                    to,
                    out var projTargetDef
                ) {
                for superArgs in ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(from, projTargetDef) {
                    projected = superArgs
                    if projected.Length == targetArguments.Length && (acceptProjection?.Invoke(projected) ?? true) {
                        return true
                    }
                }
                return false
            }
            // A same-compilation G# interface has no ClrType either; its
            // substituted `BaseClrInterfaces` (across its base interfaces) are
            // what admit the ordinary upcast.
            if from is InterfaceSymbol sourceInterface {
                for level in sourceInterface.SelfAndAllBaseInterfaces() {
                    for implemented in level.BaseClrInterfaces {
                        if implemented != nil &&
                            TryProjectOntoImportedSupertype(
                                implemented,
                                to,
                                targetDefinition,
                                targetArguments,
                                out projected,
                                out var interfaceTargetArguments,
                                includeCallableContracts,
                                includeAllPositions,
                                acceptProjection
                            ) {
                            targetArguments = interfaceTargetArguments
                            return true
                        }
                    }
                }
                return false
            }
            // A same-compilation G# class has no ClrType while binding. Its
            // substituted `ImplementedClrInterfaces` are what admit the ordinary
            // upcast, and they carry the symbolic arguments (a `Repo[string!]`'s
            // `IEnumerable[string!]`), so project through them.
            if from is StructSymbol sourceStruct {
                for level in GetStructHierarchy(sourceStruct) {
                    // The level's substituted imported supertypes: each directly
                    // implemented CLR interface, and the imported base class.
                    // Each either IS the target's definition or reaches it
                    // through its own CLR hierarchy (`IChild<T> : IEnumerable<T>`,
                    // `Base<T> : List<T>`), which the imported arm below walks;
                    // they are imported symbols, so this recursion is one level.
                    let importedSupertypes = if level.ImportedBaseType is {} importedBase {
                        level.ImplementedClrInterfaces.Add(importedBase)
                    } else {
                        level.ImplementedClrInterfaces
                    }
                    for implemented in importedSupertypes {
                        if implemented != nil &&
                            TryProjectOntoImportedSupertype(
                                implemented,
                                to,
                                targetDefinition,
                                targetArguments,
                                out projected,
                                out var classTargetArguments,
                                includeCallableContracts,
                                includeAllPositions,
                                acceptProjection
                            ) {
                            targetArguments = classTargetArguments
                            return true
                        }
                    }
                    for sourceInterface in level.Interfaces {
                        for baseInterface in sourceInterface.SelfAndAllBaseInterfaces() {
                            for implemented in baseInterface.BaseClrInterfaces {
                                if implemented != nil &&
                                    TryProjectOntoImportedSupertype(
                                        implemented,
                                        to,
                                        targetDefinition,
                                        targetArguments,
                                        out projected,
                                        out var interfaceTargetArguments,
                                        includeCallableContracts,
                                        includeAllPositions,
                                        acceptProjection
                                    ) {
                                    targetArguments = interfaceTargetArguments
                                    return true
                                }
                            }
                        }
                    }
                }
                return false
            }
            let sourceIsArray = (from is SliceTypeSymbol or ArrayTypeSymbol) ||
                ConversionMetadataHelpers.IsSzArrayType(from)
            if sourceIsArray {
                if targetArguments.Length == 1 && positions.Length == 1 && IsArrayElementInterface(targetDefinition) {
                    projected = positions
                    return acceptProjection?.Invoke(projected) ?? true
                }
                return false
            }
            // Preserve nullability stated on imported base and interface type arguments
            // for closed, symbolic, and open receivers through the single hierarchy funnel.
            if includeAllPositions && MemberLookup.GetProjectionReceiverImportedType(from) != nil {
                for declaredArguments in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(
                    from,
                    targetDefinition
                ) {
                    projected = declaredArguments
                    if projected.Length == targetArguments.Length && (acceptProjection?.Invoke(projected) ?? true) {
                        return true
                    }
                }
                return false
            }
            let sourceClr = if from is ImportedTypeSymbol{OpenDefinition: {} importedOpen} {
                importedOpen
            } else if from is MapTypeSymbol && !MetadataTypeSymbolQueries.HasLegacyClrType(from) {
                typeof(Dictionary[_, _])
            } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(from, out var legacySourceClr) {
                legacySourceClr
            } else {
                nil
            }
            if !(sourceClr != nil && sourceClr.IsGenericType == true) {
                return false
            }
            let sourceDefinition = if sourceClr.IsGenericTypeDefinition {
                sourceClr
            } else {
                sourceClr.GetGenericTypeDefinition()
            }
            if sourceDefinition.GetGenericArguments().Length != positions.Length {
                return false
            }
            // The source's own definition is a valid projection too: a
            // metadata-backed `IEnumerable[string!]!` against `IEnumerable[object]`
            // compares closed CLR types that differ (`<string>` vs `<object>`),
            // so the same-shape comparison declines it, and the variance check
            // below only ever sees the flag-stripped `string`.
            if ClrTypeUtilities.AreSame(sourceDefinition, targetDefinition) {
                // Compare against the target's own positions: a magic collection
                // (`map[K, V?]`) reports nullability-erased constructed arguments,
                // which would turn rule 2's legal `string! -> string?` into an
                // apparent `string! -> string`.
                projected = positions
                targetArguments = to.GetElementPositions()
                return positions.Length == targetArguments.Length && (acceptProjection?.Invoke(projected) ?? true)
            }
            for candidate in SupertypesOf(sourceDefinition) {
                var candidateDefinition Type
                var candidateArguments []Type
                try {
                    if !candidate.IsGenericType {
                        continue
                    }
                    candidateDefinition = if candidate.IsGenericTypeDefinition {
                        candidate
                    } else {
                        candidate.GetGenericTypeDefinition()
                    }
                    candidateArguments = candidate.GetGenericArguments()
                } catch (NotSupportedException) {
                    continue
                }
                if !ClrTypeUtilities.AreSame(candidateDefinition, targetDefinition) ||
                    candidateArguments.Length != targetArguments.Length {
                    continue
                }
                // Project every supertype argument through the source's symbolic
                // positions. The nullability-free funnel is appropriate here:
                // these are hierarchy shapes, not signature positions with
                // declaration nullability to merge. It also recursively preserves
                // platform holes inside composite arguments such as `List<T>`.
                let builder = ImmutableArray.CreateBuilder[TypeSymbol](candidateArguments.Length)
                for argument in candidateArguments {
                    builder.Add(
                        MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                            argument,
                            sourceDefinition,
                            positions,
                            NullabilityFreeReason.TypeStructure
                        )
                    )
                }
                projected = builder.MoveToImmutable()
                if acceptProjection?.Invoke(projected) ?? true {
                    return true
                }
            }
            return false
        }

        // CLR reference assignability that also admits a variant view of an implemented
        // interface or base type, at every nesting level: `IReadOnlyList<IReadOnlyList<string>>`
        // is an `IEnumerable<IEnumerable<string>>` reference.
        private func IsClrReferenceViewAssignable(target Type, source Type) bool {
            if ClrTypeUtilities.IsAssignableByName(target, source) {
                return true
            }
            if !target.IsGenericType || target.IsGenericTypeDefinition || ClrTypeUtilities.SafeIsValueType(source) {
                return false
            }
            let definition = target.GetGenericTypeDefinition()
            if source.IsGenericType &&
                ClrTypeUtilities.AreSame(source.GetGenericTypeDefinition(), definition) &&
                AreClrVariantArgumentsAssignable(target, source) {
                return true
            }
            for implemented in ClrTypeUtilities.SafeGetInterfaces(source) {
                if implemented.IsGenericType &&
                    ClrTypeUtilities.AreSame(implemented.GetGenericTypeDefinition(), definition) &&
                    AreClrVariantArgumentsAssignable(target, implemented) {
                    return true
                }
            }
            return false
        }

        private func AreClrVariantArgumentsAssignable(target Type, source Type) bool {
            let parameters = target.GetGenericTypeDefinition().GetGenericArguments()
            let targetArguments = target.GetGenericArguments()
            let sourceArguments = source.GetGenericArguments()
            if parameters.Length != targetArguments.Length || targetArguments.Length != sourceArguments.Length {
                return false
            }
            for var i = 0; i < parameters.Length; i++ {
                if ClrTypeUtilities.AreSame(targetArguments[i], sourceArguments[i]) {
                    continue
                }
                if ClrTypeUtilities.SafeIsValueType(targetArguments[i]) ||
                    ClrTypeUtilities.SafeIsValueType(sourceArguments[i]) {
                    return false
                }
                let variance = parameters[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                if variance == GenericParameterAttributes.Covariant &&
                    IsClrReferenceViewAssignable(targetArguments[i], sourceArguments[i]) {
                    continue
                }
                if variance == GenericParameterAttributes.Contravariant &&
                    IsClrReferenceViewAssignable(sourceArguments[i], targetArguments[i]) {
                    continue
                }
                return false
            }
            return true
        }

        // Whether the same-shape comparison of (cref:TryClassifyPlatformTypeArgumentMismatch)
        // relates exactly these argument pairs, so the supertype projection adds no decision.
        private func IsSameShapeComparison(
            from TypeSymbol,
            to TypeSymbol,
            projected ImmutableArray[TypeSymbol],
            supertypeArguments ImmutableArray[TypeSymbol]
        ) bool {
            if !TryGetPlatformArgumentPairs(from, to, out var fromArguments, out var toArguments) ||
                fromArguments.Length != projected.Length ||
                toArguments.Length != supertypeArguments.Length {
                return false
            }
            for var i = 0; i < projected.Length; i++ {
                if !IsSameArgumentContract(fromArguments[i], projected[i]) ||
                    !IsSameArgumentContract(toArguments[i], supertypeArguments[i]) {
                    return false
                }
            }
            return true
        }

        private func IsSameArgumentContract(a TypeSymbol, b TypeSymbol) bool -> object.ReferenceEquals(a, b) ||
            HaveIdenticalTypeArgumentContracts(a, b)

        private func IsProjectedPlatformArgumentIllegal(
            projected TypeSymbol,
            target TypeSymbol,
            container TypeSymbol?,
            index int32,
            out rejectsImportedParameter bool,
            out isUnrelated bool,
            out isIncompatible bool,
            out relation PlatformArgumentRelation
        ) bool {
            relation = RelatePlatformViewArgument(container, index, projected, target)
            isUnrelated = relation == PlatformArgumentRelation.Unrelated
            isIncompatible = relation == PlatformArgumentRelation.Incompatible
            rejectsImportedParameter = relation == PlatformArgumentRelation.IllegalFromPlatform ||
                relation == PlatformArgumentRelation.IllegalMixed ||
                relation == PlatformArgumentRelation.Incompatible
            if !IsIllegalPlatformArgumentRelation(relation) {
                return false
            }
            if relation == PlatformArgumentRelation.Incompatible {
                return true
            }
            // Same-shape arguments are rule 3's direct aliasing case. Different
            // shapes need their own supertype projection: `List<string!>` to
            // `IReadOnlyList<string>` exposes the platform element and is unsafe,
            // while `List<string!>` to `object` hides it and is an ordinary safe
            // covariance step.
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(projected, target) {
                return true
            }
            return TryClassifyPlatformTypeArgumentMismatch(
                projected,
                target,
                out var nested,
                out rejectsImportedParameter
            ) &&
                !nested.IsImplicit
        }

        /// Issue #6394: reports whether a value-tuple argument in a variant interface slot
        /// widens only by the tuple rule that top-level tuple conversions use.
        /// @remarks CLR variance does not apply to a value-type argument, but a tuple pair that
        /// differs only in element reference nullability is one runtime type, so the view
        /// needs no variance conversion. An `out` slot reads whole tuples, so the source tuple
        /// must widen to the target tuple; an `in` slot writes whole tuples, so the target
        /// tuple must widen to the source tuple. Each element uses
        /// (cref:IsRepresentationPreservingTupleWidening), so a nested invariant container
        /// (`(int32, List[string])` against `(int32, List[string?])`) is still rejected.
        /// A nullable value tuple is not a tuple shape here, and stays with the invariant relation.
        /// @param variance The declared variance of the slot; must not be `None`.
        /// @param source The source view's argument.
        /// @param target The target view's argument.
        /// @returns `true` when the pair is a sound tuple widening for the slot.
        private func IsVariantTupleArgumentWidening(
            variance TypeParameterVariance,
            source TypeSymbol,
            target TypeSymbol
        ) bool {
            let from = if variance == TypeParameterVariance.In { target } else { source }
            let to = if variance == TypeParameterVariance.In { source } else { target }
            return TupleTypeSymbol.TryGetTupleShape(from, out var fromElements) &&
                TupleTypeSymbol.TryGetTupleShape(to, out var toElements) &&
                IsRepresentationPreservingTupleWidening(fromElements, toElements)
        }

        // Only a container view uses declaration-site variance. Nested invariant arguments retain all stated contracts.
        private func RelatePlatformViewArgument(
            container TypeSymbol?,
            index int32,
            source TypeSymbol,
            target TypeSymbol
        ) PlatformArgumentRelation {
            let unwrappedContainer = UnwrapPlatformAndNullable(container)
            var variance = TypeParameterVariance.None
            if unwrappedContainer is InterfaceSymbol sourceInterface {
                let definition = sourceInterface.Definition ?? sourceInterface
                let ownIndex = index - StructSymbol.CollectEnclosingTypeParameters(definition).Length
                let parameters = definition.DeclaredTypeParameters
                if ownIndex >= 0 && ownIndex < parameters.Length {
                    variance = parameters[ownIndex].Variance
                }
            } else if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                unwrappedContainer,
                out var metaDefinition,
                out _
            ) &&
                metaDefinition.IsInterface {
                variance = ConversionMetadataHelpers.GetMetadataTypeParameterVariance(metaDefinition, index)
            } else if TryGetConstructedGenericShape(unwrappedContainer, out var definition, out _) &&
                definition != nil &&
                definition.IsInterface {
                let parameters = definition.GetGenericArguments()
                if index < parameters.Length {
                    variance = switch parameters[index].GenericParameterAttributes & GenericParameterAttributes
                        .VarianceMask {
                        case GenericParameterAttributes.Covariant: TypeParameterVariance.Out
                        case GenericParameterAttributes.Contravariant: TypeParameterVariance.In
                        default: TypeParameterVariance.None
                    }
                }
            }
            if variance != TypeParameterVariance.None {
                if HaveIdenticalTypeArgumentContracts(source, target) {
                    return PlatformArgumentRelation.Same
                }
                if IsVariantTupleArgumentWidening(variance, source, target) {
                    return PlatformArgumentRelation.Widening
                }
                if IsReferenceTypeArgument(source) && IsReferenceTypeArgument(target) {
                    if IsRejectedFixedArrayShapeMismatch(source, target) {
                        return PlatformArgumentRelation.Incompatible
                    }
                    let from = if variance == TypeParameterVariance.In { target } else { source }
                    let to = if variance == TypeParameterVariance.In { source } else { target }
                    // Symbolic tuple positions can erase a known CLR family. Prove the actual reference view first.
                    if !ContainsOpenElement(from) && !ContainsOpenElement(to) {
                        if (
                            ConversionMetadataHelpers.IsHandleBackedType(from) ||
                                ConversionMetadataHelpers.IsHandleBackedType(to)
                        ) &&
                            !ConversionMetadataHelpers.IsMetadataAssignableTo(from, to) {
                            let sameInvariantMetaClass = ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                                from,
                                out var fromMetaOpen,
                                out _
                            ) &&
                                ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                                    to,
                                    out var toMetaOpen,
                                    out _
                                ) &&
                                MetadataTypeSymbolQueries.AreSameDefinition(fromMetaOpen, toMetaOpen) &&
                                !IsInterfaceLikeType(from)
                            return if ContainsPlatformType(from) ||
                                ContainsPlatformType(to) ||
                                ContainsPlatformType(container) ||
                                sameInvariantMetaClass {
                                PlatformArgumentRelation.Incompatible
                            } else {
                                PlatformArgumentRelation.Unrelated
                            }
                        }
                        if MetadataTypeSymbolQueries.TryGetLegacyClrType(from, out var sourceClr) &&
                            MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var targetClr) &&
                            !sourceClr.IsGenericTypeDefinition &&
                            !targetClr.IsGenericTypeDefinition &&
                            !IsClrReferenceViewAssignable(targetClr, sourceClr) {
                            let sameInvariantGenericClass = TryGetConstructedGenericShape(
                                from,
                                out var fromOpen,
                                out _
                            ) &&
                                TryGetConstructedGenericShape(to, out var toOpen, out _) &&
                                ClrTypeUtilities.AreSame(fromOpen, toOpen) &&
                                !IsInterfaceLikeType(from)
                            return if ContainsPlatformType(from) ||
                                ContainsPlatformType(to) ||
                                ContainsPlatformType(container) ||
                                sameInvariantGenericClass {
                                PlatformArgumentRelation.Incompatible
                            } else {
                                PlatformArgumentRelation.Unrelated
                            }
                        }
                    }
                    // One classification and nominal proof decide the variant slot.
                    if IsVarianceArgumentCompatible(from, to, allowPlatformNilCheck: false) &&
                        IsReferenceLikeSlot(from) &&
                        IsReferenceLikeSlot(to) {
                        return PlatformArgumentRelation.Widening
                    }
                    return if ProvesNominalReference(from, to) {
                        PlatformArgumentRelation.Incompatible
                    } else {
                        PlatformArgumentRelation.Unrelated
                    }
                }
            }
            return RelatePlatformArguments(source, target)
        }

        /// The corresponding <b>argument positions</b> of two types, when the two
        /// are the same constructed shape, with their reference nullability
        /// intact.
        ///
        /// Both sides are taken together on purpose. The question ADR-0186 §3
        /// rule 3 asks is not "what are this type's arguments" but "are these two
        /// the same container, and if so which positions correspond" — and
        /// answering it one type at a time is what made the first version of this
        /// arm miss every <b>magic collection</b>. A slice, a fixed array, a
        /// rectangular array and a map are containers with element positions
        /// exactly as a constructed generic is, but none of them carries
        /// (cref:TypeSymbol.ConstructedTypeArguments) or
        /// (cref:ImportedTypeSymbol.TypeArguments), so the per-type helper
        /// declined for all four and the pair fell through to an equivalence arm
        /// that answered <em>identity</em>. The measured consequence: an oblivious
        /// `string[]` holding a null assigned into a bare `[]string`
        /// compiled with no check at all — strictly worse than the status quo,
        /// where the same program is rejected outright.
        ///
        /// Requiring the same <em>kind</em> on both sides, not merely the same
        /// CLR type, is load-bearing: `[]T` and `[N]T` are both backed
        /// by `T[]` (issue #3962), so a CLR comparison alone would treat
        /// `[3]string!` and `[]string` as one container.
        ///
        /// A pair this cannot compare is <b>declined</b>, never rejected. That is
        /// the difference between the caller that decides a whole conversion —
        /// which must leave `[]string! -> object` and
        /// `[]string! -> IEnumerable[string]` to the ordinary upcast arms
        /// — and the nested walk, which has already established that the two
        /// types are the same shape before it recurses.
        ///
        /// Scope is deliberately the four <em>invariant, mutable</em> container
        /// kinds plus constructed generics. `sequence[T]`,
        /// `asyncSequence[T]` and `chan[T]` are omitted: their element
        /// positions are read-only or direction-typed, so §3's write-direction
        /// soundness argument does not apply to them and applying it anyway would
        /// reject legitimate covariant conversions.
        /// @param from The source type.
        /// @param to The target type.
        /// @param fromArguments The source's argument positions.
        /// @param toArguments The target's corresponding positions.
        /// @returns `true` when the two are the same constructed shape.
        private func TryGetPlatformArgumentPairs(
            from TypeSymbol?,
            to TypeSymbol?,
            out fromArguments ImmutableArray[TypeSymbol],
            out toArguments ImmutableArray[TypeSymbol]
        ) bool {
            var from = from
            var to = to
            fromArguments = ImmutableArray[TypeSymbol].Empty
            toArguments = ImmutableArray[TypeSymbol].Empty
            from = UnwrapPlatformAndNullable(from)
            to = UnwrapPlatformAndNullable(to)
            if from == nil || to == nil {
                return false
            }
            let fromKind = TryGetCompositeContainerElements(from, out var fromElements)
            let toKind = TryGetCompositeContainerElements(to, out var toElements)
            if fromKind != CompositeContainerKind.None && toKind != CompositeContainerKind.None {
                if fromKind != toKind ||
                    fromElements.Length != toElements.Length ||
                    !HaveSameCompositeContainerShape(from, to) {
                    return false
                }
                fromArguments = fromElements
                toArguments = toElements
                return true
            }
            if MapTypeSymbol.TryGetMapShape(from, out var fromKey, out var fromValue) &&
                MapTypeSymbol.TryGetMapShape(to, out var toKey, out var toValue) {
                fromArguments = ImmutableArray.Create(fromKey, fromValue)
                toArguments = ImmutableArray.Create(toKey, toValue)
                return true
            }
            if ChannelTypeSymbol.TryGetChannelShape(from, out var fromChannelElement, out var fromDirection, out _) &&
                ChannelTypeSymbol.TryGetChannelShape(
                    to,
                    out var toChannelElement,
                    out var toDirection,
                    out var toConstructed
                ) &&
                !toConstructed &&
                (fromDirection == toDirection || fromDirection == ChannelDirection.Both) {
                fromArguments = ImmutableArray.Create(fromChannelElement)
                toArguments = ImmutableArray.Create(toChannelElement)
                return true
            }
            if (from.StripToBareShape() is TupleTypeSymbol || to.StripToBareShape() is TupleTypeSymbol) &&
                IsTupleTypeArgumentPair(from, to) {
                let tupleFrom = from.GetElementPositions()
                let tupleTo = to.GetElementPositions()
                if tupleFrom.Length == 0 || tupleFrom.Length != tupleTo.Length {
                    return false
                }
                fromArguments = tupleFrom
                toArguments = tupleTo
                return true
            }
            if from is InterfaceSymbol fromInterface &&
                to is InterfaceSymbol toInterface &&
                object.ReferenceEquals(
                    fromInterface.Definition ?? fromInterface,
                    toInterface.Definition ?? toInterface
                ) {
                let ifaceFromArgs = GetEffectiveInterfaceTypeArguments(fromInterface)
                let ifaceToArgs = GetEffectiveInterfaceTypeArguments(toInterface)
                if ifaceFromArgs.Length == 0 || ifaceFromArgs.Length != ifaceToArgs.Length {
                    return false
                }
                fromArguments = ifaceFromArgs
                toArguments = ifaceToArgs
                return true
            }
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(
                from,
                out var fromMetaDef,
                out var fromMetaArgs
            ) &&
                ConversionMetadataHelpers.TryGetMetadataConstructedShape(to, out var toMetaDef, out var toMetaArgs) &&
                fromMetaArgs.Length > 0 &&
                fromMetaArgs.Length == toMetaArgs.Length &&
                MetadataTypeSymbolQueries.AreSameDefinition(fromMetaDef, toMetaDef) {
                fromArguments = fromMetaArgs
                toArguments = toMetaArgs
                return true
            }
            if !TryGetConstructedGenericShape(from, out var fromOpen, out var fromGeneric) ||
                !TryGetConstructedGenericShape(to, out var toOpen, out var toGeneric) ||
                fromGeneric.Length == 0 ||
                fromGeneric.Length != toGeneric.Length ||
                !ClrTypeUtilities.AreSame(fromOpen, toOpen) {
                return false
            }
            fromArguments = fromGeneric
            toArguments = toGeneric
            return true
        }

        /// Strips the two top-level reference-nullability wrappers.
        ///
        /// Both come off because this walk answers a question about ARGUMENT
        /// positions only; the outer wrapper is decided by the surrounding arms,
        /// which have already run or are about to. Leaving a `T?` on would
        /// make `C[T!] -> C[T?]?` look like a pair with no comparable
        /// arguments and so reject the one conversion §3 permits.
        /// @param type The type to strip.
        /// @returns The type beneath any platform/nullable wrappers.
        private func UnwrapPlatformAndNullable(type TypeSymbol?) TypeSymbol? -> type?.UnwrapAnyNullability()

        private func IsDelegateConformanceBoundary(type TypeSymbol?) bool -> ConversionMetadataHelpers.IsDelegateType(
            UnwrapPlatformAndNullable(type)
        )

        @ThreadStatic
        private var activeVarianceCache Dictionary[TypeSymbol, Dictionary[TypeSymbol, int32]]?

        internal func IsVarianceArgumentCompatible(
            source TypeSymbol,
            target TypeSymbol,
            allowPlatformNilCheck bool
        ) bool {
            let previous = activeVarianceCache
            let cache = previous ??
                Dictionary[TypeSymbol, Dictionary[TypeSymbol, int32]](ReferenceEqualityComparer.Instance)
            activeVarianceCache = cache
            try {
                if !cache.TryGetValue(source, out var targets) {
                    targets = Dictionary[TypeSymbol, int32](ReferenceEqualityComparer.Instance)
                    cache.Add(source, targets)
                }
                let prior = targets.GetValueOrDefault(target)
                // Cache the two platform-check policies independently for this recursion.
                let computed = if allowPlatformNilCheck { 4 } else { 1 }
                let accepted = computed << 1
                if (prior & computed) != 0 {
                    return (prior & accepted) != 0
                }
                let result = ComputeVarianceArgumentCompatibility(source, target, allowPlatformNilCheck)
                targets[target] = targets.GetValueOrDefault(target) | computed | (if result { accepted } else { 0 })
                return result
            } finally {
                activeVarianceCache = previous
            }
        }

        private func ComputeVarianceArgumentCompatibility(
            source TypeSymbol,
            target TypeSymbol,
            allowPlatformNilCheck bool
        ) bool {
            if !IsReferenceTypeArgument(source) || !IsReferenceTypeArgument(target) {
                return false
            }
            switch source.ReferenceNullability {
                case ReferenceNullabilityKind.Nullable {
                    if target.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                        return false
                    }
                }
                case ReferenceNullabilityKind.Platform {
                    if !allowPlatformNilCheck && target.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                        return false
                    }
                }
                default { }
            }
            let bareSource = source.StripToBareShape()
            let bareTarget = target.StripToBareShape()
            let isMatching1DArray = OneDimensionalArrayElement(bareSource) != nil &&
                OneDimensionalArrayElement(bareTarget) != nil &&
                !IsRejectedFixedArrayShapeMismatch(bareSource, bareTarget)
            let isMatchingRectArray = bareSource is RectangularArrayTypeSymbol srcRect &&
                bareTarget is RectangularArrayTypeSymbol dstRect &&
                srcRect.Rank == dstRect.Rank
            if isMatching1DArray || isMatchingRectArray {
                let sourcePositions = source.GetElementPositions()
                let targetPositions = target.GetElementPositions()
                let sourceElem = if sourcePositions.Length == 1 {
                    sourcePositions[0]
                } else if isMatching1DArray {
                    OneDimensionalArrayElement(bareSource)
                } else {
                    default(TypeSymbol?)
                }
                let targetElem = if targetPositions.Length == 1 {
                    targetPositions[0]
                } else if isMatching1DArray {
                    OneDimensionalArrayElement(bareTarget)
                } else {
                    default(TypeSymbol?)
                }
                if sourceElem == nil || targetElem == nil {
                    return false
                }
                if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceElem, targetElem) {
                    let relation = RelatePlatformArguments(sourceElem, targetElem)
                    return relation is PlatformArgumentRelation.Same or PlatformArgumentRelation.Widening
                }
                let elementNullabilityCompatible = sourceElem.ReferenceNullability == targetElem.ReferenceNullability ||
                    (
                        sourceElem.ReferenceNullability == ReferenceNullabilityKind.Platform &&
                            targetElem.ReferenceNullability == ReferenceNullabilityKind.Nullable
                    )
                return elementNullabilityCompatible &&
                    IsVarianceArgumentCompatible(sourceElem, targetElem, allowPlatformNilCheck)
            }
            // Classification already related nested arguments; only the nominal proof is added for this pair.
            // Only an implicit relation counts, so the checked-reference fallback is not probed here.
            // That probe re-classifies the pair, and each nested position doubled the work (#4321).
            let conversion = ClassifyCore(
                source,
                target,
                allowStructuralProjection: true,
                allowExplicitReference: false,
                areReferences: true
            )
            return conversion.Exists &&
                conversion.IsImplicit &&
                !conversion.IsStructuralProjection &&
                (allowPlatformNilCheck || !conversion.RequiresPlatformNilCheck) &&
                ProvesNominalReference(source, target)
        }

        /// The element positions of a magic collection, <b>with the nullability
        /// the reader gives them</b>.
        ///
        /// The array arms deliberately go through
        /// (cref:NullabilityAnnotatedTypeSymbol.GetTypeArgumentSymbolForClrType)
        /// rather than reconstructing the element from the CLR type, because that
        /// accessor is <em>the same one an element READ uses</em>. It is what
        /// makes `obliviousArray()[0]` come back as `string!`, and this
        /// comparison has to agree with it: the whole question rule 3 asks is
        /// whether a read through the destination view would produce an unchecked
        /// non-null element, so the two must not derive the element type by
        /// different routes. (`GetTypeArgumentSymbol` is the GENERIC
        /// accessor and answers `TypeSymbol.Error` for an array — using it
        /// here is how the first attempt at this arm silently compared nothing.)
        /// @param type The candidate container.
        /// @param elements Its element positions, in order.
        /// @returns The container kind, or (cref:CompositeContainerKind.None).
        private func TryGetCompositeContainerElements(
            type TypeSymbol,
            out elements ImmutableArray[TypeSymbol]
        ) CompositeContainerKind {
            switch type {
                case slice is SliceTypeSymbol {
                    elements = ImmutableArray.Create(slice.ElementType)
                    return CompositeContainerKind.Slice
                }
                case array is ArrayTypeSymbol {
                    elements = ImmutableArray.Create(array.ElementType)
                    return CompositeContainerKind.FixedArray
                }
                case rectangular is RectangularArrayTypeSymbol {
                    elements = ImmutableArray.Create(rectangular.ElementType)
                    return CompositeContainerKind.Rectangular
                }
                case map_ is MapTypeSymbol {
                    elements = ImmutableArray.Create(map_.KeyType, map_.ValueType)
                    return CompositeContainerKind.Map
                }
                case TupleTypeSymbol {
                    elements = type.GetElementPositions()
                    return CompositeContainerKind.Tuple
                }
                case metaArr is MetadataArrayTypeSymbol when metaArr.IsVector {
                    elements = ImmutableArray.Create(metaArr.ElementType)
                    return CompositeContainerKind.Slice
                }
                case _ when type.HasNullabilityAnnotation &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var annotatedClr) &&
                    IsSingleDimensionArray(annotatedClr, out var annotatedElement) &&
                    type.TryGetAnnotatedTypeArgumentForClrType(annotatedElement, out var annotatedArg) {
                    elements = ImmutableArray.Create(annotatedArg)
                    return CompositeContainerKind.Slice
                }
                case imported is ImportedTypeSymbol when MetadataTypeSymbolQueries.TryGetLegacyClrType(
                    imported,
                    out var importedClr
                ) &&
                    IsSingleDimensionArray(importedClr, out var importedElement) {
                    elements = ImmutableArray.Create(
                        TypeSymbol.FromClrTypeWithoutNullability(importedElement, NullabilityFreeReason.TypeStructure)
                    )
                    return CompositeContainerKind.Slice
                }
                default {
                    elements = ImmutableArray[TypeSymbol].Empty
                    return CompositeContainerKind.None
                }
            }
        }

        /// Whether a CLR type is a rank-1 (SZ) array, and its element type.
        /// @param clrType The candidate CLR type.
        /// @param elementType The element type when it is.
        /// @returns `true` for a rank-1 array.
        private func IsSingleDimensionArray(clrType Type?, @NotNullWhen(true) out elementType Type?) bool {
            if clrType is {IsSZArray: true} array && array.GetElementType() is {} element {
                elementType = element
                return true
            }
            elementType = nil
            return false
        }

        /// Whether two same-kind containers agree on the part of their shape that
        /// is not an element type — a fixed array's length and a rectangular
        /// array's rank.
        /// @param from The source container.
        /// @param to The target container.
        /// @returns `true` when the non-element shape matches.
        private func HaveSameCompositeContainerShape(from TypeSymbol, to TypeSymbol) bool -> switch (from, to) {
            case {Item1: a is ArrayTypeSymbol, Item2: b is ArrayTypeSymbol}: a.Length == b.Length
            case {Item1: a is RectangularArrayTypeSymbol, Item2: b is RectangularArrayTypeSymbol}: a.Rank == b.Rank
            default: true
        }

        /// The constructed type arguments of [`type`](paramref) <b>with their
        /// reference nullability intact</b>, which is the one thing
        /// (cref:TypeSymbol.ConstructedTypeArguments) cannot supply (it
        /// rebuilds each argument from the erased CLR shape).
        /// @param type The constructed generic type.
        /// @param arguments The per-argument symbols.
        /// @param definition The outer CLR type, for the same-definition check.
        /// @returns `true` when the arguments could be read.
        private func TryGetConstructedGenericArguments(
            type TypeSymbol,
            out arguments ImmutableArray[TypeSymbol],
            out definition Type?
        ) bool {
            arguments = ImmutableArray[TypeSymbol].Empty
            definition = if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacyDef) {
                legacyDef
            } else {
                nil
            }
            if (type is SequenceTypeSymbol || type is AsyncSequenceTypeSymbol) &&
                SequenceTypeSymbol.TryGetEnumerableInterfaceShape(type, out definition, out var elementType) {
                arguments = ImmutableArray.Create(elementType)
                return true
            }
            if type.HasNullabilityAnnotation {
                if definition is not{IsGenericType: true, IsGenericTypeDefinition: false} annotatedClr {
                    return false
                }
                let count = annotatedClr.GetGenericArguments().Length
                let builder = ImmutableArray.CreateBuilder[TypeSymbol](count)
                for var i = 0; i < count; i++ {
                    builder.Add(if type.TryGetAnnotatedTypeArgument(i, out var arg) { arg } else { TypeSymbol.Error })
                }
                arguments = builder.MoveToImmutable()
                return true
            }
            if type is ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}} imported {
                arguments = imported.TypeArguments
                return true
            }
            // Tuple and Nullable<V> positions do not represent their CLR generic slots.
            if type.IsTupleType || type.IsValueTypeNullable {
                return false
            }
            let positions = type.GetElementPositions()
            if !positions.IsDefaultOrEmpty &&
                definition is {IsGenericType: true} constructed &&
                positions.Length == constructed.GetGenericArguments().Length {
                arguments = positions
                return true
            }
            if type.ConstructedTypeArguments.IsDefaultOrEmpty {
                return false
            }
            arguments = type.ConstructedTypeArguments
            return true
        }

        /// Whether a (cref:PlatformTypeSymbol) appears anywhere in
        /// [`type`](paramref)'s structure. This is the gate that makes every
        /// ADR-0186 §3 container arm provably inert while
        /// `--nullability=platform-types` is off, since nothing constructs a
        /// platform wrapper in that mode.
        /// @param type The type to scan.
        /// @returns `true` when the type mentions a platform type.
        private func ContainsPlatformType(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            var current = type
            for var depth = 0; depth < 8; depth++ {
                if current.ReferenceNullability == ReferenceNullabilityKind.Platform {
                    return true
                }
                if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    current = nullableUnderlying
                    continue
                }
                if current.HasNullabilityAnnotation {
                    break
                }
                switch current {
                    case s is SliceTypeSymbol {
                        current = s.ElementType
                        continue
                    }
                    case a is ArrayTypeSymbol {
                        current = a.ElementType
                        continue
                    }
                    case r is RectangularArrayTypeSymbol {
                        current = r.ElementType
                        continue
                    }
                    case p is PinnedTypeSymbol {
                        current = p.UnderlyingType
                        continue
                    }
                    case seq is SequenceTypeSymbol {
                        current = seq.ElementType
                        continue
                    }
                    case aseq is AsyncSequenceTypeSymbol {
                        current = aseq.ElementType
                        continue
                    }
                    case ch is ChannelTypeSymbol {
                        current = ch.ElementType
                        continue
                    }
                    case br is ByRefTypeSymbol {
                        current = br.PointeeType
                        continue
                    }
                    case ptr is PointerTypeSymbol {
                        current = ptr.PointeeType
                        continue
                    }
                    case it is ImportedTypeSymbol when !it.TypeArguments.IsDefaultOrEmpty {
                        if it.TypeArguments.Length == 1 {
                            current = it.TypeArguments[0]
                            continue
                        }
                        break
                    }
                    case MapTypeSymbol or FunctionTypeSymbol or FunctionPointerTypeSymbol or TupleTypeSymbol {
                        break
                    }
                    default {
                        return false
                    }
                }
                break
            }
            let pending = Stack[TypeSymbol]()
            let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            pending.Push(current)
            while pending.Count > 0 {
                let current = pending.Pop()
                if !visited.Add(current) {
                    continue
                }
                if current.ReferenceNullability == ReferenceNullabilityKind.Platform {
                    return true
                }
                if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                    for argument in current.GetElementPositions() {
                        pending.Push(argument)
                    }
                    pending.Push(annotatedBase)
                    continue
                }
                // `GetWrappedTypes` already yields an `ImportedTypeSymbol`'s type
                // arguments (its own arm does exactly that), so there is no
                // second loop here. There used to be, and while the visited set
                // now makes it merely redundant rather than exponential, a
                // duplicate traversal that looks load-bearing is worse than none.
                for wrapped in TypeSymbol.GetWrappedTypes(current) {
                    if wrapped != nil {
                        pending.Push(wrapped)
                    }
                }
            }
            return false
        }

        /// Issue #1088: compares two symbolic generic type arguments for identity,
        /// recovering same-compilation user types whose (cref:TypeSymbol.ClrType)
        /// has erased to `object` (or is `null`). Same-compilation
        /// symbols are identified by their defining symbols, not their simple names,
        /// so genuine negative conversions (e.g. `Channel[A]` → `Channel[B]`)
        /// still report GS0155.
        private func AreTypeArgumentsEquivalent(a TypeSymbol?, b TypeSymbol?) bool {
            var a = a
            var b = b
            if object.ReferenceEquals(a, b) {
                return true
            }
            if a == nil || b == nil {
                return false
            }
            // Native and imported ValueTuple spellings share identity, not conversions of their invariant elements.
            if IsTupleTypeArgumentPair(a, b) {
                return HaveIdenticalTypeArgumentContracts(a, b)
            }
            a = a.StripToBareShape()
            b = b.StripToBareShape()
            if a is TypeParameterSymbol || b is TypeParameterSymbol {
                return object.ReferenceEquals(a, b)
            }
            if a is FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol ||
                b is FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol {
                return ConversionMetadataHelpers.AreFunctionPointerContractsIdentical(
                    a,
                    b,
                    HaveIdenticalTypeArgumentContracts
                )
            }
            if a is PointerTypeSymbol || b is PointerTypeSymbol {
                return a is PointerTypeSymbol ptrA &&
                    b is PointerTypeSymbol ptrB &&
                    AreTypeArgumentsEquivalent(ptrA.PointeeType, ptrB.PointeeType)
            }
            if a is SliceTypeSymbol sliceA && b is SliceTypeSymbol sliceB {
                return AreTypeArgumentsEquivalent(sliceA.ElementType, sliceB.ElementType)
            }
            if a is ArrayTypeSymbol arrA && b is ArrayTypeSymbol arrB {
                return arrA.Length == arrB.Length && AreTypeArgumentsEquivalent(arrA.ElementType, arrB.ElementType)
            }
            if (TypeSymbol.ContainsMetadataRecoveredArray(a) || TypeSymbol.ContainsMetadataRecoveredArray(b)) &&
                OneDimensionalArrayElement(a) is {} elementA &&
                OneDimensionalArrayElement(b) is {} elementB {
                return AreTypeArgumentsEquivalent(elementA, elementB)
            }
            // After stripping, a remaining wrapper is value optionality: `Nullable<V>` is a different runtime argument than `V`.
            if a.IsStatedNullable || b.IsStatedNullable {
                return a.TryGetStatedNullableUnderlying(out var aValue) &&
                    b.TryGetStatedNullableUnderlying(out var bValue) &&
                    AreTypeArgumentsEquivalent(aValue, bValue)
            }
            if (a is FunctionTypeSymbol || b is FunctionTypeSymbol) &&
                TryGetNaturalDelegateShape(a, out var aDelegate, out var aDelegateArgs) &&
                TryGetNaturalDelegateShape(b, out var bDelegate, out var bDelegateArgs) {
                if !aDelegate.IsSameAs(bDelegate) || aDelegateArgs.Length != bDelegateArgs.Length {
                    return false
                }
                for var i = 0; i < aDelegateArgs.Length; i++ {
                    if !AreTypeArgumentsEquivalent(aDelegateArgs[i], bDelegateArgs[i]) {
                        return false
                    }
                }
                return true
            }
            // Nested generic arguments retain their symbolic shape through aliases
            // and annotation carriers instead of comparing erased CLR envelopes.
            if TryGetConstructedGenericShape(a, out _, out _) && TryGetConstructedGenericShape(b, out _, out _) {
                return AreConstructedGenericsIdentical(a, b)
            }
            let aIsNonSzRankOne = DeclarationBinder.TryGetRankOneNonSzArrayElementType(a, out var aNonSzElement)
            let bIsNonSzRankOne = DeclarationBinder.TryGetRankOneNonSzArrayElementType(b, out var bNonSzElement)
            if aIsNonSzRankOne || bIsNonSzRankOne {
                return aIsNonSzRankOne && bIsNonSzRankOne && AreTypeArgumentsEquivalent(aNonSzElement, bNonSzElement)
            }
            if (a is ImportedTypeSymbol{OpenDefinition: nil, TypeArguments: {IsDefaultOrEmpty: false}}) ||
                (b is ImportedTypeSymbol{OpenDefinition: nil, TypeArguments: {IsDefaultOrEmpty: false}}) {
                return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(a, b)
            }
            // Issue #3962: a fixed-length array `[N]T` is backed by the plain
            // SZ-array `T[]` — the SAME CLR type as `[]T` and as every other
            // length — so the CLR comparison below cannot tell `[3]int32`,
            // `[4]int32` and `[]int32` apart and would collapse three distinct G#
            // types into one. Whenever BOTH sides still carry their G#-native
            // array-shaped symbol (so the length, and array-vs-slice, is actually
            // known on both sides), compare them symbolically instead.
            //
            // The "both sides" requirement is the #3924 metadata-recovery rule: an
            // array that came back through reflection is an
            // `ImportedTypeSymbol(T[])`, and its length is gone beyond recovery —
            // no downstream comparison can reconstruct it, so such a pair keeps the
            // lenient CLR comparison rather than being rejected on information
            // neither side has.
            if IsFixedArrayShapeKnownOnBothSides(a, b) {
                return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(a, b)
            }
            let bareA = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(a) ?? a
            let bareB = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(b) ?? b
            if ConversionMetadataHelpers.TryGetMetadataConstructedShape(bareA, out var metaDefA, out var metaArgsA) &&
                ConversionMetadataHelpers.TryGetMetadataConstructedShape(bareB, out var metaDefB, out var metaArgsB) {
                if !MetadataTypeSymbolQueries.AreSameDefinition(metaDefA, metaDefB) ||
                    metaArgsA.Length != metaArgsB.Length {
                    return false
                }
                for var i = 0; i < metaArgsA.Length; i++ {
                    if !AreTypeArgumentsEquivalent(metaArgsA[i], metaArgsB[i]) {
                        return false
                    }
                }
                return true
            }
            if ConversionMetadataHelpers.IsHandleBackedType(bareA) ||
                ConversionMetadataHelpers.IsHandleBackedType(bareB) {
                return ConversionMetadataHelpers.AreSameTypeIdentity(bareA, bareB)
            }
            // Both arguments resolve to a real CLR type: compare those by name.
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(bareA, out var clrA) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(bareB, out var clrB) {
                return ClrTypeUtilities.AreSame(clrA, clrB)
            }
            // Same-named source types can belong to different owners or declarations.
            if !MetadataTypeSymbolQueries.HasLegacyClrType(bareA) &&
                !MetadataTypeSymbolQueries.HasLegacyClrType(bareB) {
                return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(bareA, bareB)
            }
            return false
        }

        /// Issue #2375: structural (symbol-identity-based) shape comparison
        /// shared by the plain (cref:FunctionTypeSymbol)-to-(cref:FunctionTypeSymbol)
        /// conversion check and the symbolically-resolved delegate-target check —
        /// this is safe to use even when one or both sides wrap a same-compilation
        /// type with no (or an erased) CLR backing.
        /// Issue #5536: this is the shape rule for a function literal. A function
        /// value must also satisfy (cref:KeepsFunctionValueDelegate).
        /// @param from The source function-type shape.
        /// @param to The target function-type shape.
        /// @returns `true` when the shapes are assignment-compatible.
        private func IsFunctionShapeAssignable(
            from FunctionTypeSymbol?,
            to FunctionTypeSymbol?,
            targetRefKinds ImmutableArray[RefKind] = default(ImmutableArray[RefKind])
        ) bool {
            if from == nil ||
                to == nil ||
                from.Arity != to.Arity ||
                !(
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(from.ReturnType, to.ReturnType) ||
                        ReturnTypeWidens(from.ReturnType, to.ReturnType)
                ) {
                return false
            }
            for var i = 0; i < from.Arity; i++ {
                let isByRefSlot = !targetRefKinds.IsDefaultOrEmpty &&
                    i < targetRefKinds.Length &&
                    targetRefKinds[i] != RefKind.None
                if isByRefSlot {
                    if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        to.ParameterTypes[i],
                        from.ParameterTypes[i]
                    ) {
                        return false
                    }
                    continue
                }
                // Function parameters are contravariant: every value the target
                // may supply must be accepted by the source callable. Issue #3505:
                // the relaxation is restricted to REFERENCE conversions — CLR
                // delegate variance cannot box, so a value-type difference (e.g.
                // `(object) -> R` into an `(int32) -> R` slot) used to compile
                // and then NRE at runtime. Value-typed slots must match exactly.
                if !IsImplicitReferenceVariantSlot(to.ParameterTypes[i], from.ParameterTypes[i]) &&
                    !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        to.ParameterTypes[i],
                        from.ParameterTypes[i]
                    ) {
                    return false
                }
            }
            return true
        }

        /// Issue #4165: erases reference nullability before a CLR delegate
        /// (cref:IsImplicitReferenceVariantSlot) query. That method now
        /// looks through nullable wrappers for reference-like eligibility while
        /// preserving its original annotated operands for conversion
        /// classification. This CLR fallback intentionally pre-erases those
        /// operands too: CLR delegate variance does not distinguish
        /// `Base` from `Base?` (every reference type is nullable at the
        /// CLR level regardless of G#'s own annotation).
        ///
        /// ADR-0186: a (cref:PlatformTypeSymbol) comes off for exactly the
        /// same reason and with more force — `Base!` and `Base` are one
        /// runtime type by construction (§1), and §3 makes `T -> T!` an
        /// implicit identity conversion, so a delegate slot declared
        /// `Action[Base!]` must accept a lambda whose parameter is
        /// `Base`. Found by the full suite rather than by reading:
        /// `Issue2585SemanticQualificationTests` reported <em>"Cannot
        /// convert type '(ViewModel) -&gt; void' to
        /// 'System.Action[ViewModel!]!'"</em> — an oblivious event's handler
        /// type, which is an entirely ordinary interop shape.
        /// @param type The type to unwrap, possibly `null`.
        /// @returns The underlying type when [`type`](paramref) is nullable- or platform-wrapped; otherwise
        /// [`type`](paramref) itself.
        private func UnwrapNullableForVariance(type TypeSymbol?) TypeSymbol? -> type?.UnwrapAnyNullability()

        /// Issue #4184 (and its return-side sibling, #4186): true when accepting
        /// [`source`](paramref) for [`target`](paramref) would rely
        /// SOLELY on (cref:Type.IsAssignableFrom)'s CLR-level special case
        /// for value types — `Nullable<T>.IsAssignableFrom(T)` returns
        /// `true` even though no G#/C# implicit conversion
        /// permits a bare `T` to satisfy a `T?` method-group parameter
        /// or delegate-return slot (identity is required for a value-type slot;
        /// see this method's callers). (cref:ClrTypeUtilities.IsAssignableByName)
        /// is a shared utility used for many other assignability probes where
        /// that CLR lift IS the wanted behavior, so this gates the two narrow
        /// call sites that must reject it rather than narrowing the shared
        /// utility itself. Uses (cref:NullableLifting.IsValueTypeNullableClr)
        /// — the single seam for every `Nullable<T>` probe — rather than
        /// a second by-name detector.
        /// @param target The delegate-side (Invoke parameter or return) CLR type.
        /// @param source The function's effective CLR type for the same slot.
        /// @returns `true` when this pairing is only assignable via the CLR's implicit-nullable-lift special
        /// case.
        private func IsClrNullableWideningMismatch(
            target Type,
            source Type
        ) bool -> NullableLifting.IsValueTypeNullableClr(target) && !ClrTypeUtilities.AreSame(target, source)

        /// Determines whether a GSharp function type is convertible to a CLR
        /// delegate type by matching parameter arity / assignability and the
        /// return type. Uses metadata-safe (name-based) checks so it works for
        /// delegate types loaded through a MetadataLoadContext.
        /// @param fn The candidate function shape.
        /// @param delegateType The target delegate's CLR type.
        /// @param delegateTypeSymbol Issue #4165: the target delegate's own (cref:TypeSymbol), when
        /// available. A delegate closed over a same-compilation type argument
        /// (e.g. `Func[Derived, string]`) erases that argument to
        /// `object` in [`delegateType`](paramref)'s reflected generic
        /// arguments (its `TypeBuilder` doesn't exist as a real CLR type
        /// yet) — (cref:TypeSymbol.ConstructedTypeArguments) on the
        /// SYMBOL, not the erased CLR shape, is the only place the real argument
        /// (e.g. `Derived`) survives mid-binding, and is needed to classify
        /// a same-compilation base/derived contravariant parameter correctly.
        private func IsFunctionToDelegateConvertible(
            fn FunctionTypeSymbol,
            delegateType Type,
            delegateTypeSymbol TypeSymbol? = nil
        ) bool {
            if !ClrTypeUtilities.IsDelegateType(delegateType) {
                return false
            }
            // Issue #1100: a constructed generic delegate closed over a
            // same-compilation user type (e.g. `Action[Entry]`) surfaces as a
            // `System.Reflection.Emit.TypeBuilderInstantiation` whose
            // `GetMethod("Invoke")` throws `NotSupportedException` ("TypeBuilder
            // generic instantiation does not support resolving members"). Recover
            // the `Invoke` signature from the open generic definition and
            // substitute the type arguments by position so convertibility is
            // decided without resolving a member directly off the instantiation.
            if !TryGetDelegateInvokeSignature(delegateType, out var invokeParamTypes, out var invokeReturnType) {
                return false
            }
            if invokeParamTypes.Length != fn.ParameterTypes.Length {
                return false
            }
            // Issue #4165: when the delegate is closed over a same-compilation
            // type argument, `invokeParamTypes`/`invokeReturnType` above are the
            // ERASED CLR shape (the argument's `TypeBuilder` isn't a real,
            // reflectible closed type mid-binding — see the #1100 note above),
            // so a downstream `TypeSymbol.FromClrType` call on them can only ever
            // recover `object`. Recover the REAL per-position symbolic type
            // arguments from `delegateTypeSymbol.ConstructedTypeArguments`
            // (which prefers the symbolic — same-compilation-aware — arguments
            // over the erased CLR ones, see `ImportedTypeSymbol.ConstructedTypeArguments`)
            // by matching each Invoke parameter/return position, on the OPEN
            // delegate definition, to the generic-parameter position it
            // directly is — true for every single-purpose CLR delegate shape
            // (`Func[...]`, `Action[...]`, and any named delegate whose `Invoke`
            // signature is spelled directly in terms of its own type parameters).
            let symbolicParamTypes = [invokeParamTypes.Length]TypeSymbol?
            var symbolicReturnType TypeSymbol? = nil
            let symbolicArgs = delegateTypeSymbol?.ConstructedTypeArguments ?? ImmutableArray[TypeSymbol].Empty
            if !symbolicArgs.IsDefaultOrEmpty && delegateType.IsGenericType {
                var openDef Type? = nil
                try {
                    openDef = if delegateType.IsGenericTypeDefinition {
                        delegateType
                    } else {
                        delegateType.GetGenericTypeDefinition()
                    }
                } catch (NotSupportedException) {
                    // TypeBuilderInstantiation — fall through with openDef null.
                }
                let openInvoke MethodInfo? = openDef?.GetMethodSafe("Invoke")
                if openInvoke != nil {
                    let openParams = openInvoke.GetParameters()
                    if openParams.Length == symbolicParamTypes.Length {
                        for var i = 0; i < openParams.Length; i++ {
                            let openParamType = openParams[i].ParameterType
                            if openParamType.IsGenericParameter &&
                                uint32(openParamType.GenericParameterPosition) < uint32(symbolicArgs.Length) {
                                symbolicParamTypes[i] = symbolicArgs[openParamType.GenericParameterPosition]
                            }
                        }
                    }
                    let openReturnType = openInvoke.ReturnType
                    if openReturnType.IsGenericParameter &&
                        uint32(openReturnType.GenericParameterPosition) < uint32(symbolicArgs.Length) {
                        symbolicReturnType = symbolicArgs[openReturnType.GenericParameterPosition]
                    }
                }
            }
            for var i = 0; i < invokeParamTypes.Length; i++ {
                if fn.ParameterTypes[i] is FunctionTypeSymbol nestedFunction &&
                    IsFunctionToDelegateConvertible(nestedFunction, invokeParamTypes[i]) {
                    continue
                }
                let fnParamType TypeSymbol? = fn.ParameterTypes[i]
                // Issue #4184: `fnParamType?.ClrType` erases a nullable VALUE
                // type (`int32?`) to its bare underlying type (`int32`) -- see
                // `NullableTypeSymbol`'s own constructor -- so comparing that
                // erased shape against the delegate's declared parameter type
                // (also bare `int32`) reported an exact match and silently
                // accepted a method-group parameter mismatch `csc` rejects with
                // `CS0123` (a method declaring `T?` does not satisfy a delegate
                // slot declared as bare `T`). `NullableLifting.GetEffectiveClrType`
                // re-wraps a value-type underlying in `Nullable[T]` (identity for
                // every other shape, including reference types, so existing
                // reference-covariance/contravariance behavior below is
                // unchanged) -- the same helper already used for the analogous
                // RETURN-type erasure fixed for issue #4165, applied here to keep
                // both sides of this check symmetric.
                let fnParamEffectiveClr Type? = NullableLifting.GetEffectiveClrType(fnParamType)
                // Issue #4184 (reverse direction, found while building this
                // fix's own csc-measured T/T? matrix): `Type.IsAssignableFrom`
                // has its own CLR-level special case where
                // `Nullable<T>.IsAssignableFrom(T) == true` (measured directly --
                // `typeof(int?).IsAssignableFrom(typeof(int))` is `true` even
                // though `typeof(int).IsAssignableFrom(typeof(int?))` is
                // `false`), which exists to support the implicit `T -> T?` lift
                // used in ordinary expression contexts. C#'s method-group
                // parameter matching does NOT honor that lift for value types --
                // a method declaring bare `T` does not satisfy a delegate slot
                // declared `T?` either (`csc` rejects this with `CS0123` too,
                // the same diagnostic as the forward direction) -- so
                // `IsAssignableByName` below would silently re-introduce this
                // issue's exact bug in the opposite direction once the erasure
                // above stopped masking it. `IsClrNullableWideningMismatch`
                // detects precisely this shape (delegate slot is `Nullable<X>`,
                // the method's effective type is anything other than that same
                // `Nullable<X>`) and gates it out here rather than widening
                // `IsAssignableByName` itself, which is a shared utility used
                // for many unrelated assignability probes across the binder and
                // emitter where this CLR nullable-lift behavior may be exactly
                // what's wanted.
                if fnParamEffectiveClr != nil &&
                    !IsClrNullableWideningMismatch(invokeParamTypes[i], fnParamEffectiveClr) &&
                    ClrTypeUtilities.IsAssignableByName(invokeParamTypes[i], fnParamEffectiveClr) {
                    continue
                }
                // Issue #4165: a bare method group's own declared parameter type
                // may be a BASE class/interface of the delegate's declared
                // (DERIVED) element type — a legal contravariant method-group
                // conversion `csc` accepts (the callee only ever supplies a
                // DERIVED-typed argument, and a method that accepts the wider
                // BASE naturally accepts that). The CLR-type check above can
                // only ever fire when `fnParamEffectiveClr` is non-null, but a
                // same-compilation `class`/`interface` parameter type has NO
                // `ClrType` mid-binding (its `TypeBuilder` doesn't exist yet),
                // so it bailed out here unconditionally — matching `csc` only by
                // accident, for CLR-imported parameter types. Classify the slot
                // symbolically instead: `IsImplicitReferenceVariantSlot` already
                // knows how to walk a same-compilation class/interface hierarchy
                // (via `Conversion.Classify`'s own upcast rules) as well as a
                // CLR one, and is restricted to reference-only conversions —
                // exactly what a direct `ldftn`+`newobj` delegate creation can
                // honor. Prefer the recovered symbolic delegate-side type (the
                // real `Derived`) over the erased CLR one (`object`) so this
                // works for a same-compilation delegate element type too.
                // `IsImplicitReferenceVariantSlot` preserves nullability during
                // classification; this CLR delegate path intentionally erases it.
                if fnParamType != nil &&
                    IsImplicitReferenceVariantSlot(
                        UnwrapNullableForVariance(symbolicParamTypes[i]) ??
                            TypeSymbol.FromClrTypeWithoutNullability(
                                invokeParamTypes[i],
                                NullabilityFreeReason.IdentityComparison
                            ),
                        UnwrapNullableForVariance(fnParamType)!!
                    ) {
                    continue
                }
                return false
            }
            let invokeReturnIsVoid = invokeReturnType == nil ||
                string.Equals(invokeReturnType.FullName, "System.Void", StringComparison.Ordinal)
            if fn.ReturnType == TypeSymbol.Never {
                return true
            }
            if fn.ReturnType == TypeSymbol.Void || fn.ReturnType == nil {
                return invokeReturnIsVoid
            }
            if invokeReturnIsVoid {
                return false
            }
            let fnReturnClr Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(fn.ReturnType, out var retClr) {
                retClr
            } else {
                nil
            }
            // Identity / reference-assignable return (covers exact match and
            // reference covariance).
            //
            // Issue #4165 regression (caught by the pre-existing
            // Issue1518NullableDelegateInferenceEmitTests suite): `NullableTypeSymbol.ClrType`
            // is the bare underlying VALUE type (see that type's own constructor),
            // so `bool?` and `bool` are indistinguishable through `fnReturnClr`
            // alone -- comparing that erased shape against `invokeReturnType`
            // let a lambda that actually returns `bool?` satisfy a delegate
            // candidate declared to return the bare `bool` during output-type
            // inference (e.g. `Select`'s `TResult` being probed against `Func[S,
            // bool]` as well as `Func[S, bool?]`), which used to be unreachable
            // here only because the PARAMETER loop above unconditionally
            // rejected any same-compilation parameter type before this return
            // check ever ran -- this fix's own parameter-side fallback removed
            // that accidental guard. `NullableLifting.GetEffectiveClrType`
            // re-wraps a value-type underlying in `Nullable[T]` (identity for
            // every other shape, including reference types, so the existing
            // reference-covariance behavior is unchanged), which is exactly what
            // `FunctionTypeSymbol.BuildClrType` already uses to avoid this same
            // erasure for the emitted delegate shape itself -- using it here too
            // makes this probe agree with what the emitter actually builds.
            // Issue #4186: the return-side, reverse-direction sibling of #4184's
            // parameter-side guard, for this method's REFLECTIVE fallback path
            // (this whole method only runs when the earlier, preferred symbolic
            // route — `Conversion.Classify`'s `TryGetDelegateFunctionTypeFromSymbol`
            // + `IsFunctionShapeAssignable` — cannot recover a symbolic delegate
            // shape, e.g. no `delegateTypeSymbol`, or an `Invoke` shape that
            // doesn't map directly onto the delegate's own type parameters; the
            // #4186 repro's own RED witness was actually caught by that earlier
            // symbolic route's `ReturnTypeWidens`, guarded separately below).
            // `IsAssignableByName` here would otherwise accept a bare
            // `T`-returning method group against a delegate slot declared `T?`,
            // relying solely on `Type.IsAssignableFrom`'s CLR special case
            // (`Nullable<T>.IsAssignableFrom(T) == true`) — `csc` rejects this
            // with `CS0407`. Safe for the legitimate lambda shape `csc` DOES
            // accept (`x => x != 0` target-typed against `Func<int, bool?>`):
            // measured directly against `LambdaBinder.BindLambdaExpression`/
            // `InferLambdaReturnType`, such a lambda's own `FunctionTypeSymbol.ReturnType`
            // is ALREADY `bool?` (the delegate's exact return type) by the time
            // this method runs, not the body's bare `bool` — so it satisfies the
            // identity comparison inside `IsClrNullableWideningMismatch`
            // (`AreSame(target, source)`) and never reaches the CLR quirk this
            // guard closes. No method-group/lambda discriminator is needed here.
            let fnReturnEffectiveClr Type? = NullableLifting.GetEffectiveClrType(fn.ReturnType)
            if fnReturnEffectiveClr != nil &&
                !IsClrNullableWideningMismatch(
                    Invariant.Required(
                        invokeReturnType,
                        "a resolved delegate Invoke method has a return type",
                        expression: "invokeReturnType"
                    ),
                    fnReturnEffectiveClr
                ) &&
                ClrTypeUtilities.IsAssignableByName(invokeReturnType, fnReturnEffectiveClr) {
                return true
            }
            // Issue #4165's sibling gap: a same-compilation class/interface
            // return type has no `ClrType` mid-binding either, so a method
            // group returning a same-compilation DERIVED type could not convert
            // to a delegate declared over its BASE return type (covariant
            // return — legal, `csc` accepts it) even though the reference-only
            // symbolic check below already knows how to classify it. Prefer the
            // recovered symbolic delegate-side return type over the erased CLR
            // one, same as the parameter loop above.
            let effectiveReturnType = symbolicReturnType ??
                TypeSymbol.FromClrTypeWithoutNullability(
                    Invariant.Required(
                        invokeReturnType,
                        "a resolved delegate Invoke method has a return type",
                        expression: "invokeReturnType"
                    ),
                    NullabilityFreeReason.IdentityComparison
                )
            if fnReturnClr == nil &&
                IsImplicitReferenceVariantSlot(
                    UnwrapNullableForVariance(fn.ReturnType)!!,
                    UnwrapNullableForVariance(effectiveReturnType)!!
                ) {
                return true
            }
            if fnReturnClr == nil {
                return false
            }
            // Issue #1150: the function's numeric return type implicitly, losslessly
            // widens to the delegate's numeric return type (e.g. a `uint16`-returning
            // lambda flowing into a `Func<int32,int64>` parameter). Mirrors C#'s
            // implicit numeric conversion of a lambda body to the expected delegate
            // return type. Consulted by CLR full name so it is safe across reflection
            // contexts. Narrowing and signed/unsigned same-width mismatches are not
            // accepted here; they still require an explicit cast.
            return WidensNumerically(
                fnReturnClr,
                Invariant.Required(
                    invokeReturnType,
                    "a resolved delegate Invoke method has a return type",
                    expression: "invokeReturnType"
                )
            )
        }

        /// Issue #1100: resolves a delegate type's `Invoke` parameter and
        /// return types without resolving a member directly off a
        /// `System.Reflection.Emit.TypeBuilderInstantiation`. A
        /// constructed generic delegate closed over a same-compilation user type
        /// (whose CLR backing is an in-flight emit `TypeBuilder`) cannot serve
        /// (cref:Type.GetMethod(string)) — it throws
        /// (cref:NotSupportedException). In that case the `Invoke`
        /// signature is recovered from the open generic definition and each
        /// generic parameter is substituted by position with the constructed type's
        /// actual type argument. Returns `false` when no usable
        /// `Invoke` can be resolved.
        private func TryGetDelegateInvokeSignature(
            delegateType Type,
            out parameterTypes []Type,
            @NotNullWhen(true) out returnType Type?
        ) bool {
            parameterTypes = Array.Empty[Type]()
            returnType = nil
            try {
                let invoke MethodInfo? = delegateType.GetMethodSafe("Invoke")
                if invoke == nil {
                    return false
                }
                let parms = invoke.GetParameters()
                parameterTypes = [parms.Length]Type
                for var i = 0; i < parms.Length; i++ {
                    parameterTypes[i] = parms[i].ParameterType
                }
                returnType = invoke.ReturnType
                return true
            } catch (NotSupportedException) {
                // delegateType is a TypeBuilderInstantiation; fall through to the
                // open-definition resolution below.
            }
            if !delegateType.IsGenericType || delegateType.IsGenericTypeDefinition {
                return false
            }
            var definition Type
            var typeArguments []Type
            try {
                definition = delegateType.GetGenericTypeDefinition()
                typeArguments = delegateType.GetGenericArguments()
            } catch (NotSupportedException) {
                return false
            }
            let openInvoke MethodInfo? = definition.GetMethodSafe("Invoke")
            if openInvoke == nil {
                return false
            }
            let Substitute = func(t Type?) Type? {
                if t != nil && t.IsGenericParameter {
                    let pos = t.GenericParameterPosition
                    if uint32(pos) < uint32(typeArguments.Length) {
                        return typeArguments[pos]
                    }
                }
                return t
            }
            let openParms = openInvoke.GetParameters()
            parameterTypes = [openParms.Length]Type
            for var i = 0; i < openParms.Length; i++ {
                parameterTypes[i] = Invariant.Required(
                    Substitute(openParms[i].ParameterType),
                    "a delegate Invoke parameter type is present",
                    expression: "Substitute(openParms[i].ParameterType)"
                )
            }
            returnType = Invariant.Required(
                Substitute(openInvoke.ReturnType),
                "a delegate Invoke method has a return type",
                expression: "Substitute(openInvoke.ReturnType)"
            )
            return true
        }

        /// Determines whether a CLR type is the System.Delegate or
        /// System.MulticastDelegate base type (the common bases of every delegate),
        /// using name-based checks so it works under a MetadataLoadContext.
        private func IsSystemDelegateBaseType(type Type) bool {
            let fullName = type.FullName
            return string.Equals(fullName, "System.Delegate", StringComparison.Ordinal) ||
                string.Equals(fullName, "System.MulticastDelegate", StringComparison.Ordinal)
        }

        /// ADR-0059 / issue #255: structural compatibility check between a
        /// G# function-typed value and a user-declared named delegate
        /// ((cref:DelegateTypeSymbol)). Used in lieu of the CLR-Type-based
        /// (cref:IsFunctionToDelegateConvertible) because the delegate has
        /// no `ClrType` during binding — its TypeDef is materialized at emit.
        private func IsFunctionStructurallyAssignable(fn FunctionTypeSymbol, target DelegateTypeSymbol) bool {
            let parameters = target.Parameters
            if parameters.Length != fn.ParameterTypes.Length {
                return false
            }
            for var i = 0; i < parameters.Length; i++ {
                let fromType TypeSymbol? = fn.ParameterTypes[i]
                let toType TypeSymbol? = parameters[i].Type
                if fromType == nil || toType == nil {
                    return false
                }
                if parameters[i].RefKind != RefKind.None {
                    if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(fromType, toType) {
                        return false
                    }
                    continue
                }
                // Parameter types are contravariant in C#; G# v1 mirrors the
                // existing CLR-typed func→delegate rule, which is name-based
                // assignability — i.e., identity or an implicit conversion.
                let conv = Classify(fromType, toType)
                if (!conv.Exists || !conv.IsImplicit) &&
                    !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(fromType, toType) {
                    return false
                }
            }
            let fnReturn = fn.ReturnType ?? TypeSymbol.Void
            let targetReturn = target.ReturnType ?? TypeSymbol.Void
            if fnReturn == TypeSymbol.Void {
                return targetReturn == TypeSymbol.Void
            }
            if targetReturn == TypeSymbol.Void {
                return false
            }
            let retConv = Classify(fnReturn, targetReturn)
            return (retConv.Exists && retConv.IsImplicit) ||
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(fnReturn, targetReturn)
        }

        // Issue #2290: identifies the two symbol kinds that ever wrap a genuine
        // referenced CLR type — a plain `ImportedTypeSymbol`, or a `StructSymbol`
        // semantic aggregate built for an imported `data class`/`data struct`
        // (issue #2263). A same-compilation user `struct`/`data struct`
        // `StructSymbol` has a null `ClrType` while binding (its CLR shape is
        // still being built), so it is correctly excluded here — only an
        // ALREADY-imported aggregate's non-null `ClrType` qualifies.
        private func IsImportedTypeIdentity(type TypeSymbol) bool -> type is ImportedTypeSymbol ||
            type is MetadataTypeSymbol ||
            type is ConstructedMetadataTypeSymbol ||
            type is MetadataArrayTypeSymbol ||
            (type is StructSymbol structType && MetadataTypeSymbolQueries.IsImportedAggregate(structType))

        // Issue #3962: true when a fixed-length array is involved AND both sides
        // still carry their G#-native array shape, so the length (and
        // array-vs-slice) is actually known on both sides and may be compared.
        //
        // The "both sides" requirement is the #3924 metadata-recovery rule: an
        // array that came back through reflection is an `ImportedTypeSymbol(T[])`
        // whose length is gone beyond recovery, so such a pair keeps the lenient
        // CLR comparison rather than being rejected on information neither side
        // has.
        private func IsFixedArrayShapeKnownOnBothSides(a TypeSymbol?, b TypeSymbol?) bool -> (
            TypeSymbol.ContainsFixedLengthArray(a) || TypeSymbol.ContainsFixedLengthArray(b)
        ) &&
            !TypeSymbol.ContainsMetadataRecoveredArray(a) &&
            !TypeSymbol.ContainsMetadataRecoveredArray(b)

        // Issue #3962: true when both sides know their array shape and those shapes
        // DISAGREE — the pair is two different G# types however the CLR sees them.
        // Used to stop generic variance readmitting a mismatch the identity
        // comparison already rejected.
        internal func IsRejectedFixedArrayShapeMismatch(a TypeSymbol?, b TypeSymbol?) bool -> a != nil &&
            b != nil &&
            IsFixedArrayShapeKnownOnBothSides(a, b) &&
            !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(a, b)

        internal func HasDifferentChannelDirections(source TypeSymbol, target TypeSymbol) bool {
            if ChannelTypeSymbol.TryGetChannelShape(source, out _, out var sourceDirection, out _) &&
                ChannelTypeSymbol.TryGetChannelShape(target, out _, out var targetDirection, out _) {
                return sourceDirection != targetDirection
            }
            let sourcePositions = ConversionMetadataHelpers.GetElementPositions(source)
            let targetPositions = ConversionMetadataHelpers.GetElementPositions(target)
            if sourcePositions.Length != targetPositions.Length {
                return false
            }
            for var i = 0; i < sourcePositions.Length; i++ {
                if HasDifferentChannelDirections(sourcePositions[i], targetPositions[i]) {
                    return true
                }
            }
            return false
        }

        internal func IsNonNominalChannelArrayView(source TypeSymbol, target TypeSymbol) bool ->
        OneDimensionalArrayElement(source.StripTopLevelReferenceNullability()) is {} element &&
            IsInterfaceLikeType(target.StripTopLevelReferenceNullability()) &&
            HasDifferentChannelDirections(source, target) &&
            !ArrayElementConvertsToInterfaceSymbolically(
                element,
                target.StripTopLevelReferenceNullability(),
                nominalOnly: true
            )

        // Issue #3962: the escalation gate for the #2290 identity rule. A
        // constructed generic's CLR shape is only a faithful stand-in for its
        // symbolic type arguments when every argument round-trips through its own
        // `ClrType`. When one does not, the two symbols must be compared
        // SYMBOLICALLY (`AreRuntimeEquivalentIgnoringReferenceNullability`) rather
        // than by the erased closed CLR type, or two genuinely different
        // instantiations collapse into one.
        //
        // `HasSubstitutableTypeArgument` already covers the arguments whose CLR
        // type is absent or a projection (a same-compilation user type, an
        // in-scope type parameter, a nested constructed generic, a named tuple).
        // It deliberately does NOT cover an argument that HAS a real, closed CLR
        // type which is simply not injective — see
        // <see cref="TypeSymbol.ContainsFixedLengthArray"/>.
        internal func RequiresSymbolicTypeArgumentIdentity(type TypeSymbol?) bool {
            var type = type
            type = type?.StripToBareShape()
            if (type is SequenceTypeSymbol or AsyncSequenceTypeSymbol) &&
                SequenceTypeSymbol.TryGetEnumerableInterfaceShape(type!!, out _, out var elementType) {
                return TypeSymbol.ContainsFixedLengthArray(elementType) ||
                    TypeSymbol.ContainsFunctionPointer(elementType) ||
                    RequiresSymbolicTypeArgumentIdentity(elementType)
            }
            let arrayElement TypeSymbol? = switch type {
                case slice is SliceTypeSymbol: slice.ElementType
                case fixedArray is ArrayTypeSymbol: fixedArray.ElementType
                case rectArray is RectangularArrayTypeSymbol: rectArray.ElementType
                default: nil
            }
            if arrayElement != nil {
                return RequiresSymbolicTypeArgumentIdentity(arrayElement)
            }
            if type is not ImportedTypeSymbol imported ||
                (imported.OpenDefinition == nil && imported.TypeArguments.IsDefaultOrEmpty) {
                return false
            }
            if imported.OpenDefinition == nil {
                return true
            }
            if imported.HasSubstitutableTypeArgument {
                return true
            }
            for argument in if imported.TypeArguments.IsDefaultOrEmpty {
                ImmutableArray[TypeSymbol].Empty
            } else {
                imported.TypeArguments
            } {
                if TypeSymbol.ContainsFixedLengthArray(argument) || TypeSymbol.ContainsFunctionPointer(argument) {
                    return true
                }
            }
            return false
        }

        // Issue #2299: for a matching pair of structural wrapper symbols (see the
        // call site above), extracts and compares the wrapped element type(s).
        // `ArrayTypeSymbol` additionally requires the fixed lengths to match, and
        // `MapTypeSymbol` requires BOTH the key and the value types to compare
        // identical. Any other/mismatched symbol kind returns `false` so the
        // caller falls through to the ordinary (non-identity) classification
        // rules — this helper only ever WIDENS what counts as identity, never
        // narrows an existing rule.
        private func TryClassifyWrappedElementIdentity(from TypeSymbol, to TypeSymbol) bool {
            switch from {
                case fromSlice is SliceTypeSymbol when to is SliceTypeSymbol toSlice {
                    return IsCrossContextIdenticalElement(fromSlice.ElementType, toSlice.ElementType)
                }
                case _ when from.TryGetStatedNullableUnderlying(out var fromNullableUnderlying) &&
                    to.TryGetStatedNullableUnderlying(out var toNullableUnderlying) {
                    return IsCrossContextIdenticalElement(fromNullableUnderlying, toNullableUnderlying)
                }
                case fromByRef is ByRefTypeSymbol when to is ByRefTypeSymbol toByRef {
                    return IsCrossContextIdenticalElement(fromByRef.PointeeType, toByRef.PointeeType)
                }
                case fromPointer is PointerTypeSymbol when to is PointerTypeSymbol toPointer {
                    return IsCrossContextIdenticalElement(fromPointer.PointeeType, toPointer.PointeeType)
                }
                case fromSequence is SequenceTypeSymbol when to is SequenceTypeSymbol toSequence {
                    return IsCrossContextIdenticalElement(fromSequence.ElementType, toSequence.ElementType)
                }
                case fromChannel is ChannelTypeSymbol when to is ChannelTypeSymbol toChannel {
                    return fromChannel.Direction == toChannel.Direction &&
                        IsCrossContextIdenticalElement(fromChannel.ElementType, toChannel.ElementType)
                }
                case fromAsync is AsyncSequenceTypeSymbol when to is AsyncSequenceTypeSymbol toAsync {
                    return IsCrossContextIdenticalElement(fromAsync.ElementType, toAsync.ElementType)
                }
                case fromArray is ArrayTypeSymbol when to is ArrayTypeSymbol toArray {
                    return fromArray.Length == toArray.Length &&
                        IsCrossContextIdenticalElement(fromArray.ElementType, toArray.ElementType)
                }
                case fromArray is RectangularArrayTypeSymbol when to is RectangularArrayTypeSymbol toArray {
                    return fromArray.Rank == toArray.Rank &&
                        IsCrossContextIdenticalElement(fromArray.ElementType, toArray.ElementType)
                }
                case fromMap is MapTypeSymbol when to is MapTypeSymbol toMap {
                    return IsCrossContextIdenticalElement(fromMap.KeyType, toMap.KeyType) &&
                        IsCrossContextIdenticalElement(fromMap.ValueType, toMap.ValueType)
                }
                default {
                    return false
                }
            }
        }

        private func AreCrossContextIdenticalTupleElements(
            fromElements ImmutableArray[TypeSymbol],
            toElements ImmutableArray[TypeSymbol]
        ) bool {
            if fromElements.Length != toElements.Length {
                return false
            }
            for var i = 0; i < fromElements.Length; i++ {
                let fromElement = fromElements[i]
                let toElement = toElements[i]
                if fromElement == toElement {
                    continue
                }
                if !fromElement.IsStatedNullable &&
                    !toElement.IsStatedNullable &&
                    TupleTypeSymbol.TryGetTupleShape(fromElement, out var nestedFrom) &&
                    TupleTypeSymbol.TryGetTupleShape(toElement, out var nestedTo) {
                    if !AreCrossContextIdenticalTupleElements(nestedFrom, nestedTo) {
                        return false
                    }
                    continue
                }
                if !IsCrossContextIdenticalElement(fromElement, toElement) {
                    return false
                }
            }
            return true
        }

        // Issue #3987: classifies the two SPELLINGS of one structural type — G#'s
        // canonical symbol on one side and the imported CLR family it IS on the
        // other. Only the shapes whose identity is an ADR fact participate:
        // `map[K, V]` / `Dictionary<K, V>` (ADR-0104) and a tuple /
        // `System.ValueTuple<…>` (ADR-0158). Slices, sequences and channels
        // already have their own cross-spelling rules (`[]T -> T[]`,
        // `TryGetEnumerableInterfaceShape`, `TryClassifyChannelConversion`), so
        // they are deliberately not restated here.
        //
        // A same-kind pair is left entirely to `TryClassifyWrappedElementIdentity`
        // above (which has already run), and a nullable wrapper on either side is
        // declined so the lifted rules keep their say over the underlying pair.
        //
        // The helper takes ownership of a recognised pair only when one side's
        // `ClrType` is unreadable — that is, when an element is open. Both CLR
        // families are INVARIANT, so over an open element the only relation that
        // exists is element-wise identity and there is nothing else to emit; a
        // pair that is fully CLR-backed on both sides is left to the existing
        // rules, which can still read the two types and decide for themselves.
        private func TryClassifyStructuralSpellingConversion(
            from TypeSymbol,
            to TypeSymbol,
            out conversion Conversion
        ) bool {
            conversion = Conversion.None
            if from.StripReferenceNullability(deep: false).GetType() ==
            to.StripReferenceNullability(deep: false).GetType() || from.IsStatedNullable || to.IsStatedNullable {
                return false
            }
            var identical bool
            if MapTypeSymbol.TryGetMapShape(from, out var fromKey, out var fromValue) &&
                MapTypeSymbol.TryGetMapShape(to, out var toKey, out var toValue) {
                identical = IsCrossContextIdenticalElement(fromKey, toKey) &&
                    IsCrossContextIdenticalElement(fromValue, toValue)
            } else if TupleTypeSymbol.TryGetTupleShape(from, out var fromElements) &&
                TupleTypeSymbol.TryGetTupleShape(to, out var toElements) {
                identical = AreCrossContextIdenticalTupleElements(fromElements, toElements)
                if !identical && IsRepresentationPreservingTupleWidening(fromElements, toElements) {
                    conversion = Conversion.Implicit
                    return true
                }
            } else {
                return false
            }
            if identical {
                conversion = Conversion.Identity
                return true
            }
            // Not the same type. Decline the pair by name — rather than leaving it
            // to a rule that cannot see it is a `Dictionary`/`ValueTuple` at all —
            // exactly when an OPEN element is in play. Both CLR families are
            // invariant, and a substituted `ValueTuple<int32, !T0>` still reports a
            // (type-erased) `ClrType`, so a rule reading only CLR shapes sees
            // `ValueTuple<int32, object>` on both sides and says yes to a pair that
            // has no conversion to emit — which is how `(int32, object)` reached a
            // `(int32, T)` slot and left ILVerify's StackUnexpected behind.
            return ContainsOpenElement(from) || ContainsOpenElement(to)
        }

        // Issue #3987: whether a type structurally carries an element with no CLR
        // identity of its own — an open type parameter, or a type declared in this
        // compilation. Both are the cases in which a constructed imported symbol's
        // `ClrType` is the ADR-0004 type-ERASED shape rather than the real one, so
        // CLR-shape comparisons stop being able to tell two different types apart.
        private func ContainsOpenElement(type TypeSymbol) bool -> TypeSymbol.ContainsTypeParameter(type) ||
            TypeSymbol.ContainsSameCompilationUserType(type)

        /// Issue #4011: classifies a `map[K, V]` at one of the interfaces the
        /// `Dictionary<K, V>` it IS (ADR-0104) implements, when an open
        /// key or value has left the map with no (cref:TypeSymbol.ClrType)
        /// for the reflective assignability rules to read.
        /// @remarks The sibling of (cref:TryClassifyStructuralSpellingConversion),
        /// which recognises the concrete class. Test non-generic interfaces
        /// against the dictionary's hierarchy. Match generic interfaces by the same
        /// (cref:IsCrossContextIdenticalElement) comparison the class arm
        /// uses. `sequence[KeyValuePair[K, V]]` is included because it is the alias
        /// spelling of `IEnumerable<KeyValuePair<K, V>>`
        /// (ADR-0040), not a separate rule.
        ///
        /// One-way by construction: [`from`](paramref) must be
        /// map-shaped and [`to`](paramref) must be one of the interfaces, so
        /// nothing here can make an `IDictionary[K, V]` flow back into a
        /// `map[K, V]`. Declining (rather than owning) an unrecognised pair is
        /// deliberate — unlike the invariant class arm, an interface target has
        /// existing variance and boxing rules that must keep their say.
        /// @param from The source type.
        /// @param to The target type.
        /// @param conversion The classified conversion, when recognised.
        /// @returns `true` when the pair is recognised.
        private func TryClassifyMapInterfaceConversion(from TypeSymbol, to TypeSymbol, out conversion Conversion) bool {
            conversion = Conversion.None
            // A nullable wrapper on either side is not this conversion; the lifted
            // rules answer over the underlying pair, exactly as they do for the
            // class arm and for the channel lattice.
            if from.IsStatedNullable || to.IsStatedNullable {
                return false
            }
            if !MapTypeSymbol.TryGetMapShape(from, out var key, out var value) {
                return false
            }
            // Only the case nothing else can answer. With a fully CLR-backed map
            // the existing reference-assignability rules already read both sides
            // and decide for themselves; re-answering here would change which
            // conversion a closed call site picks.
            if !ContainsOpenElement(from) {
                return false
            }
            if (
                DeclarationBinderHandleQueries.TryGetMetadataDefinition(to, out var interfaceDef) &&
                    interfaceDef.IsInterface &&
                    interfaceDef.TypeParameters.IsEmpty ||
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var interfaceClr) &&
                    interfaceClr is {IsInterface: true, IsGenericType: false}
            ) &&
                Binder.SatisfiesClrInterfaceConstraint(from, to, tp: nil) {
                conversion = Conversion.Implicit
                return true
            }
            if to is SequenceTypeSymbol sequenceTarget {
                if !IsKeyValuePairOf(sequenceTarget.ElementType, key, value) {
                    return false
                }
                conversion = Conversion.Implicit
                return true
            }
            if !TryGetImportedGenericShape(to, out var openName, out var targetArguments) {
                return false
            }
            var matches bool
            switch openName {
                case "System.Collections.Generic.IDictionary`2", "System.Collections.Generic.IReadOnlyDictionary`2" {
                    matches = targetArguments.Length == 2 &&
                        IsCrossContextIdenticalElement(key, targetArguments[0]) &&
                        IsCrossContextIdenticalElement(value, targetArguments[1])
                }
                case "System.Collections.Generic.ICollection`1",
                "System.Collections.Generic.IReadOnlyCollection`1",
                "System.Collections.Generic.IEnumerable`1" {
                    matches = targetArguments.Length == 1 && IsKeyValuePairOf(targetArguments[0], key, value)
                }
                default {
                    return false
                }
            }
            if !matches {
                return false
            }
            conversion = Conversion.Implicit
            return true
        }

        /// Issue #4011: whether [`element`](paramref) is
        /// `KeyValuePair<key, value>` over exactly the map's own key and
        /// value types.
        /// @param element The candidate element type.
        /// @param key The map's key type.
        /// @param value The map's value type.
        /// @returns `true` on an exact match.
        private func IsKeyValuePairOf(element TypeSymbol?, key TypeSymbol, value TypeSymbol) bool -> element != nil &&
            TryGetImportedGenericShape(element, out var elementName, out var elementArguments) &&
            string.Equals(elementName, "System.Collections.Generic.KeyValuePair`2", StringComparison.Ordinal) &&
            elementArguments.Length == 2 &&
            IsCrossContextIdenticalElement(key, elementArguments[0]) &&
            IsCrossContextIdenticalElement(value, elementArguments[1])

        /// Issue #4011: recovers a constructed imported generic's open-definition
        /// full name and its SYMBOLIC type arguments.
        /// @remarks The same two-step recovery (cref:MapTypeSymbol.TryGetMapShape)
        /// performs: prefer the retained symbolic `TypeArguments` (the only
        /// place an open `K` survives — the (cref:TypeSymbol.ClrType)
        /// is the ADR-0004 type-ERASED shape), and fall back to reading the closed
        /// CLR arguments when a metadata-recovered symbol carries none.
        /// @param type The candidate type.
        /// @param openDefinitionName The open definition's full name.
        /// @param typeArguments The recovered type arguments.
        /// @returns `true` when a constructed generic was recovered.
        private func TryGetImportedGenericShape(
            type TypeSymbol?,
            out openDefinitionName string?,
            out typeArguments ImmutableArray[TypeSymbol]
        ) bool {
            openDefinitionName = nil
            typeArguments = ImmutableArray[TypeSymbol].Empty
            let unwrapped = ConversionMetadataHelpers.StripModifiers(type?.StripNullabilityAnnotation())
            if unwrapped is ConstructedMetadataTypeSymbol constructedMeta {
                if !ConversionMetadataHelpers.IsCoreLibrarySymbol(constructedMeta.Definition) {
                    return false
                }
                openDefinitionName = constructedMeta.Definition.FullName
                typeArguments = constructedMeta.TypeArguments
                return !string.IsNullOrEmpty(openDefinitionName) && !typeArguments.IsDefaultOrEmpty
            }
            if unwrapped is not ImportedTypeSymbol imported {
                return false
            }
            if !ConversionMetadataHelpers.IsCoreLibrarySymbol(imported) {
                return false
            }
            var openDefinition Type? = imported.OpenDefinition
            let importedClr Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(imported, out var impClr) {
                impClr
            } else {
                nil
            }
            if openDefinition == nil && importedClr is {IsGenericType: true} closedType {
                openDefinition = closedType.GetGenericTypeDefinition()
            }
            if openDefinition == nil {
                return false
            }
            openDefinitionName = openDefinition.FullName
            if !imported.TypeArguments.IsDefaultOrEmpty {
                typeArguments = imported.TypeArguments
                return true
            }
            if importedClr is not{IsGenericType: true} closedShape {
                return false
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
            for argument in closedShape.GetGenericArguments() {
                let mapped TypeSymbol? = TypeSymbol.FromClrTypeWithoutNullability(
                    argument,
                    NullabilityFreeReason.TypeStructure
                )
                if mapped == nil {
                    return false
                }
                builder.Add(mapped)
            }
            typeArguments = builder.ToImmutable()
            return true
        }

        // ADR-0174 D2: classifies conversions where at least one side is a G#
        // channel type clause and the other is channel-shaped (a magic symbol,
        // the runtime's `Chan<T>`, or a foreign BCL channel/reader/writer).
        private func TryClassifyChannelConversion(from TypeSymbol?, to TypeSymbol?, out conversion Conversion) bool {
            conversion = Conversion.None
            // Issue #3976: the lattice is a fact about the TYPES, not about how the
            // author spelled them. It used to require at least one side to be a
            // `ChannelTypeSymbol` — a channel type clause written in this
            // compilation — which quietly made every channel assembly-local.
            // Neither side is a type clause once a channel has been through
            // metadata or through inference: errata 3 gives `let ch = chan[T](n)`
            // the static type of the runtime class `Chan[T]`, and a channel in an
            // imported signature comes back as the BCL type it binds to
            // (`chan[T]` -> `Channel<T>`, `out chan[T]` -> `ChannelWriter<T>`,
            // `in chan[T]` -> `ChannelReader<T>`). So an inferred channel local
            // could not be passed to any imported channel parameter, and errata 3's
            // promise that the class name "surfaces only in hovers" was false
            // wherever the target came from another assembly. Being channel-shaped
            // on both sides is the whole precondition; ADR-0158 identity says
            // `chan[T]` IS `Channel<T>`, so asking which name was used is the
            // inconsistency, not the safeguard. The lattice below is untouched: an
            // element mismatch, `in` <-> `out`, directional -> bidirectional, and
            // anything targeting the constructed class still decline.
            if !ChannelTypeSymbol.TryGetChannelShape(from, out var fromElement, out var fromDirection, out _) ||
                !ChannelTypeSymbol.TryGetChannelShape(
                    to,
                    out var toElement,
                    out var toDirection,
                    out var toIsConstructed
                ) {
                return false
            }
            // A nullable wrapper on either side is not a channel conversion; the
            // lifted rules handle it over the underlying pair.
            if from?.IsStatedNullable == true || to?.IsStatedNullable == true {
                return false
            }
            if !IsCrossContextIdenticalElement(fromElement, toElement) &&
                !AreSameRuntimeChannelElement(fromElement, toElement) {
                return false
            }
            // Nothing converts TO the runtime class except itself (it is a subtype).
            if toIsConstructed {
                return false
            }
            if fromDirection == toDirection {
                conversion = Conversion.Identity
                return true
            }
            if fromDirection == ChannelDirection.Both {
                conversion = Conversion.Implicit
                return true
            }
            // in -> out, out -> in, and directional -> bidirectional: no conversion.
            conversion = Conversion.None
            return true
        }

        // Issue #3924: the element of a channel recovered from CLR metadata — the
        // constructed `Chan<T>` that `chan[T](n)` builds, or a foreign
        // `Channel<T>`/`ChannelReader<T>`/`ChannelWriter<T>` — is whatever
        // `TypeSymbol.FromClrType` mints for the reflected type argument. For a
        // structural G# shape that has no CLR counterpart symbol (`[]int32` comes
        // back as an `ImportedTypeSymbol` over `int32[]`, `map[string,int32]` as
        // one over `Dictionary<string, int32>`) that is never the
        // `SliceTypeSymbol`/`MapTypeSymbol` the `chan[T]` type clause bound, so the
        // element check above — which compares symbol shapes — fails even though
        // both sides denote one runtime type. `Channel<T>` is invariant, so
        // sameness of the elements' CLR types is exactly the question the
        // direction lattice needs answered. Compare the EFFECTIVE CLR type
        // (`ProjectElement` projects the element the same way): a
        // `NullableTypeSymbol` borrows its underlying type's `ClrType`, and only
        // the lifted form keeps `chan[int32?]` distinct from `chan[int32]`.
        //
        // One side must BE that metadata-recovered form for this to apply. A CLR
        // type is coarser than the G# symbol above it — `[3]int32` and `[4]int32`
        // are both `int32[]`, which is why
        // `AreRuntimeEquivalentIgnoringReferenceNullability` compares the lengths
        // instead — so where both sides still carry their symbols (two `chan[T]`
        // type clauses) that finer answer is the right one and stands unchanged.
        // The erasure is only unavoidable once an element has been through
        // reflection: `chan[[3]int32](1)` and `chan[[4]int32](1)` construct the
        // same `Chan<int32[]>`, and no comparison downstream of that can tell them
        // apart.
        //
        // "Came back from reflection" means an imported symbol carrying NO
        // symbolic type arguments, which is precisely what `FromClrType` mints
        // (`ImportedTypeSymbol.Get`) and what `GetConstructed` — the
        // source-constructed form — does not. A source-constructed generic still
        // holds its arguments as symbols, and its own `ClrType` may have erased
        // them to close over `object`: `List[Foo]` and `List[Bar]` over two
        // same-compilation structs are one `List<object>`. Comparing THAT would
        // conflate elements that are not the same type at all, so a
        // source-constructed element is left to the symbol comparison above,
        // which reads the arguments it still has.
        private func AreSameRuntimeChannelElement(from TypeSymbol, to TypeSymbol) bool -> (
            IsMetadataRecoveredElement(from) || IsMetadataRecoveredElement(to)
        ) &&
            HaveIdenticalTypeArgumentContracts(from, to) &&
            ClrTypeUtilities.AreSame(
                NullableTypeSymbol.GetEffectiveClrType(from),
                NullableTypeSymbol.GetEffectiveClrType(to)
            )

        private func IsMetadataRecoveredElement(type TypeSymbol) bool -> type is ImportedTypeSymbol &&
            type.TypeArguments.IsDefaultOrEmpty == true

        // Issue #2299 / #4321: element-level identity check used by
        // `TryClassifyWrappedElementIdentity` and structural spelling rules.
        private func IsCrossContextIdenticalElement(a TypeSymbol?, b TypeSymbol?) bool {
            if a == b {
                return true
            }
            if a == nil || b == nil {
                return false
            }
            if HaveIdenticalTypeArgumentContracts(a, b) {
                return true
            }
            let elementConversion = Classify(a, b)
            return elementConversion.Exists && elementConversion.IsIdentity
        }

        // Issue #421 P2-5: enum⇄numeric and enum⇄enum conversions. Both
        // directions are explicit per C# §10.3.3 / §10.3.4 — the binder must
        // permit them so the cast syntax (`int32(myEnum)`) reaches the emitter,
        // which then routes them through the underlying numeric primitive.
        private func TryClassifyEnumConversion(from TypeSymbol?, to TypeSymbol?, out conversion Conversion) bool {
            let fromIsEnum = IsEnumLikeType(from)
            let toIsEnum = IsEnumLikeType(to)
            if !fromIsEnum && !toIsEnum {
                conversion = Conversion.None
                return false
            }
            // enum → enum (any pair, including the same enum). Identity already
            // returned above, so this only fires for distinct enum types.
            if fromIsEnum && toIsEnum {
                conversion = Conversion.Explicit
                return true
            }
            // enum → numeric primitive.
            let toNumericCandidate = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                to,
                out var toEnumNumUnderlying
            ) {
                toEnumNumUnderlying
            } else {
                to
            }
            if fromIsEnum && ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(toNumericCandidate, out _) {
                conversion = Conversion.Explicit
                return true
            }
            // numeric primitive → enum.
            let fromNumericCandidate = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                from,
                out var fromEnumNumUnderlying
            ) {
                fromEnumNumUnderlying
            } else {
                from
            }
            if toIsEnum && ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(fromNumericCandidate, out _) {
                conversion = Conversion.Explicit
                return true
            }
            conversion = Conversion.None
            return false
        }

        /// Issue #1150: determines whether the CLR type [`fromClr`](paramref)
        /// implicitly, losslessly widens to the CLR type [`toClr`](paramref)
        /// per the standard numeric-widening lattice (e.g. `uint16` →
        /// `int64`). Compared by (cref:Type.FullName) so it is safe
        /// across reflection contexts. Narrowing and signed/unsigned same-width
        /// mismatches return `false`.
        private func WidensNumerically(fromClr Type, toClr Type) bool {
            return NumericWideningLattice.IsWidening(fromClr, toClr)
        }

        /// Issue #1150: determines whether [`fromReturn`](paramref) implicitly,
        /// losslessly widens to [`toReturn`](paramref) per the numeric-widening
        /// lattice. Used for the function-type → function-type return-type
        /// relaxation. Both types must be non-void numeric CLR primitives.
        private func ReturnTypeWidens(fromReturn TypeSymbol?, toReturn TypeSymbol?) bool {
            // Issue #2716: `never` is the bottom type. A callable that cannot
            // return satisfies every result slot, including void.
            if fromReturn == TypeSymbol.Never && toReturn != nil {
                return true
            }
            if fromReturn == nil || toReturn == nil || fromReturn == TypeSymbol.Void || toReturn == TypeSymbol.Void {
                return false
            }
            if !ConversionMetadataHelpers.IsValueTypeNullable(fromReturn) &&
                !ConversionMetadataHelpers.IsValueTypeNullable(toReturn) &&
                ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(fromReturn, out var fromRetName) &&
                ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(toReturn, out var toRetName) &&
                NumericWideningLattice.IsWidening(fromRetName, toRetName) {
                return true
            }
            // Issue #1356: a function returning a bare type `T` widens to a function
            // returning `T?` (the nullable form of the same type). This mirrors the
            // scalar `T → T?` implicit conversion and is the return-covariance
            // analogue that, until now, only `WidensNumerically` handled for
            // concrete numeric returns. It is essential for a return type that is a
            // bare type parameter `T` widening to `T?`: such a type parameter carries
            // no CLR backing during binding, so the numeric path never fires, yet
            // widening a non-null value to its nullable form is always safe.
            //
            // The reverse direction (`T? → T`, a null-dropping narrowing) is
            // intentionally NOT recognized here — it requires the bang operator — so
            // an unsafe `(T) -> T?` to `(T) -> T` conversion stays rejected.
            //
            // Issue #4186: restricted to an unconstrained type parameter or a
            // reference-type underlying (see this rule's own
            // Issue1356FuncReturnNullableWideningConversionTests /
            // Issue1356FuncReturnCovarianceEmitTests coverage — neither pins a
            // concrete VALUE-type case). A concrete value-type underlying (e.g.
            // `bool` → `bool?`) is exactly the shape #4186 rejects: a method
            // group's own `Invoke`-compatible signature is the method's bare
            // return type, and the CLR has no implicit `T` → `Nullable<T>`
            // delegate-return conversion for a direct `ldftn`+`newobj` binding
            // (`csc` measured: `CS0407`) — only a synthesized wrapper method
            // (e.g. a lambda's or a func-literal's compiler-generated body,
            // already target-typed to `T?` before it ever reaches this check —
            // see `IsFunctionShapeAssignable`'s
            // `AreRuntimeEquivalentIgnoringReferenceNullability` identity check,
            // which such a literal already satisfies before this widening rule
            // is even consulted) can perform that lift. Uses
            // `NullableLifting.IsAnyValueTypeNullable` rather than the narrower
            // `IsValueTypeNullable` alone: a same-compilation user `struct`/`enum`
            // underlying has no `ClrType` mid-binding, so `IsValueTypeNullable`'s
            // `ClrType.IsValueType` probe misses it, which would have left this
            // exact gap open for a same-compilation value type's bare-`S` return
            // (only a BCL/open-struct-constrained value type would have been
            // caught). `IsAnyValueTypeNullable` unifies both the CLR-backed and
            // the same-compilation user-struct/enum cases. `false` for an open
            // (non-struct-constrained) type-parameter underlying and for any
            // reference type, so both of this rule's own pinned cases are
            // unaffected.
            if toReturn.TryGetReferenceNullableUnderlying(out var toReturnUnderlying) &&
                toReturnUnderlying == fromReturn {
                return true
            }
            // Issue #2542: same-compilation classes and interfaces have no CLR
            // backing while binding, so the CLR-only delegate checks cannot see a
            // safe concrete-to-interface (or derived-to-base) return covariance.
            // Reuse the scalar conversion rules, but require both ends to be
            // reference-like and exclude structural projection. Function
            // parameters remain exact in IsFunctionShapeAssignable.
            if !IsReferenceLikeTarget(fromReturn) || !IsReferenceLikeTarget(toReturn) {
                return false
            }
            let conversion = ClassifyCore(fromReturn, toReturn, allowStructuralProjection: false, areReferences: true)
            return conversion.Exists && conversion.IsImplicit
        }

        private func IsEnumLikeType(type TypeSymbol?) bool {
            if ConversionMetadataHelpers.TryGetValueNullableUnderlying(type, out var enumNullableUnderlying) {
                return ConversionMetadataHelpers.IsEnumType(enumNullableUnderlying)
            }
            return ConversionMetadataHelpers.IsEnumType(type)
        }

        /// Issue #2188: true when [`type`](paramref) is a type parameter that
        /// is provably a reference type — it carries an explicit reference-type
        /// (`class`) constraint or a base-class constraint. Such a parameter
        /// behaves as a reference type for conversion and equality purposes in both
        /// its nullable (`T?`) and non-nullable (`T`) forms.
        private func IsReferenceConstrainedTypeParameter(type TypeSymbol?) bool -> type is TypeParameterSymbol tp &&
            tp.ProvesNonUniversalReferenceConstraint

        private func HasExplicitUnboxingConversion(from TypeSymbol?, to TypeSymbol?) bool {
            var from = from
            var to = to
            if from != nil && from.TryGetStatedNullableUnderlying(out var nullableFrom) {
                from = nullableFrom
            }
            if to != nil && ConversionMetadataHelpers.TryGetValueNullableUnderlying(to, out var nullableTo) {
                to = nullableTo
            } else if to != nil && to.IsStatedNullable {
                return false
            } else if !IsValueTypeLikeFrom(to) {
                return false
            }
            if ConversionMetadataHelpers.IsObjectType(from) {
                return true
            }
            if ConversionMetadataHelpers.IsValueTypeBaseType(from) {
                return true
            }
            if ConversionMetadataHelpers.IsEnumBaseType(from) {
                return IsEnumLikeType(to)
            }
            // C# only permits interface unboxing when the target value type is
            // known to implement that interface. Keep unrelated interface/value
            // pairs as genuine no-conversion diagnostics rather than deferring an
            // impossible cast to runtime.
            return IsInterfaceLikeType(from) && IsValueTypeAssignableToInterface(to, from)
        }

        private func IsValueTypeLikeFrom(type TypeSymbol?) bool -> ConversionMetadataHelpers.IsValueType(type)

        private func IsValueTypeAssignableToInterface(from TypeSymbol?, to TypeSymbol?) bool {
            if to != nil && to.TryGetReferenceNullableUnderlying(out var referenceInterface) {
                return IsValueTypeAssignableToInterface(from, referenceInterface)
            }
            // Nullable<T> has the boxing conversions of its underlying value type:
            // a present value boxes as T and a missing value boxes as null.
            if from != nil &&
                ConversionMetadataHelpers.TryGetValueNullableUnderlying(from, out var fromValueUnderlying) {
                return IsValueTypeAssignableToInterface(fromValueUnderlying, to)
            }
            // A same-compilation enum has no ClrType yet, but its emitted base type
            // is System.Enum, so it implements the CLR interfaces exposed by Enum.
            if from is EnumSymbol && IsInterfaceLikeType(to) {
                if ConversionMetadataHelpers.IsHandleBackedType(to) &&
                    ConversionMetadataHelpers.TryGetOwnerImageSet(to, out var enumSet) &&
                    enumSet.GetTypeSymbol(enumSet.WellKnown.Get(SpecialType.Enum)) is {} enumBaseSym {
                    return ConversionMetadataHelpers.IsMetadataAssignableTo(enumBaseSym, to!!)
                }
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var enumInterface) &&
                    enumInterface.IsInterface &&
                    ClrTypeUtilities.IsAssignableByName(enumInterface, typeof(Enum)) {
                    return true
                }
            }
            // User-declared struct → user-declared interface: walk the struct's
            // declared interface list.
            if from is StructSymbol fromStruct && to is InterfaceSymbol toInterface {
                for i in fromStruct.Interfaces {
                    for baseInterface in i.SelfAndAllBaseInterfaces() {
                        if baseInterface == toInterface ||
                            IsVarianceCompatibleInterfaceConversion(baseInterface, toInterface) {
                            return true
                        }
                    }
                }
                return false
            }
            // Issue #976 / #4761: a user-declared value-type struct → imported CLR
            // interface or symbolic sequence alias declared in its `: …` clause (or
            // inherited through a source interface). The struct symbol has no
            // ClrType during binding, so the general CLR-assignability path below
            // cannot fire — match nominally against `ImplementedClrInterfaces` and
            // `Interfaces`, mirroring the class reference-upcast rule.
            if from is StructSymbol fromValueStruct &&
                !fromValueStruct.IsClass &&
                to != nil &&
                !(to is InterfaceSymbol) &&
                IsInterfaceLikeType(to) {
                for iface in fromValueStruct.ImplementedClrInterfaces {
                    if IsRepresentationPreservingImplicit(iface, to) {
                        return true
                    }
                }
                for iface in fromValueStruct.Interfaces {
                    if IsRepresentationPreservingImplicit(iface, to) {
                        return true
                    }
                }
                if !MetadataTypeSymbolQueries.IsImportedAggregate(fromValueStruct) {
                    return false
                }
            }
            if from != nil &&
                to != nil &&
                (NeedsSymbolicNominalProof(from) || NeedsSymbolicNominalProof(to)) &&
                IsConstructedImportedReferenceTarget(to) {
                return TryClassifyConstructedImportedReferenceConversion(from, to)
            }
            if from != nil &&
                to != nil &&
                (
                    ConversionMetadataHelpers.IsHandleBackedType(from) ||
                        ConversionMetadataHelpers.IsHandleBackedType(to)
                ) {
                if ConversionMetadataHelpers.TryGetMetadataConstructedShape(to, out _, out _) {
                    return TryClassifyConstructedImportedReferenceConversion(from, to)
                }
                return ConversionMetadataHelpers.IsMetadataAssignableTo(from, to)
            }
            // Only faithful closed CLR shapes may decide interface boxing.
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(from, out var fromClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(to, out var toClr) {
                return ClrTypeUtilities.IsAssignableByName(toClr, fromClr)
            }
            return false
        }

        /// Issue #813: returns `true` when one side is a G#
        /// (cref:TupleTypeSymbol) and the other is the equivalent CLR
        /// `System.ValueTuple<…>` instantiation (with identical
        /// closed element types).
        private func IsTupleClrEquivalent(a TypeSymbol?, b TypeSymbol?) bool {
            if a == nil || b == nil {
                return false
            }
            if a.IsStatedNullable ||
                b.IsStatedNullable ||
                ConversionMetadataHelpers.IsValueTypeNullable(a) ||
                ConversionMetadataHelpers.IsValueTypeNullable(b) {
                return false
            }
            let bareA = a.StripReferenceNullability(deep: false)
            let bareB = b.StripReferenceNullability(deep: false)
            // Issue #3552 / #4321: closed ValueTuple shapes preserve element contracts.
            if bareA is TupleTypeSymbol ta && !(bareB is TupleTypeSymbol) {
                if ConversionMetadataHelpers.IsHandleBackedType(bareB) {
                    return ConversionMetadataHelpers.AreSameTypeIdentity(ta, bareB) &&
                        HaveIdenticalTypeArgumentContracts(a, b)
                }
                return MetadataTypeSymbolQueries.TryGetLegacyClrType(ta, out var taClr) &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(b, out var bClr) &&
                    taClr.IsSameAs(bClr) &&
                    HaveIdenticalTypeArgumentContracts(a, b)
            }
            if bareB is TupleTypeSymbol tb && !(bareA is TupleTypeSymbol) {
                if ConversionMetadataHelpers.IsHandleBackedType(bareA) {
                    return ConversionMetadataHelpers.AreSameTypeIdentity(bareA, tb) &&
                        HaveIdenticalTypeArgumentContracts(a, b)
                }
                return MetadataTypeSymbolQueries.TryGetLegacyClrType(tb, out var tbClr) &&
                    MetadataTypeSymbolQueries.TryGetLegacyClrType(a, out var aClr) &&
                    tbClr.IsSameAs(aClr) &&
                    HaveIdenticalTypeArgumentContracts(a, b)
            }
            return false
        }

        private func SliceImplementsInterface(slice SliceTypeSymbol, targetInterface TypeSymbol) bool {
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(slice, out var sliceClrType) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(targetInterface, out var targetClrType) &&
                ClrTypeUtilities.ImplementsInterfaceByName(sliceClrType, targetClrType) {
                return true
            }
            if targetInterface is not ImportedTypeSymbol imported ||
                imported.OpenDefinition == nil ||
                imported.TypeArguments.IsDefaultOrEmpty {
                return false
            }
            let openDef = imported.OpenDefinition
            if !MetadataTypeSymbolQueries.TryGetLegacyClrType(slice, out var fallbackSliceClrType) {
                return false
            }
            for iface in ClrTypeUtilities.SafeGetInterfaces(fallbackSliceClrType) {
                if !iface.IsGenericType {
                    continue
                }
                if !string.Equals(
                    iface.GetGenericTypeDefinition().FullName,
                    openDef.FullName,
                    StringComparison.Ordinal
                ) {
                    continue
                }
                let ifaceArgs = iface.GetGenericArguments()
                if ifaceArgs.Length != imported.TypeArguments.Length {
                    continue
                }
                var allMatch = true
                for var i = 0; i < ifaceArgs.Length; i++ {
                    let symbolic = imported.TypeArguments[i]
                    if !MetadataTypeSymbolQueries.TryGetFullName(symbolic, out var symbolicFullName) ||
                        !string.Equals(ifaceArgs[i].FullName, symbolicFullName, StringComparison.Ordinal) {
                        allMatch = false
                        break
                    }
                }
                if allMatch {
                    return true
                }
            }
            return false
        }

        private func IsElementIndependentArrayInterface(target TypeSymbol) bool ->
        ConversionMetadataHelpers.IsElementIndependentArrayInterface(target)

        /// Issue #1302: symbolic struct → generic-interface implementation check for
        /// a constructed BCL value struct (e.g. `List[T].Enumerator`) whose
        /// element `T` is a same-compilation user type, so its
        /// (cref:TypeSymbol.ClrType) (and the target interface's) is
        /// `null` during binding. Walk the generic interfaces the
        /// struct's OPEN definition implements, match the target interface's open
        /// definition by full name, then substitute each interface argument through
        /// the struct's symbolic (cref:ImportedTypeSymbol.TypeArguments) by
        /// generic-parameter position and compare to the target's arguments via
        /// (cref:AreTypeArgumentsEquivalent). A genuine element mismatch
        /// returns `false` (GS0155).
        private func ConstructedValueTypeImplementsInterfaceSymbolically(
            from ImportedTypeSymbol,
            toInterface ImportedTypeSymbol
        ) bool {
            let fromOpen Type? = from.OpenDefinition
            let toOpen = toInterface.OpenDefinition
            if fromOpen == nil || toOpen?.FullName == nil || toInterface.TypeArguments.IsDefaultOrEmpty {
                return false
            }
            for iface in fromOpen.GetInterfaces() {
                if !iface.IsGenericType {
                    continue
                }
                if !string.Equals(
                    iface.GetGenericTypeDefinition().FullName,
                    toOpen.FullName,
                    StringComparison.Ordinal
                ) {
                    continue
                }
                let ifaceArgs = iface.GetGenericArguments()
                if ifaceArgs.Length != toInterface.TypeArguments.Length {
                    continue
                }
                var allMatch = true
                for var i = 0; i < ifaceArgs.Length; i++ {
                    let ifaceArg = ifaceArgs[i]
                    var substituted TypeSymbol
                    if ifaceArg.IsGenericParameter &&
                        ifaceArg.GenericParameterPosition >= 0 &&
                        ifaceArg.GenericParameterPosition < from.TypeArguments.Length {
                        substituted = from.TypeArguments[ifaceArg.GenericParameterPosition]
                    } else {
                        substituted = TypeSymbol.FromClrTypeWithoutNullability(
                            ifaceArg,
                            NullabilityFreeReason.TypeStructure
                        )
                    }
                    if !AreTypeArgumentsEquivalent(substituted, toInterface.TypeArguments[i]) {
                        allMatch = false
                        break
                    }
                }
                if allMatch {
                    return true
                }
            }
            return false
        }
    }
}
