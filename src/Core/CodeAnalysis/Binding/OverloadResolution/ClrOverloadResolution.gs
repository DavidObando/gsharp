// <copyright file="ClrOverloadResolution.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding.OverloadResolution

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices
import System.Threading.Tasks
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import System.Text

/// Shared C#-style "better function member" overload resolution used by the
/// binder for CLR constructor calls, static method calls on imported classes,
/// and instance method calls on imported CLR receivers. The resolver is a pure
/// function: it consumes a candidate list of (cref:MethodBase) values
/// and the CLR types of the bound arguments, and returns a single best match,
/// an ambiguity, or "no applicable candidate".
/// @remarks Implements a deliberately scoped subset of the C# §7.5.3 algorithm. User-
/// defined implicit conversions (Stream E) are wired in through the
/// (cref:UserDefinedImplicitConversionLookup) callback so this file can
/// land before the conversion work.
internal shared class ClrOverloadResolution {
    /// Classification of an implicit conversion from one CLR type to another.
    /// Lower ordinal values are "better" conversions and win in tie-breaking.
    enum ImplicitConversionKind {
        None,
        Identity,
        NumericWidening,
        Reference,
        Boxing,
        NullableWrap,
        UserDefinedImplicit,
        InterpolatedStringHandler,
        InterpolatedStringToFormattable,
        LambdaToVoidDelegate,
        DelegateReturnCovariance,
        DelegateStructuralMatch,
        DelegateReturnNumericWidening,
        ConstantNarrowing,
        StructuralProjection,
        DelegateRefKindMismatch,
        ContainerNullabilityMismatch,
        UserDefinedConversionNullabilityMismatch,
        SymbolicConversionMismatch,
        // Use this callback result only when an inferred slot has no ordinary conversion.
        ContextualLambdaApplicability,
        MixedNilLambdaApplicability,
        ArrayToSpan,
        ArrayToSpanBeforeSuspension,
        ExpressionTreeArrayReference,
        ExplicitLambdaBodyApplicability,
        ContainerNullabilityConversionBase = 32
    }

    /// Outcome of an overload-resolution attempt.
    enum ResolutionOutcome {
        NoneApplicable,
        Resolved,
        Ambiguous
    }

    /// Issue #2172: the shape of an OPEN generic delegate parameter's return
    /// type, used to prefer `Func<Task<TResult>>` over
    /// `Func<TResult>` for a task-returning lambda argument.
    private enum TaskLambdaDelegateShape {
        Other,
        BareTypeParameter,
        TaskShaped
    }

    /// Names the type argument that fails only a `new()` constraint of an otherwise applicable generic method (#6671).
    internal class DefaultConstructorConstraintFailure {
        internal init(index int32, typeParameterName string, clrTypeArgument Type, typeArgument TypeSymbol?) {
            Index = index
            TypeParameterName = typeParameterName
            ClrTypeArgument = clrTypeArgument
            TypeArgument = typeArgument
        }

        /// Gets the position of the failing method type parameter.
        internal prop Index int32 {
            get;
        }

        /// Gets the failing method type parameter's name.
        internal prop TypeParameterName string {
            get;
        }

        /// Gets the closed CLR type argument.
        internal prop ClrTypeArgument Type {
            get;
        }

        /// Gets the source-level type argument, or `null` when only the CLR type is known.
        internal prop TypeArgument TypeSymbol? {
            get;
        }
    }

    internal class MissingArgHierarchyBox {
        internal init() { }

        internal var First Type? = nil
        internal var MissingConstraintMethod MethodInfo? = nil
        internal var RelaxDefaultConstructorConstraint bool = false
        internal var DefaultConstructorConstraintFailed bool = false
        internal var DefaultConstructorFailure DefaultConstructorConstraintFailure? = nil

        /// The source type of the argument in a slot, or `nil` when the caller passed none. The CLR type of an
        /// argument that is a type parameter is only an `object` placeholder, so its bounds are found here.
        internal var SourceArgumentType((int32) -> TypeSymbol?)? = nil

        /// Whether the argument in a slot is a function literal, or `nil` when the caller cannot tell.
        internal var IsFunctionLiteral((int32) -> bool)? = nil

        /// The result of a function value that may still fit the candidate under evaluation. It becomes the reason of the
        /// rejection unless the argument is accepted.
        internal var UndecidedResult Type? = nil

        internal func Record(argType Type) {
            First ??= argType
        }

        internal func NoteResult(result Type) {
            UndecidedResult = result
        }

        internal func AcceptArgument() {
            UndecidedResult = nil
        }

        internal func RecordUndecidedResult() {
            First ??= UndecidedResult
            UndecidedResult = nil
        }

        internal func RecordMissingConstraint(method MethodInfo?) {
            if MissingConstraintMethod == nil && method != nil {
                MissingConstraintMethod = method
            }
        }

        internal func Include(other MissingArgHierarchyBox) {
            First ??= other.First
            MissingConstraintMethod ??= other.MissingConstraintMethod
            DefaultConstructorConstraintFailed |= other.DefaultConstructorConstraintFailed
            DefaultConstructorFailure ??= other.DefaultConstructorFailure
        }
    }

    /// Answers whether the result of a function value converts to another type by a reference conversion, also through
    /// variant type arguments. `WhenBaseIsMissing` is the answer for a type whose own bases cannot be loaded.
    /// `List<Leaf>` is complete without the base of `Leaf` and never converts to `IDisposable`; `IEnumerable<Leaf>`
    /// converts to `IEnumerable<IDisposable>` when `Leaf` converts to `IDisposable`.
    /// `NamesParameter` says that the result names a type parameter, which the CLR type shows as `object` and whose bound
    /// may be incomplete. Any other `object` counts as converting to no other type: it is itself, or a type of this
    /// compilation, whose conversions the symbols decide. Inside a sequence, an array, an interface of the result or a
    /// contravariant type argument, the two are not told apart, and each `object` counts as the parameter. One that misses
    /// a base only through a type argument, such as `Seq[Leaf]` for `interface Seq[X] : IEnumerable[X]`, is not reported.
    private class ResultVariance(WhenBaseIsMissing bool, NamesParameter bool) {
        /// A type can name an ever larger construction of itself in a variant slot. Such a conversion is not decided here.
        private const DepthLimit int32 = 32

        /// [`fromResult`](paramref) says that [`source`](paramref) belongs to the function value. A contravariant slot
        /// swaps the sides. O(n) time in the types that the source and the target name; a type that names itself in several
        /// interfaces of one definition can take up to b^`DepthLimit` steps for b such interfaces.
        /// [`symbol`](paramref) is the symbol of the source where it is known. It tells the parameter `T` from `object`:
        /// both are `object` in the CLR type of `IGrouping[object, T]`.
        internal func Converts(
            source Type,
            target Type,
            fromResult bool = true,
            depth int32 = 0,
            symbol TypeSymbol? = nil
        ) bool {
            if ClrTypeUtilities.AreSame(source, target) {
                return true
            }
            if depth >= DepthLimit ||
                ClrTypeUtilities.SafeIsValueType(source) ||
                ClrTypeUtilities.SafeIsValueType(target) {
                return false
            }
            if ClrTypeUtilities.AreSame(target, typeof(object)) {
                return true
            }
            // No base makes a class or a type parameter an array.
            if target.IsArray {
                return source.IsArray &&
                    source.GetArrayRank() == target.GetArrayRank() &&
                    source.GetElementType() is {} sourceElement &&
                    target.GetElementType() is {} targetElement &&
                    Converts(sourceElement, targetElement, fromResult, depth + 1)
            }
            if ClrTypeUtilities.AreSame(source, typeof(object)) {
                let isParameter = if symbol != nil {
                    symbol.StripToBareShape() is TypeParameterSymbol
                } else {
                    NamesParameter
                }
                return isParameter && fromResult && WhenBaseIsMissing
            }
            // The bases that can be loaded may decide alone: `Leaf` derives from `Open`, whatever `Open` derives from.
            if HasMissingBase(source) {
                return WhenBaseIsMissing || ClrLoadContext.IsAssignable(target, source)
            }
            for type in ClrTypeUtilities.EnumerateSelfAndInterfaces(source, includeSelfWhenClass: true) {
                // The arguments of the symbol belong to the source itself, not to its interfaces. A nullable type shows
                // only the erased arguments of the type that it wraps.
                let symbols = if symbol != nil && object.ReferenceEquals(type, source) {
                    symbol.StripToBareShape().ConstructedTypeArguments
                } else {
                    ImmutableArray[TypeSymbol].Empty
                }
                if SameOpenDefinitionName(type, target) &&
                    ArgumentsConvert(type, target, source.IsArray, fromResult, depth + 1, symbols) {
                    return true
                }
            }
            return false
        }

        /// Whether the arguments of two constructions of one definition are the same or convert in a variant slot. The
        /// element of an array varies in every slot: `string[]` converts to `IList<object>`.
        private func ArgumentsConvert(
            source Type,
            target Type,
            everySlotVaries bool,
            fromResult bool,
            depth int32,
            symbols ImmutableArray[TypeSymbol]
        ) bool {
            if !target.IsGenericType {
                return true
            }
            let slots = target.GetGenericTypeDefinition().GetGenericArguments()
            let sources = source.GetGenericArguments()
            let targets = target.GetGenericArguments()
            for var i = 0; i < slots.Length; i++ {
                let variance = slots[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                let converts = if variance == GenericParameterAttributes.Contravariant {
                    Converts(targets[i], sources[i], !fromResult, depth)
                } else if everySlotVaries || variance == GenericParameterAttributes.Covariant {
                    // The symbol of `sequence[T]` has no type arguments.
                    let argument = if i < symbols.Length { symbols[i] } else { default(TypeSymbol?) }
                    Converts(sources[i], targets[i], fromResult, depth, argument)
                } else {
                    ClrTypeUtilities.AreSame(sources[i], targets[i])
                }
                if !converts {
                    return false
                }
            }
            return true
        }
    }

    /// Result of resolving a candidate set.
    /// @typeparam T Candidate kind ((cref:MethodInfo) or (cref:ConstructorInfo)).
    struct Result[T MethodBase] {
        private init(
            outcome ResolutionOutcome,
            best T?,
            ambiguous ImmutableArray[T],
            parameterMapping ImmutableArray[int32],
            isExpanded bool,
            missingAssemblyReference MissingAssemblyReferenceInfo? = nil,
            missingArgumentHierarchyType Type? = nil,
            missingConstraintMethod MethodInfo? = nil,
            defaultConstructorConstraintFailure DefaultConstructorConstraintFailure? = nil
        ) {
            DefaultConstructorConstraintFailure = defaultConstructorConstraintFailure
            Outcome = outcome
            Best = best
            Ambiguous = ambiguous
            ParameterMapping = parameterMapping
            IsExpanded = isExpanded
            MissingAssemblyReference = missingAssemblyReference
            MissingArgumentHierarchyType = missingArgumentHierarchyType
            MissingConstraintMethod = missingConstraintMethod
        }

        /// Gets the resolution outcome.
        prop Outcome ResolutionOutcome {
            get;
        }

        /// Gets the unique best candidate when (cref:Outcome) is (cref:ResolutionOutcome.Resolved); otherwise
        /// `null`.
        prop Best T? {
            get;
        }

        /// Gets the candidates participating in an ambiguity, in source-encounter order.
        prop Ambiguous ImmutableArray[T] {
            get;
        }

        /// Gets the per-source-argument → parameter-position mapping (issue
        /// #343) when the call site supplied named arguments.
        /// (cref:ImmutableArray{Int32}.IsDefault) is `true`
        /// when no reordering took place (positional-only call), in which case
        /// the identity mapping is implied.
        prop ParameterMapping ImmutableArray[int32] {
            get;
        }

        /// Gets a value indicating whether issue #506: the resolved candidate
        /// was selected in <em>expanded</em> form, i.e. the trailing
        /// `params T[]` parameter packs zero or more positional arguments
        /// from the call site into a synthesised `T[]`. Callers must
        /// repack the trailing arguments into a slice/array creation before
        /// emit. Always `false` when (cref:Outcome) is
        /// not (cref:ResolutionOutcome.Resolved).
        prop IsExpanded bool {
            get;
        }

        /// Gets the first missing assembly reference encountered while evaluating candidates (#6425).
        prop MissingAssemblyReference MissingAssemblyReferenceInfo? {
            get;
        }

        /// Gets the first type argument whose hierarchy failed to load during generic constraint checks (#6425).
        internal prop MissingArgumentHierarchyType Type? {
            get;
        }

        /// Gets the first generic method candidate whose declared constraint failed to load (#6425).
        internal prop MissingConstraintMethod MethodInfo? {
            get;
        }

        /// Gets the type argument that alone kept a generic method from applying because it fails `new()` (#6671).
        internal prop DefaultConstructorConstraintFailure DefaultConstructorConstraintFailure? {
            get;
        }

        shared {
            internal func NoneApplicable(
                missingAssemblyReference MissingAssemblyReferenceInfo? = nil,
                missingArgumentHierarchyType Type? = nil,
                missingConstraintMethod MethodInfo? = nil,
                defaultConstructorConstraintFailure DefaultConstructorConstraintFailure? = nil
            ) Result[T] -> Result[T](
                ResolutionOutcome.NoneApplicable,
                default(T?),
                ImmutableArray[T].Empty,
                default(ImmutableArray[int32]),
                false,
                missingAssemblyReference,
                missingArgumentHierarchyType,
                missingConstraintMethod,
                defaultConstructorConstraintFailure
            )

            internal func Single(best T) Result[T] -> Result[T](
                ResolutionOutcome.Resolved,
                best,
                ImmutableArray[T].Empty,
                default(ImmutableArray[int32]),
                false
            )

            internal func Single(best T, parameterMapping ImmutableArray[int32]) Result[T] -> Result[T](
                ResolutionOutcome.Resolved,
                best,
                ImmutableArray[T].Empty,
                parameterMapping,
                false
            )

            internal func Single(best T, parameterMapping ImmutableArray[int32], isExpanded bool) Result[T] -> Result[
                T
            ](ResolutionOutcome.Resolved, best, ImmutableArray[T].Empty, parameterMapping, isExpanded)

            internal func AmbiguousResult(tied ImmutableArray[T]) Result[T] -> Result[T](
                ResolutionOutcome.Ambiguous,
                default(T?),
                tied,
                default(ImmutableArray[int32]),
                false
            )
        }
    }

    /// Issue #1325: a value-type stand-in used to close a generic method over a
    /// same-compilation user value type under live reflection. The user value
    /// type has no reference-context CLR type during binding (it is erased to
    /// `System.Object`), and the live-reflection
    /// (cref:MethodInfo.MakeGenericMethod(Type[])) rejects `object`
    /// against a `where T : struct` parameter. Closing over this
    /// placeholder yields a valid (cref:MethodInfo); the placeholder is
    /// then rewritten back to `object` in the candidate's parameter types
    /// (see (cref:SubstituteClrType)) so applicability still matches the
    /// `object`-erased argument types, and emit uses the recovered symbolic
    /// type arguments rather than this placeholder.
    private struct UserValueTypeConstraintPlaceholder { }

    /// Issue #977: private marker type whose (cref:Type) identity is used as
    /// the (cref:InlineOutVarArgumentType) sentinel for inline `out var`
    /// arguments during overload resolution. Never instantiated.
    private class InlineOutVarArgumentMarker { }

    /// Issue #1391: private marker type whose (cref:Type) identity is used
    /// as the (cref:DefaultLiteralArgumentType) sentinel for an untyped
    /// `default` literal argument during overload resolution. Never instantiated.
    private class DefaultLiteralArgumentMarker { }

    /// Issue #3907: private marker type whose (cref:Type) identity is used
    /// as the (cref:SymbolicByRefArgumentType) sentinel for a by-ref
    /// argument over a same-compilation user reference type. Never instantiated.
    private class SymbolicByRefArgumentMarker { }

    /// Issue #5003: private marker type whose (cref:Type) identity is used
    /// as the (cref:NeverArgumentType) sentinel for a `never`-typed argument
    /// during overload resolution. Never instantiated.
    private class NeverArgumentMarker { }

    /// Issue #6480: private marker type whose (cref:Type) identity is used as
    /// the (cref:DeferredBranchyArgumentType) sentinel for a deferred
    /// target-typed conditional, switch, if-let, or null-coalescing argument.
    private class DeferredBranchyArgumentMarker { }

    /// Issue #4037: the depth bound on a walk of forwarded class constraints
    /// (`[T U]` whose `U` is itself constrained). No real declaration
    /// nests bounds this deep; the bound exists so a cyclic chain terminates.
    private const ForwardedBoundChainLimit int32 = 32

    /// Issue #4041: the shape and the symbol agree.
    private const DependentShapeMatches int32 = 1

    /// Issue #4041: the shape and the symbol demonstrably disagree.
    private const DependentShapeDiffers int32 = 0

    /// Issue #4041: the symbols cannot settle it; use the CLR comparison.
    private const DependentShapeIndeterminate int32 = -1

    // C# §7.5.3.4 "Better conversion target" — signed integral T1 beats unsigned
    // integral T2 in this map. Used only as a secondary signed/unsigned tie-break
    // when the implicit-conversion direction between T1 and T2 does not resolve
    // the ordering (e.g. int vs. uint: neither implicitly converts to the other).
    private let SignedBeatsUnsigned Dictionary[string, HashSet[string]] = Dictionary[string, HashSet[string]](
        StringComparer.Ordinal
    ){
        ["System.SByte"] = HashSet[string](StringComparer.Ordinal){
            "System.Byte",
            "System.UInt16",
            "System.UInt32",
            "System.UInt64"
        },
        ["System.Int16"] = HashSet[string](StringComparer.Ordinal){"System.UInt16", "System.UInt32", "System.UInt64"},
        ["System.Int32"] = HashSet[string](StringComparer.Ordinal){"System.UInt32", "System.UInt64"},
        ["System.Int64"] = HashSet[string](StringComparer.Ordinal){"System.UInt64"}
    }

    /// Gets or sets the optional hook invoked when no built-in implicit
    /// conversion exists. Returns `true` when the caller has
    /// a user-defined `op_Implicit` method that converts the source type
    /// to the target type. Stream E supplies the implementation; until then
    /// this stays `null` and the classifier returns
    /// (cref:ImplicitConversionKind.None).
    prop UserDefinedImplicitConversionLookup((Type, Type) -> bool)?

    /// ADR-0060 / issue #977: sentinel argument type representing an inline
    /// `out var`/`out let`/`out _` declaration whose local type is
    /// not yet known. Such an argument is applicable to — and only to — a by-ref
    /// (`ref`/`out`/`in`) parameter; its declared local type is
    /// inferred from the chosen overload's parameter after resolution succeeds.
    /// Using a dedicated marker keeps the out-var neutral during betterness
    /// ranking (it always classifies as an identity conversion against a by-ref
    /// parameter) while still rejecting non-by-ref candidates.
    let InlineOutVarArgumentType Type = typeof(InlineOutVarArgumentMarker)

    /// Issue #1391: sentinel argument type representing the untyped `default`
    /// literal whose concrete type is supplied by the chosen parameter. The bare
    /// `default` is implicitly convertible to <em>any</em> type (its value is
    /// the zero/null of whatever parameter type it lands on), so during overload
    /// resolution against an imported (CLR) method it must classify as applicable
    /// to every (non-by-ref) parameter — mirroring the user-defined generic method
    /// path, which already accepts `default`. Using a dedicated marker keeps
    /// the literal neutral during betterness ranking (always an identity
    /// conversion) while the concrete-typed default is materialized by
    /// `BindClrParameterConversions` against the resolved parameter type.
    let DefaultLiteralArgumentType Type = typeof(DefaultLiteralArgumentMarker)

    /// Issue #3907: sentinel argument type representing a by-ref
    /// (`ref`/`out`/`in`) argument whose pointee is a
    /// same-compilation user REFERENCE type — a G# `class`, interface or
    /// named delegate the current compilation is still emitting, and which
    /// therefore has no CLR (cref:Type) to match against.
    /// @remarks By VALUE such an argument rides through the `object`
    /// boundary harmlessly (issue #658) — a class instance really is an
    /// `object`. By REFERENCE it does not: C# requires a `ref`
    /// argument to match its parameter EXACTLY, so `ref Node` is not a
    /// `ref object`. Erasing it made the non-generic
    /// `Interlocked.Exchange(ref object, object)` an exact IDENTITY match
    /// for `Interlocked.Exchange(&nodeField, nil)`, so it beat the
    /// `Exchange<T>(ref T, T) where T : class` the author meant and
    /// the call's type silently became `object`. csc never considers that
    /// overload at all.
    ///
    /// Like the inline `out var` sentinel, this one classifies as an
    /// identity conversion against any by-ref parameter and as inapplicable
    /// against everything else, so it stays neutral during betterness ranking.
    /// The <em>candidate</em> restriction — only a by-ref parameter that is
    /// GENERIC in the open definition can accept it, because no imported
    /// signature can name a type this compilation has not emitted yet — is
    /// applied before resolution by
    /// `MemberLookup.ExcludeNonGenericByRefCandidates`, since a candidate
    /// closed over the erasure no longer remembers which of its by-ref
    /// parameters were generic. The type argument is then recovered
    /// symbolically (`MemberLookup.BuildSymbolicMethodTypeArgs` →
    /// `TryRecoverErasedTypeArguments`), which is what makes the
    /// resulting call's type the user's own class rather than
    /// `object`.
    let SymbolicByRefArgumentType Type = typeof(SymbolicByRefArgumentMarker)

    /// Issue #5003: sentinel argument type representing a `never`-typed argument
    /// (such as a `throw` expression). It is implicitly convertible to any value
    /// parameter, while contributing no generic type-argument bound of its own.
    let NeverArgumentType Type = typeof(NeverArgumentMarker)

    /// Issue #6480: sentinel argument type representing a deferred target-typed
    /// branchy argument (`if`/`else`, `?:`, `switch`, `if let`, `??`) whose
    /// per-candidate applicability is validated symbolically.
    let DeferredBranchyArgumentType Type = typeof(DeferredBranchyArgumentMarker)

    /// Issue #2126: reports whether [`argType`](paramref) is a resolution
    /// sentinel — the inline `out var` placeholder
    /// ((cref:InlineOutVarArgumentType)) or the untyped `default`
    /// literal ((cref:DefaultLiteralArgumentType)). These are synthetic
    /// marker types defined in `GSharp.Core` that stand in for an argument
    /// whose real type is not yet known (an inline `out var`) or is supplied
    /// by the chosen parameter (a bare `default`). A sentinel must never be
    /// projected into a reference set's (cref:MetadataLoadContext) — it has
    /// no name there — and must never leak into emitted IL; it is normalised to
    /// its erased (cref:object) form before a generic candidate is closed
    /// (see the projection loop in `EvaluateCandidate`).
    /// @param argType The candidate argument/type-argument CLR type.
    /// @returns `true` when the type is a resolution sentinel.
    func IsResolutionSentinel(argType Type) bool -> object.ReferenceEquals(argType, InlineOutVarArgumentType) ||
        object.ReferenceEquals(argType, DefaultLiteralArgumentType) ||
        object.ReferenceEquals(argType, SymbolicByRefArgumentType) ||
        object.ReferenceEquals(argType, NeverArgumentType) ||
        object.ReferenceEquals(argType, DeferredBranchyArgumentType)

    // Issue #658 / #1311 / #1634: the supplementary-interface and constant-
    // narrowing checks used to live here as mutable (later [ThreadStatic])
    // fields, set immediately before and nulled immediately after each
    // `Resolve<T>` call. That "install/clear around the call" pattern is not
    // reentrant: nested resolution performed *inside* the hook window (e.g.
    // `RebindInlineOutVarArguments`, lambda re-binding, or any other bind that
    // itself resolves an overload before the outer `finally` runs) clears the
    // outer call's hook out from under it, and — because binding also runs
    // concurrently across language-server request threads via `Task.Run` —
    // a `[ThreadStatic]` field only protects against *cross-thread* races, not
    // this same-thread reentrancy hazard. Both checks are now threaded through
    // `Resolve<T>` as ordinary parameters instead, so each call carries its own
    // context and there is no shared mutable state to race or clobber.
    /// Classifies the implicit conversion from [`source`](paramref) to
    /// [`target`](paramref). Designed to work across reflection contexts
    /// (MetadataLoadContext vs. live runtime) by falling back to FullName
    /// equality.
    /// @param target The target parameter type.
    /// @param source The argument type.
    /// @param supplementaryInterfaceCheck Issue #658 / #1634: optional per-call callback recognising a
    /// user-
    /// defined G# class → CLR-interface implicit reference conversion that the
    /// built-in checks below cannot see (the class's CLR type is a surrogate at
    /// bind time). Passed down from the (cref:Resolve{T}) call that is
    /// evaluating this argument; `null` when the call has no
    /// user-class arguments.
    /// @returns The conversion classification.
    /// Classifies only standard implicit conversions, excluding user-defined implicit operators and union conversions (#6366).
    func ClassifyStandardImplicit(
        target Type?,
        source Type?,
        supplementaryInterfaceCheck((Type, Type) -> bool)? = nil
    ) ImplicitConversionKind -> ClassifyImplicitCore(
        target,
        source,
        supplementaryInterfaceCheck,
        allowUserDefined: false
    )

    func ClassifyImplicit(
        target Type?,
        source Type?,
        supplementaryInterfaceCheck((Type, Type) -> bool)? = nil
    ) ImplicitConversionKind -> ClassifyImplicitCore(
        target,
        source,
        supplementaryInterfaceCheck,
        allowUserDefined: true
    )

    private func ClassifyImplicitCore(
        target Type?,
        source Type?,
        supplementaryInterfaceCheck((Type, Type) -> bool)?,
        allowUserDefined bool
    ) ImplicitConversionKind {
        var target = target
        if target == nil {
            return ImplicitConversionKind.None
        }
        // Issue #977: an inline `out var`/`out let`/`out _` argument has no known
        // type until an overload is chosen; it matches exactly the by-ref
        // parameters (out/ref/in) and nothing else.
        if object.ReferenceEquals(source, InlineOutVarArgumentType) {
            return if target.IsByRef { ImplicitConversionKind.Identity } else { ImplicitConversionKind.None }
        }
        // Issue #1391: the untyped `default` literal is implicitly convertible to
        // any (non-by-ref) parameter type — its value is the zero/null of whatever
        // type it lands on. Classify it as an identity conversion so an imported
        // generic method invoked with an explicit type argument (e.g.
        // `Task.FromResult[int32](default)`) stays applicable; the concrete-typed
        // default is materialized against the resolved parameter after selection.
        // Issue #4400: an `in` slot accepts it too, but only the candidate loops
        // can tell `in` from `ref`/`out` (ClassifyArgumentAtParameter).
        if object.ReferenceEquals(source, DefaultLiteralArgumentType) ||
            object.ReferenceEquals(source, NeverArgumentType) ||
            object.ReferenceEquals(source, DeferredBranchyArgumentType) {
            return if target.IsByRef { ImplicitConversionKind.None } else { ImplicitConversionKind.Identity }
        }
        // Issue #3907: a by-ref argument over a same-compilation user reference
        // type matches a by-ref parameter whose element type is a generic
        // parameter, and nothing else — see SymbolicByRefArgumentType. In
        // particular it must NOT match `ref object`, which is what erasure
        // used to make it do.
        if object.ReferenceEquals(source, SymbolicByRefArgumentType) {
            return if target.IsByRef { ImplicitConversionKind.Identity } else { ImplicitConversionKind.None }
        }
        // Issue #533: a null source represents the `nil` literal in G#.
        // `nil` is implicitly assignable to any reference type and to
        // `Nullable<T>` (value-type nullable), mirroring C#'s null literal
        // compatibility rules.
        if source == nil {
            // Peel by-ref for the target (ref/out/in parameter).
            let t = if target.IsByRef { target.GetElementType()!! } else { target }
            // Nullable<T> (value-type nullable)
            if NullableLifting.IsValueTypeNullableClr(t) {
                return ImplicitConversionKind.NullableWrap
            }
            // Any reference type (class, interface, array, delegate, string)
            if !ClrTypeUtilities.SafeIsValueType(t) {
                return ImplicitConversionKind.Reference
            }
            return ImplicitConversionKind.None
        }
        // ADR-0039, #4422, #5558: an address passes the storage location.
        // It matches only a by-reference parameter with the same pointee type.
        // A plain argument peels a by-reference target.
        if source.IsByRef {
            return if target.IsByRef && ClrTypeUtilities.AreSame(target.GetElementType(), source.GetElementType()) {
                ImplicitConversionKind.Identity
            } else {
                ImplicitConversionKind.None
            }
        }
        if target.IsByRef {
            target = target.GetElementType()!!
        }
        if ClrTypeUtilities.AreSame(target, source) {
            return ImplicitConversionKind.Identity
        }
        if target.IsPointer &&
            source.IsPointer &&
            string.Equals(target.GetElementType()?.FullName, "System.Void", StringComparison.Ordinal) {
            return ImplicitConversionKind.Reference
        }
        if IsNumericWidening(source, target) {
            return ImplicitConversionKind.NumericWidening
        }
        if string.Equals(target.FullName, "System.Object", StringComparison.Ordinal) {
            return if ClrTypeUtilities.SafeIsValueType(source) {
                ImplicitConversionKind.Boxing
            } else {
                ImplicitConversionKind.Reference
            }
        }
        if IsNullableWrap(source, target) {
            return ImplicitConversionKind.NullableWrap
        }
        // Issue #322: any delegate type (Func<...>/Action<...> or a named
        // delegate) is implicitly convertible to System.Delegate /
        // System.MulticastDelegate, mirroring C#'s natural-delegate-type
        // conversion. This must work across reflection contexts: a lambda
        // literal in argument position carries a *live runtime* Func<> type,
        // while the target Delegate parameter (e.g. ASP.NET Core MapGet) is
        // loaded through a MetadataLoadContext, so the comparison is by name.
        if (
            string.Equals(target.FullName, "System.Delegate", StringComparison.Ordinal) ||
                string.Equals(target.FullName, "System.MulticastDelegate", StringComparison.Ordinal)
        ) &&
            ClrTypeUtilities.IsDelegateType(source) {
            return ImplicitConversionKind.Reference
        }
        // Issue #908: delegate return-type covariance. A delegate value whose
        // return type is a derived / implementing reference type is applicable
        // to a delegate parameter with the same parameter signature but a
        // base / interface return type (e.g. Func<MemoryStream> → Func<Stream>,
        // () -> NullLoggerFactory → Func<ILoggerFactory>), mirroring C#/CLR
        // reference-preserving delegate covariance. Checked here — before the
        // assignability / base-type-walk blocks below — because a func/arrow
        // literal's natural delegate type is a host-runtime Func<> closed over
        // MetadataLoadContext type arguments, on which those reflection probes
        // throw. Ranked last so an exact (identity) delegate match always wins.
        if IsDelegateReturnCovariant(target, source) {
            return ImplicitConversionKind.DelegateReturnCovariance
        }
        // Issue #1150: delegate return-type numeric widening. A delegate value
        // whose parameter signature matches the target's but whose numeric
        // return type implicitly, losslessly widens to the target's return type
        // (e.g. Func<Item,uint32> → Func<Item,int64>) is applicable, mirroring
        // C#'s implicit numeric conversion of a lambda body to an expected
        // delegate return type. Checked here — alongside the reference
        // covariance case — before the assignability / base-type-walk blocks
        // below. Ranked last so an exact (identity) delegate match always wins.
        if IsDelegateReturnNumericWidening(target, source) {
            return ImplicitConversionKind.DelegateReturnNumericWidening
        }
        if object.ReferenceEquals(target.Assembly, source.Assembly) || target.GetType() == source.GetType() {
            try {
                if target.IsAssignableFrom(source) {
                    // Issue #2516: CLR array assignability is broader than G#.
                    // Distinct arrays remain invariant. Generic array
                    // interfaces accept a distinct element only through their
                    // own declared `out` variance and an implicit reference
                    // conversion; IList/ICollection therefore stay exact-only.
                    if source.IsArray && target.IsArray {
                        // Distinct array identity was ruled out above.
                    } else if source.IsArray &&
                        target.IsInterface &&
                        target.IsGenericType &&
                        !ClrTypeUtilities.ImplementsInterfaceByName(source, target) {
                        if IsSafeArrayInterfaceVariance(target, source) {
                            return ImplicitConversionKind.Reference
                        }
                    } else {
                        return ImplicitConversionKind.Reference
                    }
                }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) || ex is InvalidOperationException {
                // MLC cross-context or missing-assembly paths throw; fall through to safe walks (#6425).
            }
        }
        // Issue #570/#610: cross-context reference upcast fallback. When the
        // same-context fast path above cannot fire (live-runtime ↔ MLC boundary),
        // walk the source's interface set and base-type chain by name.
        if target.IsInterface &&
            (
                ClrTypeUtilities.ImplementsInterfaceByName(source, target) ||
                    IsSafeArrayInterfaceVariance(target, source)
            ) {
            return ImplicitConversionKind.Reference
        }
        // Issue #3501: declaration-site generic-interface variance for a
        // non-array reference source. `ImplementsInterfaceByName` above
        // requires the closed generic arguments to match exactly, so a
        // variance-compatible instantiation (e.g. Roslyn's
        // `SymbolEqualityComparer : IEqualityComparer<ISymbol>` passed to a
        // `HashSet<IMethodSymbol>` constructor's contravariant
        // `IEqualityComparer<IMethodSymbol>` slot) fell through and failed
        // GS0267 even though C#/the CLR accept it. Mirrors
        // `IsSafeArrayInterfaceVariance` for the general interface case.
        if target.IsInterface && IsVariantGenericInterfaceConversion(target, source) {
            return ImplicitConversionKind.Reference
        }
        // Cross-context base-class walk (#610): covers inheritance across
        // reflection contexts (e.g. an MLC-loaded subclass passed to a
        // parameter typed as its live-runtime base class or vice versa).
        if !ClrTypeUtilities.SafeIsValueType(source) &&
            !ClrTypeUtilities.SafeIsValueType(target) &&
            !target.IsInterface {
            for var baseType Type? = ClrTypeUtilities.SafeGetBaseType(source);
                baseType != nil;
                baseType = ClrTypeUtilities.SafeGetBaseType(baseType) {
                if ClrTypeUtilities.AreSame(baseType, target) {
                    return ImplicitConversionKind.Reference
                }
            }
        }
        // Issue #658: supplementary interface check for user-defined G# classes.
        // When the binder is resolving a call that includes a user-class argument
        // whose CLR type is a surrogate (e.g. System.Object), the built-in checks
        // above won't recognise that the user class implements the target interface.
        // This callback lets the binder inject that knowledge.
        if supplementaryInterfaceCheck != nil && target.IsInterface && supplementaryInterfaceCheck(source, target) {
            return ImplicitConversionKind.Reference
        }
        if allowUserDefined {
            let udi Func[Type, Type, bool]? = UserDefinedImplicitConversionLookup
            if udi != nil && udi(source, target) {
                return ImplicitConversionKind.UserDefinedImplicit
            }
        }
        // Issue #889: a value-returning func/arrow literal (whose natural CLR
        // type is a Func<...>) is applicable to a void-returning delegate
        // parameter (System.Action / Action<...> / a named void delegate) by
        // discarding the trailing value. Ranked lowest so a value-preserving
        // Func<...> overload always wins when both are applicable. The binder's
        // void-izing rebind (RebindFunctionLiteralDelegateArguments) materializes
        // the actual discard for the selected literal argument.
        if IsValueReturningDelegateToVoidDelegate(target, source) {
            return ImplicitConversionKind.LambdaToVoidDelegate
        }
        // Issue #932: a func/arrow literal whose natural delegate type is a
        // Func<...>/Action<...> is applicable to a structurally identical but
        // differently-named delegate parameter (same parameter types and same
        // return type), e.g. `func(i Item) bool { ... }` → System.Predicate<Item>
        // for `Assert.DoesNotContain(items, predicate)`. Ranked lowest so an
        // exact (identity) delegate match always wins when both apply. Checked
        // last because the covariance / void-discard cases above already cover
        // the differing-return-type shapes; this only handles the exact-shape
        // delegate-kind mismatch.
        if IsStructurallyCompatibleDelegate(target, source) {
            return ImplicitConversionKind.DelegateStructuralMatch
        }
        // Issue #2142: a lambda/arrow literal (natural CLR type Func<…>/Action<…>)
        // converts to an expression-tree parameter Expression<TDelegate> when its
        // TDelegate is structurally compatible with the source delegate. The
        // conversion is ranked identically to the underlying delegate conversion
        // (so a competing plain-delegate overload is decided purely on parameter
        // specificity, as in C#: e.g. Queryable.Where over Enumerable.Where for an
        // IQueryable receiver).
        if TryClassifyLambdaToExpressionTree(target, source, supplementaryInterfaceCheck, out var expressionTreeKind) {
            return expressionTreeKind
        }
        return ImplicitConversionKind.None
    }

    /// ADR-0055 Tier 4 (#369): determines whether [`parameterType`](paramref)
    /// is one of the contextual targets to which an interpolated string converts —
    /// `System.IFormattable` or `System.FormattableString`. Compared by
    /// (cref:Type.FullName) so it is robust across reflection contexts
    /// (MetadataLoadContext vs. live runtime). By-ref parameters are peeled first.
    /// @param parameterType The candidate parameter type.
    /// @returns `true` when the parameter is a Tier-4 target.
    func IsFormattableStringTarget(parameterType Type?) bool {
        var parameterType = parameterType
        if parameterType == nil {
            return false
        }
        if parameterType.IsByRef {
            let elementType Type? = parameterType.GetElementType()
            if elementType == nil {
                return false
            }
            parameterType = elementType
        }
        let fullName = parameterType?.FullName
        return string.Equals(fullName, "System.FormattableString", StringComparison.Ordinal) ||
            string.Equals(fullName, "System.IFormattable", StringComparison.Ordinal)
    }

    /// Resolves a method-overload set against the supplied argument types and
    /// returns the unique best applicable candidate, or an ambiguity / no-
    /// match result.
    /// @typeparam T Candidate kind ((cref:MethodInfo) or (cref:ConstructorInfo)).
    /// @param candidates All candidate methods/ctors to consider.
    /// @param argTypes CLR types of the bound arguments in source order.
    /// @param explicitTypeArgs Issue #311: when non-`null`, the call site supplied an
    /// explicit type-argument list (e.g. `Array.Empty[string]()`). Only
    /// open generic method definitions whose arity matches are considered, and
    /// they are closed with these exact type arguments instead of inference.
    /// Non-generic and mismatched-arity candidates are dropped (matches C#'s
    /// rule that explicit type arguments require a matching generic method).
    /// @param projectTypeArgument Issue #321: projects an inferred type argument (a live host-runtime
    /// (cref:Type) taken from a bound argument) onto the reference load
    /// context that loaded the candidate methods, so
    /// (cref:MethodInfo.MakeGenericMethod) accepts it. Without this
    /// projection, closing a generic method such as
    /// `JsonSerializer.Serialize<TValue>` with an inferred
    /// `System.String` throws "was not loaded by the MetadataLoadContext".
    /// When `null` the inferred arguments are used as-is.
    /// Explicit type arguments are assumed to be pre-projected by the caller.
    /// @param interpolatedStringArgs ADR-0055 Tier 4 (#369): optional per-argument flags marking which
    /// arguments are interpolated-string expressions. A flagged argument may, in
    /// addition to its natural `string` type, convert to an
    /// `IFormattable`/`FormattableString` parameter. `null`
    /// (the default) disables the relaxation, preserving prior behaviour for all
    /// other call sites.
    /// @param argumentNames Issue #343: optional per-argument names supplied at the call site. Entries
    /// are `null` for positional arguments and the parameter name
    /// for named arguments (e.g. `F(1, x: 2)` → `[null, "x"]`). Named
    /// arguments must follow all positional arguments in source order; the binder
    /// pre-validates this layout. When non-`null`, each candidate's
    /// applicability check additionally requires that every named argument maps to
    /// a distinct parameter on that candidate, no positional slot is overwritten
    /// by a named slot, and every unfilled non-trailing slot is optional. The
    /// returned (cref:Result{T}.ParameterMapping) records, for each source
    /// argument index, the resolved parameter position so binding can preserve
    /// source evaluation order while presenting values in parameter order.
    /// @returns The resolution result.
    /// @param recoverTypeArgSymbols Issue #1325: optional callback that, given the closed candidate method,
    /// returns its recovered symbolic type-argument vector (open-arity order).
    /// Used so the generic value-type/struct constraint check can see through
    /// the `object` erasure of same-compilation user value types. When
    /// `null`, the constraint check relies solely on the CLR
    /// type arguments (prior behaviour).
    /// @param supplementaryInterfaceCheck Issue #658 / #1634: optional per-call user-class → CLR-interface
    /// applicability hook forwarded to (cref:ClassifyImplicit) while
    /// evaluating this call's candidates. Threaded as a parameter (rather than
    /// a shared mutable static) so concurrent and nested resolutions never
    /// observe another call's hook.
    /// @param constantNarrowingArgumentCheck Issue #1311 / #1634: optional per-call constant-narrowing
    /// applicability
    /// hook forwarded to (cref:EvaluateCandidate{T}) while evaluating
    /// this call's candidates. Threaded as a parameter for the same reentrancy/
    /// concurrency reason as [`supplementaryInterfaceCheck`](paramref).
    /// @param structuralProjectionArgumentCheck Optional binder callback that recognizes an argument's
    /// symbolic object
    /// shape as projectable to a candidate CLR parameter type.
    /// @param delegateArgumentCheck Optional binder callback for a delegate parameter. It answers
    /// (cref:ImplicitConversionKind.DelegateRefKindMismatch) when the ref/out/in metadata differs, which ranks
    /// the candidate last. Issue #5536: it answers (cref:ImplicitConversionKind.None) when a function value
    /// argument cannot keep its delegate, which makes the candidate inapplicable unless the slot is generic in
    /// the declaration and so possibly erased.
    /// @param methodGroupInference Optional callback that resolves a deferred method group from the input
    /// types of the candidate's delegate parameter for generic inference.
    /// @param methodGroupArgumentCheck Optional callback identifying which source arguments are deferred
    /// method
    /// groups, distinguishing them from other naturally untyped arguments.
    /// @param deferredInferenceArgs Argument slots whose CLR delegate shape contains symbolic types and
    /// therefore must not contribute erased evidence to generic inference.
    /// Their original CLR types still participate in applicability and ranking.
    /// @param functionLiteralArgumentCheck Optional callback identifying function-literal arguments whose
    /// body
    /// return may be implicitly converted to the candidate delegate return.
    /// @param erasedArgumentMismatchCheck Issue #3989: optional binder callback reporting that an argument
    /// matched
    /// this parameter only through its own CLR ERASURE, with no conversion
    /// between the real types. Consulted only at a slot that could not have
    /// acquired its `object` by erasure — see
    /// (cref:IsErasedGenericParameterSlot) — so an inferred generic slot
    /// is never second-guessed.
    /// @param explicitTypeArgIsGenuine Issue #4026: one flag per position of
    /// [`explicitTypeArgs`](paramref),
    /// true where the call site's explicit type argument names a type with a CLR
    /// identity of its own rather than an erasure SURROGATE standing in for a
    /// same-compilation type or an in-scope type parameter. A slot whose open
    /// declaration mentions only genuinely-pinned method type parameters did not
    /// acquire its closed shape by erasure, so it is not exempt from the #3989 /
    /// #4006 erased-argument checks — see
    /// (cref:IsErasedGenericParameterSlot). Null (the default) keeps every
    /// generic slot "possibly erased", which is the pre-#4026 behaviour.
    /// @param explicitTypeArgumentMismatchCheck Issue #4026 (review): the precise form of the same
    /// question, for a call
    /// that supplied explicit type arguments. Given an argument index and the
    /// raw candidate, reports that the argument's REAL type has no conversion
    /// to the parameter the emitted MethodSpec will actually have — the open
    /// parameter with the call's own type-argument SYMBOLS substituted in. It
    /// catches what a per-slot flag cannot: a call that pins one type parameter
    /// genuinely beside one it does not, where the whole slot is exempted and
    /// the genuine position's mismatch goes unchecked. Declines (returns false)
    /// wherever it cannot see the whole picture — see
    /// `ExpressionBinder.MakeExplicitTypeArgumentMismatchCheck`.
    /// @param openLiteralArgumentCheck Tests a deferred open literal against the parameter inferred from
    /// other
    /// arguments, such as a tuple containing `nil`.
    /// @param symbolicArgTypes Issue #4086: optional source-level argument types, aligned with
    /// [`argTypes`](paramref). They distinguish an inferred method
    /// type-parameter slot from a genuine (cref:object) parameter after
    /// both have erased to (cref:object) for reflection.
    /// @param symbolicArgumentConversionClassifier Issue #4054: optional binder callback that preserves a
    /// same-compilation argument's symbolic identity when CLR erasure loses or invents a conversion.
    /// Null defers to CLR classification; None authoritatively rejects the candidate,
    /// including CLR identity matches and contextual fallback paths.
    /// @param trailingParameterCountToIgnore Optional per-candidate count of trailing ABI-only parameters
    /// excluded
    /// from applicability and ranking.
    /// @param anonymousFunctionArgumentCheck Issue #6705: identifies function-literal arguments, which rank by
    /// their delegate return types (§12.6.4.5); a stored delegate value keeps ordinary conversion ranking.
    func Resolve[T MethodBase](
        candidates IEnumerable[T],
        argTypes IReadOnlyList[Type?],
        explicitTypeArgs IReadOnlyList[Type]? = nil,
        projectTypeArgument((Type) -> Type)? = nil,
        interpolatedStringArgs IReadOnlyList[bool]? = nil,
        argumentNames IReadOnlyList[string?]? = nil,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])? = nil,
        supplementaryInterfaceCheck((Type, Type) -> bool)? = nil,
        constantNarrowingArgumentCheck((int32, Type) -> bool)? = nil,
        structuralProjectionArgumentCheck((int32, Type) -> bool)? = nil,
        delegateArgumentCheck((int32, Type) -> ImplicitConversionKind?)? = nil,
        methodGroupInference((int32, IReadOnlyList[Type]) -> (Parameters[]Type, Return Type)?)? = nil,
        methodGroupArgumentCheck((int32) -> bool)? = nil,
        deferredInferenceArgs IReadOnlyList[bool]? = nil,
        functionLiteralArgumentCheck((int32) -> bool)? = nil,
        erasedArgumentMismatchCheck((int32, Type) -> bool)? = nil,
        explicitTypeArgIsGenuine IReadOnlyList[bool]? = nil,
        explicitTypeArgumentMismatchCheck((int32, MethodBase) -> bool)? = nil,
        openLiteralArgumentCheck((int32, Type) -> bool)? = nil,
        symbolicArgTypes IReadOnlyList[TypeSymbol]? = nil,
        symbolicArgumentConversionClassifier(
            (int32, Type, ParameterInfo, ImmutableArray[TypeSymbol?]) -> ImplicitConversionKind?
        )? = nil,
        trailingParameterCountToIgnore((MethodBase) -> int32)? = nil,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)? = nil,
        relaxDefaultConstructorConstraint bool = false,
        anonymousFunctionArgumentCheck((int32) -> bool)? = nil,
        preferDerivedDeclaringType bool = false,
        boundArguments IReadOnlyList[BoundExpression]? = nil,
        boundArgumentOffset int32 = 0,
        requireUniqueApplicable bool = false,
        staticRecoveryContext bool = false,
        contextualProbe bool = false,
        releasedIndexerRanking bool = false,
        contextualCall CallExpressionSyntax? = nil,
        releasedOnly bool = false
    ) Result[T] {
        let applicable = List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]()
        var firstMissingRef MissingAssemblyReferenceInfo? = nil
        let missingArgHierarchy = MissingArgHierarchyBox()
        missingArgHierarchy.RelaxDefaultConstructorConstraint = relaxDefaultConstructorConstraint
        missingArgHierarchy.IsFunctionLiteral = anonymousFunctionArgumentCheck
        let sourceArgumentType((int32) -> TypeSymbol?)? = (slot int32) -> {
            if symbolicArgTypes != nil && slot < symbolicArgTypes.Count {
                return symbolicArgTypes[slot]
            }
            let source = slot - boundArgumentOffset
            return if boundArguments != nil && source >= 0 && source < boundArguments.Count {
                boundArguments[source].Type
            } else {
                nil
            }
        }
        missingArgHierarchy.SourceArgumentType = sourceArgumentType
        var currentHierarchy = missingArgHierarchy
        // #6797: a receiver-aware callback defers a `new()`-only failure with a marker. The strict pass rejects the
        // candidate and asks for the relaxed pass; the relaxed pass accepts it, so GS0152 is reported only when the
        // candidate is applicable apart from `new()`.
        let recoverSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])? = if recoverTypeArgSymbols == nil {
            nil
        } else {
            (method MethodInfo, expanded bool) -> {
                let recovered = MemberLookup.ResolveDeferredDefaultConstructorConflict(
                    recoverTypeArgSymbols(method, expanded),
                    relaxDefaultConstructorConstraint,
                    out var deferred
                )
                if deferred && !relaxDefaultConstructorConstraint {
                    currentHierarchy.DefaultConstructorConstraintFailed = true
                }
                return recovered
            }
        }
        // Materialize the candidate set so we can run both the normal-form pass
        // and (if necessary) a second params-expansion pass without re-querying
        // the underlying enumerable.
        let candidateList = candidates as IReadOnlyCollection[T] ?? candidates.ToList()
        if !relaxDefaultConstructorConstraint {
            CallCandidateRecorder.RecordMethods(candidateList)
        }
        let expandedCandidates = List[T]()
        let nonArrayCarriers = HashSet[T]()
        let constantReturnForms = List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]()
        var hasParamsCandidate = false
        for rawCandidate in candidateList {
            if object.ReferenceEquals(rawCandidate, nil) {
                continue
            }
            // Issue #321: an overload's signature may reference types that cannot
            // be loaded or projected under the MetadataLoadContext used for
            // reference assemblies (e.g. the ref-struct Utf8JsonWriter, or types
            // living in transitive assemblies that were not supplied via /r:).
            // Reflecting over such a parameter (GetParameters / ParameterType)
            // throws a load exception. A single unloadable overload must not sink
            // the entire candidate set, otherwise an otherwise-resolvable method
            // such as JsonSerializer.Serialize(string) appears "not found". Treat
            // these candidates as simply not applicable and keep evaluating the
            // rest.
            let normalStart = applicable.Count
            try {
                EvaluateCandidate(
                    rawCandidate,
                    argTypes,
                    explicitTypeArgs,
                    projectTypeArgument,
                    applicable,
                    out var carrier,
                    interpolatedStringArgs,
                    argumentNames,
                    recoverSymbols,
                    supplementaryInterfaceCheck,
                    constantNarrowingArgumentCheck,
                    structuralProjectionArgumentCheck,
                    delegateArgumentCheck,
                    methodGroupInference,
                    methodGroupArgumentCheck,
                    deferredInferenceArgs,
                    functionLiteralArgumentCheck,
                    erasedArgumentMismatchCheck,
                    explicitTypeArgIsGenuine,
                    explicitTypeArgumentMismatchCheck,
                    openLiteralArgumentCheck,
                    symbolicArgTypes,
                    symbolicArgumentConversionClassifier,
                    trailingParameterCountToIgnore,
                    missingArgHierarchy
                )
                if carrier != nil {
                    hasParamsCandidate = true
                    if !carrier.IsArray {
                        nonArrayCarriers.Add(rawCandidate)
                    }
                }
            } catch (ex Exception) when ReferenceResolver.TryGetUnprojectableClrType(ex, out var unprojectableInfo) {
                if firstMissingRef == nil &&
                    ShouldRecordUnprojectableMissingRef(
                        rawCandidate,
                        argTypes,
                        trailingParameterCountToIgnore?(rawCandidate) ?? 0,
                        expanded: false
                    ) {
                    firstMissingRef = unprojectableInfo
                }
                expandedCandidates.Add(rawCandidate)
                continue
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                RecordMissingArgHierarchyFromTypes(argTypes, explicitTypeArgs, missingArgHierarchy)
                expandedCandidates.Add(rawCandidate)
                continue
            } finally {
                missingArgHierarchy.RecordUndecidedResult()
            }
            // An incompatible operator or delegate is not an implicit conversion;
            // unlike a container-nullability diagnostic it may permit expansion.
            var hasUsableNormalForm = false
            for var i = applicable.Count - 1; i >= normalStart; i-- {
                if HasConstantDelegateReturn(applicable[i].Conversions, applicable[i].ParamTypes) {
                    constantReturnForms.Add(applicable[i])
                    applicable.RemoveAt(i)
                    continue
                }
                if !HasDelegateRefKindMismatch(applicable[i].Conversions) &&
                    !HasUserDefinedConversionNullabilityMismatch(applicable[i].Conversions) &&
                    !applicable[i].Conversions.Contains(ImplicitConversionKind.MixedNilLambdaApplicability) {
                    hasUsableNormalForm = true
                }
            }
            if !hasUsableNormalForm {
                expandedCandidates.Add(rawCandidate)
            }
        }
        if !contextualProbe &&
            !releasedOnly &&
            !requireUniqueApplicable &&
            !staticRecoveryContext &&
            expandedCandidates.Count == 0 &&
            !hasParamsCandidate &&
            firstMissingRef == nil &&
            missingArgHierarchy.First == nil &&
            missingArgHierarchy.MissingConstraintMethod == nil {
            let preferred = TryPreferTaskForImportedAsyncNil(
                applicable,
                contextualCall,
                boundArguments,
                boundArgumentOffset,
                argumentNames
            )
            if preferred is {} nilResult {
                return nilResult
            }
        }
        var symbolicSpanArguments []?bool = nil
        if symbolicArgTypes != nil {
            for var i = 0; i < symbolicArgTypes.Count; i++ {
                if Conversion.NeedsSymbolicNominalProof(symbolicArgTypes[i]) &&
                    applicable.Any(
                        candidate -> i < candidate.Conversions.Length &&
                            UnwrapDiagnosticConversion(candidate.Conversions[i]) == ImplicitConversionKind.ArrayToSpan
                    ) {
                    symbolicSpanArguments ??= [argTypes.Count]bool
                    symbolicSpanArguments[i] = true
                }
            }
        }
        // Stage A uses the released pool: expand only arrays, and only if no normal form applies.
        let legacy = List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]()
        var unmaterializedSpans List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]? = nil
        var requiresSpanLifetimeRanking = false
        var hasSuspensionSyntax bool? = nil
        let blockStatementSlots = GetReleasedBlockStatementSlots(
            applicable,
            argTypes,
            contextualCall,
            boundArguments,
            boundArgumentOffset
        )
        let AddReleasedForm = func(
            candidate(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ) {
            // #7171 ranks safe span forms by source order, even when no span crosses a suspension.
            if candidate.Conversions.Contains(ImplicitConversionKind.ArrayToSpan) {
                hasSuspensionSyntax ??=
                contextualCall?.Arguments.Any(argument -> ContainsCallSuspensionSyntax(argument)) == true ||
                    boundArguments?.Any(argument -> ContainsCallSuspensionSyntax(argument.Syntax)) == true
            }
            if candidate.Conversions.Contains(ImplicitConversionKind.ArrayToSpanBeforeSuspension) ||
                hasSuspensionSyntax == true {
                requiresSpanLifetimeRanking = true
                return
            }
            if TryGetReleasedConversions(
                candidate.Method,
                candidate.ParamTypes,
                candidate.Mapping,
                argTypes,
                explicitTypeArgs,
                constantNarrowingArgumentCheck,
                candidate.IsExpanded,
                functionLiteralArgumentCheck,
                anonymousFunctionArgumentCheck,
                candidate.Conversions,
                symbolicArgTypes,
                symbolicParameterType,
                symbolicSpanArguments,
                blockStatementSlots,
                contextualCall,
                boundArguments,
                boundArgumentOffset,
                trailingParameterCountToIgnore,
                out var conversions,
                out var needsSpanMaterialization
            ) {
                let form = (
                    candidate.Method,
                    conversions,
                    candidate.ParamTypes,
                    candidate.Mapping,
                    candidate.IsExpanded
                )
                if needsSpanMaterialization {
                    unmaterializedSpans ??= List[
                        (
                            Method T,
                            Conversions[]ImplicitConversionKind,
                            ParamTypes[]Type,
                            Mapping[]?int32,
                            IsExpanded bool
                        )
                    ]()
                    unmaterializedSpans.Add(form)
                } else {
                    legacy.Add(form)
                }
            }
        }
        for candidate in applicable {
            AddReleasedForm(candidate)
        }
        var asyncValueLiteral = false
        for var i = 0; i < argTypes.Count; i++ {
            if GetCallLambda(contextualCall, boundArguments, i - boundArgumentOffset) is {IsAsync: true} lambda &&
                lambda.Body is not BlockExpressionSyntax &&
                ClrLoadContext.TryGetDelegateSignature(argTypes[i], out _, out var returnType) &&
                returnType is {IsGenericType: true} &&
                IsTaskType(returnType) &&
                !applicable.Any(candidate -> IsValueTaskDelegate(candidate.ParamTypes[i])) {
                asyncValueLiteral = true
                break
            }
        }
        // Provisional per-target probes are not final call selection.
        let contextualLambda = contextualProbe ||
            !releasedOnly &&
            !asyncValueLiteral &&
            blockStatementSlots == nil &&
            !hasParamsCandidate &&
            !argTypes.Any(type -> object.ReferenceEquals(type, InlineOutVarArgumentType)) &&
            HasLaterFixedTargetRanking(applicable, argTypes, anonymousFunctionArgumentCheck)
        let legacyHierarchy = MissingArgHierarchyBox()
        let scalarConstantCheck((int32, Type) -> bool)? = if constantNarrowingArgumentCheck != nil {
            (i int32, target Type) -> !ClrTypeUtilities.IsDelegateType(PeelByRef(target) ?? target) &&
                constantNarrowingArgumentCheck(i, target)
        } else {
            nil
        }
        let expandedForms = Dictionary[
            T,
            (
                Forms List[
                    (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
                ],
                Missing MissingAssemblyReferenceInfo?,
                Hierarchy MissingArgHierarchyBox,
                Carrier Type?
            )
        ]()
        let Expand = func(rawCandidate T)(
            Forms List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ],
            Missing MissingAssemblyReferenceInfo?,
            Hierarchy MissingArgHierarchyBox,
            Carrier Type?
        ) {
            if expandedForms.TryGetValue(rawCandidate, out var cached) {
                return cached
            }
            let forms = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]()
            let hierarchy = MissingArgHierarchyBox(){
                RelaxDefaultConstructorConstraint = relaxDefaultConstructorConstraint,
                SourceArgumentType = sourceArgumentType,
                IsFunctionLiteral = anonymousFunctionArgumentCheck
            }
            var missing MissingAssemblyReferenceInfo? = nil
            var carrier Type? = nil
            currentHierarchy = hierarchy
            try {
                EvaluateExpandedParamsCandidate(
                    rawCandidate,
                    argTypes,
                    explicitTypeArgs,
                    projectTypeArgument,
                    forms,
                    out carrier,
                    interpolatedStringArgs,
                    argumentNames,
                    recoverSymbols,
                    supplementaryInterfaceCheck,
                    scalarConstantCheck,
                    structuralProjectionArgumentCheck,
                    delegateArgumentCheck,
                    methodGroupInference,
                    methodGroupArgumentCheck,
                    erasedArgumentMismatchCheck,
                    explicitTypeArgIsGenuine,
                    explicitTypeArgumentMismatchCheck,
                    deferredInferenceArgs,
                    openLiteralArgumentCheck,
                    symbolicArgTypes,
                    symbolicArgumentConversionClassifier,
                    trailingParameterCountToIgnore,
                    hierarchy
                )
            } catch (ex Exception) when ReferenceResolver.TryGetUnprojectableClrType(ex, out var unprojectable) {
                if ShouldRecordUnprojectableMissingRef(
                    rawCandidate,
                    argTypes,
                    trailingParameterCountToIgnore?(rawCandidate) ?? 0,
                    expanded: true
                ) {
                    missing = unprojectable
                }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                RecordMissingArgHierarchyFromTypes(argTypes, explicitTypeArgs, hierarchy)
            } finally {
                hierarchy.RecordUndecidedResult()
                currentHierarchy = missingArgHierarchy
            }
            let result = (Forms: forms, Missing: missing, Hierarchy: hierarchy, Carrier: carrier)
            expandedForms.Add(rawCandidate, result)
            return result
        }
        var legacyMissingRef = firstMissingRef
        // Expansion cannot establish a released winner when normal applicability
        // depends on an array element that CLR reflection has erased.
        if !contextualLambda &&
            !requiresSpanLifetimeRanking &&
            symbolicSpanArguments == nil &&
            !legacy.Any(
                candidate -> (!staticRecoveryContext || candidate.Method.IsStatic) &&
                    !HasDelegateRefKindMismatch(candidate.Conversions) &&
                    !HasUserDefinedConversionNullabilityMismatch(candidate.Conversions) &&
                    !HasSymbolicConversionMismatch(candidate.Conversions) &&
                    !candidate.Conversions.Contains(ImplicitConversionKind.MixedNilLambdaApplicability)
            ) {
            for candidate in candidateList {
                if object.ReferenceEquals(candidate, nil) || nonArrayCarriers.Contains(candidate) {
                    continue
                }
                let expanded = Expand(candidate)
                if expanded.Carrier is {IsArray: false} {
                    continue
                }
                for form in expanded.Forms {
                    AddReleasedForm(form)
                }
                legacyMissingRef ??= expanded.Missing
                legacyHierarchy.Include(expanded.Hierarchy)
            }
        }
        // Keep a fixed lambda target when the only alternative packs that lambda into a newer carrier.
        if legacy.Count == 0 && applicable.Count == 0 && nonArrayCarriers.Count > 0 && constantReturnForms.Count == 1 {
            let fixedForm = constantReturnForms[0]
            var formCount = 0
            var collectionConsumesLiteral = false
            for candidate in expandedCandidates {
                let expansion = Expand(candidate)
                for form in expansion.Forms {
                    formCount++
                    if expansion.Carrier is {IsArray: false} {
                        let tail = form.Method.GetParameters().Length -
                        (trailingParameterCountToIgnore?(form.Method) ?? 0) - 1
                        collectionConsumesLiteral = true
                        for var i = 0; i < fixedForm.Conversions.Length; i++ {
                            if IsConstantDelegateReturn(fixedForm.Conversions[i], fixedForm.ParamTypes[i]) &&
                                MapArgumentToParameter(form.Mapping, i, tail, true) != tail {
                                collectionConsumesLiteral = false
                                break
                            }
                        }
                    }
                }
                if formCount > 1 {
                    break
                }
            }
            if formCount == 1 && collectionConsumesLiteral {
                AddReleasedForm(fixedForm)
            }
        }
        // The released and modern selectors share the same declaring-type tier.
        var unfilteredLegacy List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]? = nil
        var unfilteredApplicable List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]? = nil
        if !preferDerivedDeclaringType && candidateList.Count > 1 {
            let owners = Dictionary[MethodBase, Type?]()
            for candidate in candidateList {
                if candidate is MethodInfo method &&
                    !(method.IsSpecialName && method.Name.StartsWith("op_", StringComparison.Ordinal)) {
                    owners[GetOverloadMethodDefinition(method)] = GetOverloadSlotOwner(method)
                }
            }
            if owners.Values.Any(
                (derived Type?) -> owners.Values.Any((ancestor Type?) -> OverloadOwnerHides(derived, ancestor))
            ) {
                let HasTierLambdaShape = (method T, targets []Type, mapping []?int32, expanded bool) -> {
                    for var i = 0; i < targets.Length; i++ {
                        if GetCallLambda(contextualCall, boundArguments, i - boundArgumentOffset) is {} lambda {
                            var targetDependsOnInferredLambda = false
                            if explicitTypeArgs == nil &&
                                method is MethodInfo{IsGenericMethod: true} generic &&
                                GetOpenMethodDefinition(generic) is {} openMethod &&
                                lambda.Parameters.Any(parameter -> parameter.Type == nil) &&
                                Enumerable
                                    .Range(0, targets.Length)
                                    .All(
                                        index ->
                                        GetCallLambda(
                                            contextualCall,
                                            boundArguments,
                                            index - boundArgumentOffset
                                        ) != nil
                                    ) {
                                let parameters = openMethod.GetParameters()
                                let tail = parameters.Length - (trailingParameterCountToIgnore?(method) ?? 0) - 1
                                let slot = MapArgumentToParameter(mapping, i, tail, expanded)
                                let formal = if expanded && slot == tail {
                                    GetParamsElementClrType(parameters[slot].ParameterType)
                                } else {
                                    parameters[slot].ParameterType
                                }
                                targetDependsOnInferredLambda =
                                formal != nil && formal.IsGenericParameter && formal.DeclaringMethod != nil
                            }
                            let _ = MemberLookup.TryGetLambdaTargetFunctionType(targets[i], out var target)
                            if !CallBindingHandleQueries.CanLambdaEstablishDeclaringTier(
                                lambda,
                                target,
                                targetDependsOnInferredLambda
                            ) {
                                return false
                            }
                        }
                    }
                    return true
                }
                let HasCompetingLambdaInputs = (
                    candidates List[
                        (
                            Method T,
                            Conversions[]ImplicitConversionKind,
                            ParamTypes[]Type,
                            Mapping[]?int32,
                            IsExpanded bool
                        )
                    ]
                ) -> {
                    for var i = 0; i < argTypes.Count; i++ {
                        if !(
                            GetCallLambda(contextualCall, boundArguments, i - boundArgumentOffset) is {} lambda &&
                                lambda.Parameters.Any(parameter -> parameter.Type == nil)
                        ) {
                            continue
                        }
                        var first []?Type = nil
                        for form in candidates {
                            if !ClrLoadContext.TryGetDelegateSignature(form.ParamTypes[i], out var inputs, out _) {
                                continue
                            }
                            if !(first is {} prior) {
                                first = inputs
                            } else if prior.Length != inputs.Length ||
                                Enumerable
                                    .Range(0, inputs.Length)
                                    .Any((index int32) -> !ClrTypeUtilities.AreSame(prior[index], inputs[index])) {
                                return true
                            }
                        }
                    }
                    return false
                }
                let forms = applicable.ToList()
                for candidate in expandedCandidates {
                    forms.AddRange(Expand(candidate).Forms)
                }
                FinalizeMixedNilApplicability(forms, argTypes.Count)
                let beforeApplicability = forms.ToList()
                forms.RemoveAll(
                    form -> !HasTierLambdaShape(form.Method, form.ParamTypes, form.Mapping, form.IsExpanded) ||
                        HasDelegateRefKindMismatch(form.Conversions) ||
                        HasUserDefinedConversionNullabilityMismatch(form.Conversions) ||
                        HasContainerNullabilityMismatch(form.Conversions) ||
                        HasSymbolicConversionMismatch(form.Conversions)
                )
                let beforeTier = legacy.ToList()
                let RejectLambdaForm = (
                    form(
                        Method T,
                        Conversions[]ImplicitConversionKind,
                        ParamTypes[]Type,
                        Mapping[]?int32,
                        IsExpanded bool
                    )
                ) -> !HasTierLambdaShape(form.Method, form.ParamTypes, form.Mapping, form.IsExpanded)
                // A lambda shape only ranks tiers. With no other viable form, removing it would
                // reject a call that ordinary overload resolution accepts. Keep that removal when
                // the candidates disagree about an untyped parameter: only the tier filter could
                // have typed the lambda, and keeping the form would newly discard its value.
                if forms.Count > 0 || HasCompetingLambdaInputs(beforeApplicability) {
                    legacy.RemoveAll(RejectLambdaForm)
                    unmaterializedSpans?.RemoveAll(RejectLambdaForm)
                    applicable.RemoveAll(RejectLambdaForm)
                    for candidate in expandedCandidates {
                        Expand(candidate).Forms.RemoveAll(RejectLambdaForm)
                    }
                }
                let hasSpanAlternative = forms.Any(
                    form -> IsMaterializableSpanAlternative(form.Method, form.Conversions, staticRecoveryContext)
                )
                let hiddenOwners = HashSet[Type]()
                for form in forms {
                    if (
                        hasSpanAlternative &&
                            form.Conversions.Contains(ImplicitConversionKind.ArrayToSpanBeforeSuspension)
                    ) ||
                        !owners.TryGetValue(GetOverloadMethodDefinition(form.Method), out var owner) {
                        continue
                    }
                    for ancestor in owners.Values {
                        if ancestor != nil && OverloadOwnerHides(owner, ancestor) {
                            hiddenOwners.Add(ancestor)
                        }
                    }
                }
                if hiddenOwners.Count > 0 {
                    let IsHidden = (method T) -> owners.TryGetValue(
                        GetOverloadMethodDefinition(method),
                        out var owner
                    ) &&
                        owner != nil &&
                        hiddenOwners.Contains(owner)
                    legacy.RemoveAll(form -> IsHidden(form.Method))
                    unmaterializedSpans?.RemoveAll(form -> IsHidden(form.Method))
                    applicable.RemoveAll(form -> IsHidden(form.Method))
                    expandedCandidates.RemoveAll(IsHidden)
                }
                if beforeTier.Count != legacy.Count {
                    unfilteredLegacy = beforeTier
                }
                if hiddenOwners.Count > 0 {
                    unfilteredApplicable = beforeApplicability
                }
            }
        }
        if !contextualLambda &&
            !requiresSpanLifetimeRanking &&
            legacyMissingRef == nil &&
            missingArgHierarchy.MissingConstraintMethod == nil &&
            missingArgHierarchy.First == nil &&
            legacyHierarchy.MissingConstraintMethod == nil &&
            legacyHierarchy.First == nil {
            FinalizeMixedNilApplicability(legacy, argTypes.Count)
            let SelectReleased = func(
                pool List[
                    (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
                ]
            ) Result[T] {
                return SelectApplicable(
                    pool,
                    argTypes,
                    argumentNames,
                    trailingParameterCountToIgnore,
                    symbolicParameterType,
                    recoverSymbols,
                    symbolicArgTypes,
                    anonymousFunctionArgumentCheck,
                    preferDerivedDeclaringType,
                    requireUniqueApplicable,
                    staticRecoveryContext,
                    modernRanking: false,
                    releasedContextualTie: asyncValueLiteral,
                    releasedShapeProbe: releasedOnly
                )
            }
            let released = if unfilteredLegacy != nil {
                FinalizeMixedNilApplicability(unfilteredLegacy, argTypes.Count)
                let beforeTier = SelectReleased(unfilteredLegacy)
                if beforeTier.Best is {} winner &&
                    !legacy.Any(
                        form -> object.ReferenceEquals(form.Method, winner) && form.IsExpanded == beforeTier.IsExpanded
                    ) {
                    SelectReleased(legacy)
                } else {
                    beforeTier
                }
            } else {
                SelectReleased(legacy)
            }
            if released.Outcome == ResolutionOutcome.Resolved &&
                !(
                    releasedIndexerRanking &&
                        released.IsExpanded &&
                        released.Best is {} indexGetter &&
                        expandedForms.TryGetValue(indexGetter, out var indexForm) &&
                        IsUnsupportedReleasedIndexerCarrier(indexForm.Carrier)
                ) &&
                (
                    boundArguments == nil ||
                        legacy.Any(
                            candidate -> object.ReferenceEquals(candidate.Method, released.Best) &&
                                candidate.IsExpanded == released.IsExpanded &&
                                !HasContainerNullabilityMismatch(candidate.Conversions) &&
                                !HasDelegateRefKindMismatch(candidate.Conversions) &&
                                !HasUserDefinedConversionNullabilityMismatch(candidate.Conversions) &&
                                !HasSymbolicConversionMismatch(candidate.Conversions)
                        )
                ) {
                let pendingSpans = unmaterializedSpans
                if pendingSpans == nil {
                    if !releasedOnly &&
                        !contextualProbe &&
                        !requireUniqueApplicable &&
                        candidateList.Count == 2 &&
                        applicable.Count == 2 &&
                        !released.IsExpanded &&
                        expandedCandidates.Count == 0 &&
                        argTypes.Count == 1 &&
                        boundArgumentOffset == 0 &&
                        argumentNames?.Any(name -> name != nil) != true &&
                        symbolicArgTypes != nil &&
                        symbolicArgTypes.Count == 1 &&
                        symbolicArgTypes[0] is FunctionTypeSymbol source &&
                        methodGroupArgumentCheck?(0) != true &&
                        anonymousFunctionArgumentCheck?(0) != true &&
                        (
                            if boundArguments != nil {
                                boundArguments.Count == 1 && boundArguments[0] is BoundVariableExpression
                            } else {
                                contextualCall != nil &&
                                    contextualCall.Arguments.Count == 1 &&
                                    contextualCall.Arguments[0] is NameExpressionSyntax
                            }
                        ) &&
                        released.Best is MethodInfo objectMethod &&
                        symbolicParameterType != nil {
                        for form in applicable {
                            if !form.IsExpanded &&
                                form.Conversions[0] is (
                                    ImplicitConversionKind.Reference or ImplicitConversionKind.StructuralProjection
                                ) &&
                                form.Method is MethodInfo delegateMethod &&
                                IsBetterStoredDelegateOverload(
                                    source,
                                    delegateMethod,
                                    objectMethod,
                                    symbolicParameterType
                                ) {
                                return Result[T].Single(form.Method)
                            }
                        }
                    }
                    return released
                }
                // The old ranker could see a CLR span operator even when it could not
                // emit the conversion. Do not let removing that form create a winner
                // in an otherwise ambiguous normal-form call. Never select the form.
                let diagnosticPool = legacy.ToList()
                for form in pendingSpans {
                    if released.IsExpanded == form.IsExpanded {
                        diagnosticPool.Add(form)
                    }
                }
                let historical = SelectReleased(diagnosticPool)
                if historical.Outcome != ResolutionOutcome.Ambiguous &&
                    (
                        released.Best is MethodInfo{IsStatic: true} direct &&
                            !MemberLookup.HasExtensionAttribute(direct) &&
                            !released.IsExpanded ||
                            object.ReferenceEquals(historical.Best, released.Best)
                    ) {
                    return released
                }
            }
        }

        if releasedOnly {
            return Result[T].NoneApplicable()
        }
        // Stage B admits each candidate in its applicable form, including expanded collections.
        for candidate in expandedCandidates {
            let expanded = Expand(candidate)
            applicable.AddRange(expanded.Forms)
            firstMissingRef ??= expanded.Missing
            missingArgHierarchy.Include(expanded.Hierarchy)
        }
        FinalizeMixedNilApplicability(applicable, argTypes.Count)
        if applicable.Count == 0 ||
            firstMissingRef != nil ||
            missingArgHierarchy.MissingConstraintMethod != nil ||
            missingArgHierarchy.First != nil {
            if applicable.Count == 0 && boundArguments != nil {
                var retryTypes []?Type? = nil
                var retrySymbols []?TypeSymbol = nil
                for var i = 0; i < boundArguments.Count && i + boundArgumentOffset < argTypes.Count; i++ {
                    if boundArguments[i] is BoundAddressOfExpression{DeclaredInStorage: {} declared} {
                        let slot = i + boundArgumentOffset
                        retryTypes ??= argTypes.ToArray()
                        let pointeeClr = NullableLifting.GetEffectiveClrType(declared.Operand.Type) ?? typeof(object)
                        retryTypes[slot] = pointeeClr.MakeByRefType()
                        if symbolicArgTypes != nil && slot < symbolicArgTypes.Count {
                            retrySymbols ??= symbolicArgTypes.ToArray()
                            retrySymbols[slot] = declared.Type
                        }
                    }
                }
                if retryTypes != nil {
                    let alternativeCount = boundArguments.Count(
                        (argument BoundExpression) -> argument is BoundAddressOfExpression{DeclaredInStorage: != nil}
                    )
                    let passes = if alternativeCount > 1 { 2 } else { 1 }
                    for var pass = 0; pass < passes; pass++ {
                        let mixed = pass == 1
                        let retryCandidates = if mixed {
                            candidateList.Where((candidate T) -> candidate is not MethodInfo{IsGenericMethod: true})
                        } else {
                            candidateList
                        }
                        let retry = Resolve[T](
                            retryCandidates,
                            if mixed { argTypes } else { retryTypes },
                            explicitTypeArgs,
                            projectTypeArgument,
                            interpolatedStringArgs,
                            argumentNames,
                            recoverTypeArgSymbols,
                            supplementaryInterfaceCheck,
                            constantNarrowingArgumentCheck,
                            structuralProjectionArgumentCheck,
                            delegateArgumentCheck,
                            methodGroupInference,
                            methodGroupArgumentCheck,
                            deferredInferenceArgs,
                            functionLiteralArgumentCheck,
                            erasedArgumentMismatchCheck,
                            explicitTypeArgIsGenuine,
                            explicitTypeArgumentMismatchCheck,
                            openLiteralArgumentCheck,
                            if mixed { symbolicArgTypes } else { retrySymbols ?? symbolicArgTypes },
                            (
                                index int32,
                                target Type,
                                parameter ParameterInfo,
                                inferred ImmutableArray[TypeSymbol?]
                            ) -> {
                                let source = index - boundArgumentOffset
                                if source >= 0 &&
                                    source < boundArguments.Count &&
                                    boundArguments[source] is BoundAddressOfExpression{
                                        DeclaredInStorage: {} declared
                                    } address {
                                    let kind = RefCapabilities.GetParameterRefKind(parameter)
                                    if !target.IsByRef ||
                                        !RefCapabilities.IsCompatibleArgumentRefKind(kind, RefKind.In) {
                                        return ImplicitConversionKind.None
                                    }
                                    let parameterType = if parameter.Member is MethodBase method &&
                                        symbolicParameterType?(method, parameter.Position, false) is {} symbolic {
                                        symbolic
                                    } else {
                                        ClrNullability.GetParameterTypeSymbol(parameter)
                                    }
                                    let pointee = if parameterType is ByRefTypeSymbol reference {
                                        reference.PointeeType
                                    } else {
                                        parameterType
                                    }
                                    return if ByRefStorageMatching.IsExactStorageMatch(
                                        declared.Operand.Type,
                                        pointee
                                    ) != nil ||
                                        (
                                            mixed &&
                                                ByRefStorageMatching.IsExactStorageMatch(
                                                    address.Operand.Type,
                                                    pointee
                                                ) != nil
                                        ) {
                                        ImplicitConversionKind.Identity
                                    } else {
                                        ImplicitConversionKind.None
                                    }
                                }
                                return symbolicArgumentConversionClassifier?(index, target, parameter, inferred)
                            },
                            trailingParameterCountToIgnore,
                            symbolicParameterType,
                            relaxDefaultConstructorConstraint,
                            anonymousFunctionArgumentCheck,
                            preferDerivedDeclaringType: preferDerivedDeclaringType,
                            requireUniqueApplicable: mixed,
                            staticRecoveryContext: staticRecoveryContext,
                            contextualProbe: contextualProbe,
                            releasedIndexerRanking: releasedIndexerRanking,
                            contextualCall: contextualCall
                        )
                        if retry.Outcome == ResolutionOutcome.Resolved {
                            return retry
                        }
                        if retry.Outcome == ResolutionOutcome.Ambiguous {
                            break
                        }
                    }
                }
            }
            // #6671: when only a `new()` constraint rejected a generic candidate, resolve again without it to name the
            // failing type argument instead of reporting that no function was found.
            if applicable.Count == 0 &&
                firstMissingRef == nil &&
                missingArgHierarchy.MissingConstraintMethod == nil &&
                missingArgHierarchy.First == nil &&
                missingArgHierarchy.DefaultConstructorConstraintFailed &&
                !relaxDefaultConstructorConstraint {
                let relaxed = Resolve[T](
                    candidateList,
                    argTypes,
                    explicitTypeArgs,
                    projectTypeArgument,
                    interpolatedStringArgs,
                    argumentNames,
                    recoverTypeArgSymbols,
                    supplementaryInterfaceCheck,
                    constantNarrowingArgumentCheck,
                    structuralProjectionArgumentCheck,
                    delegateArgumentCheck,
                    methodGroupInference,
                    methodGroupArgumentCheck,
                    deferredInferenceArgs,
                    functionLiteralArgumentCheck,
                    erasedArgumentMismatchCheck,
                    explicitTypeArgIsGenuine,
                    explicitTypeArgumentMismatchCheck,
                    openLiteralArgumentCheck,
                    symbolicArgTypes,
                    symbolicArgumentConversionClassifier,
                    trailingParameterCountToIgnore,
                    symbolicParameterType,
                    relaxDefaultConstructorConstraint: true,
                    preferDerivedDeclaringType: preferDerivedDeclaringType,
                    requireUniqueApplicable: requireUniqueApplicable,
                    staticRecoveryContext: staticRecoveryContext,
                    contextualProbe: contextualProbe,
                    releasedIndexerRanking: releasedIndexerRanking,
                    contextualCall: contextualCall
                )
                if relaxed.Outcome == ResolutionOutcome.NoneApplicable {
                    return Result[T].NoneApplicable()
                }
                let relaxedRecoverSymbols(
                    (MethodInfo, bool) -> ImmutableArray[TypeSymbol?]
                )? = if recoverTypeArgSymbols == nil {
                    nil
                } else {
                    (method MethodInfo, expanded bool) -> MemberLookup.ResolveDeferredDefaultConstructorConflict(
                        recoverTypeArgSymbols(method, expanded),
                        relaxDefaultConstructor: true,
                        out _
                    )
                }
                return Result[T].NoneApplicable(
                    defaultConstructorConstraintFailure: FindDefaultConstructorConstraintFailure(
                        relaxed,
                        relaxedRecoverSymbols
                    ) ??
                        missingArgHierarchy.DefaultConstructorFailure
                )
            }
            return Result[T].NoneApplicable(
                firstMissingRef,
                missingArgHierarchy.First,
                missingArgHierarchy.MissingConstraintMethod
            )
        }
        let RankModern = func(
            pool List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]
        ) Result[T] {
            return SelectApplicable(
                pool,
                argTypes,
                argumentNames,
                trailingParameterCountToIgnore,
                symbolicParameterType,
                recoverSymbols,
                symbolicArgTypes,
                anonymousFunctionArgumentCheck,
                preferDerivedDeclaringType,
                requireUniqueApplicable,
                staticRecoveryContext,
                modernRanking: true
            )
        }
        if unfilteredApplicable != nil && applicable.Count > 1 {
            let beforeTier = RankModern(unfilteredApplicable)
            if beforeTier.Best is {} winner &&
                applicable.Any(
                    form ->
                    object.ReferenceEquals(form.Method, winner) && form.IsExpanded == beforeTier.IsExpanded
                ) {
                return beforeTier
            }
            if beforeTier.Outcome == ResolutionOutcome.Ambiguous {
                let alternatives = applicable.Select(form -> form.Method).Distinct().ToImmutableArray()
                if alternatives.Length > 1 {
                    return Result[T].AmbiguousResult(alternatives)
                }
            }
        }
        return RankModern(applicable)
    }

    internal func IsUnsupportedReleasedIndexerCarrier(carrier Type?) bool ->
    carrier != nil &&
        carrier.IsArray &&
        carrier.GetElementType() is {} element &&
        NullableLifting.IsValueTypeNullableClr(element)

    private func GetCallLambda(
        call CallExpressionSyntax?,
        arguments IReadOnlyList[BoundExpression]?,
        index int32
    ) LambdaExpressionSyntax? {
        if index < 0 {
            return nil
        }
        if call != nil && index < call.Arguments.Count {
            return OverloadResolver.GetLambdaArgumentSyntax(
                OverloadResolver.UnwrapNamedArgumentValue(call.Arguments[index])
            )
        }
        if arguments != nil && index < arguments.Count {
            let argument = arguments[index]
            return if LambdaBinder.TryGetFunctionLiteral(argument, out var literal) {
                literal.Syntax as LambdaExpressionSyntax
            } else {
                OverloadResolver.GetLambdaArgumentSyntax(argument.Syntax as ExpressionSyntax)
            }
        }
        return nil
    }

    private func TryPreferTaskForImportedAsyncNil[T MethodBase](
        applicable List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ],
        call CallExpressionSyntax?,
        arguments IReadOnlyList[BoundExpression]?,
        offset int32,
        argumentNames IReadOnlyList[string?]?
    ) Result[T]? {
        if applicable.Count != 2 {
            return nil
        }
        let a = applicable[0]
        let b = applicable[1]
        if a.Method is not MethodInfo methodA ||
            b.Method is not MethodInfo methodB ||
            a.ParamTypes.Length != b.ParamTypes.Length {
            return nil
        }
        // Only the two spelling forms of an async nil value participate.
        var slot = -1
        for var i = offset; i < a.ParamTypes.Length; i++ {
            if GetCallLambda(call, arguments, i - offset) is {IsAsync: true} lambda {
                let tail = if lambda.Body is BlockExpressionSyntax block { block.Expression } else { lambda.Body }
                if tail is not LiteralExpressionSyntax{LiteralToken: {Kind: SyntaxKind.NilKeyword}} {
                    continue
                }
                if slot >= 0 {
                    return nil
                }
                slot = i
            }
        }
        if slot < 0 ||
            !ClrTypeUtilities.AreSame(methodA.DeclaringType, methodB.DeclaringType) ||
            methodA.IsStatic != methodB.IsStatic ||
            GetGenericArity(methodA) != GetGenericArity(methodB) ||
            methodA.GetParameters().Length != a.ParamTypes.Length ||
            methodB.GetParameters().Length != b.ParamTypes.Length ||
            a.ParamTypes[slot].IsByRef ||
            b.ParamTypes[slot].IsByRef ||
            HasDelegateRefKindMismatch(a.Conversions) ||
            HasDelegateRefKindMismatch(b.Conversions) ||
            HasContainerNullabilityMismatch(a.Conversions) ||
            HasContainerNullabilityMismatch(b.Conversions) ||
            HasSymbolicConversionMismatch(a.Conversions) ||
            HasSymbolicConversionMismatch(b.Conversions) ||
            HasUserDefinedConversionNullabilityMismatch(a.Conversions) ||
            HasUserDefinedConversionNullabilityMismatch(b.Conversions) {
            return nil
        }
        for var i = 0; i < a.ParamTypes.Length; i++ {
            if (a.Mapping?[i] ?? i) != (b.Mapping?[i] ?? i) ||
                i != slot &&
                (
                    a.Conversions[i] != b.Conversions[i] ||
                        a.Conversions[i] is not(
                            ImplicitConversionKind.Identity or
                                ImplicitConversionKind.Reference or
                                ImplicitConversionKind.Boxing
                        ) ||
                        !ClrTypeUtilities.AreSame(a.ParamTypes[i], b.ParamTypes[i])
                ) {
                return nil
            }
        }
        if !ClrLoadContext.TryGetDelegateSignature(a.ParamTypes[slot], out var inputsA, out var outputA) ||
            !ClrLoadContext.TryGetDelegateSignature(b.ParamTypes[slot], out var inputsB, out var outputB) ||
            inputsA.Length != inputsB.Length ||
            outputA == nil ||
            outputB == nil {
            return nil
        }
        for var i = 0; i < inputsA.Length; i++ {
            if !ClrTypeUtilities.AreSame(inputsA[i], inputsB[i]) {
                return nil
            }
        }
        let pa = methodA.GetParameters()[a.Mapping?[slot] ?? slot]
        let pb = methodB.GetParameters()[b.Mapping?[slot] ?? slot]
        if !ClrLoadContext.TryGetDelegateSignature(
            ClrNullability.GetOpenParameterDefinition(pa).ParameterType,
            out _,
            out var openA
        ) ||
            !ClrLoadContext.TryGetDelegateSignature(
                ClrNullability.GetOpenParameterDefinition(pb).ParameterType,
                out _,
                out var openB
            ) {
            return nil
        }
        let winner = if IsGenericTaskResult(openA) &&
            IsGenericTaskResult(outputA) &&
            ClrTypeUtilities.AreSame(openB, typeof(ValueTask)) &&
            ClrTypeUtilities.AreSame(outputB, typeof(ValueTask)) {
            a
        } else if IsGenericTaskResult(openB) &&
            IsGenericTaskResult(outputB) &&
            ClrTypeUtilities.AreSame(openA, typeof(ValueTask)) &&
            ClrTypeUtilities.AreSame(outputA, typeof(ValueTask)) {
            b
        } else {
            return nil
        }
        let parameterIndex = winner.Mapping?[slot] ?? slot
        let target = ClrNullability.GetParameterTypeSymbol(winner.Method.GetParameters()[parameterIndex])
        if !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target.StripTopLevelReferenceNullability(), out var fn) ||
            !AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(fn.ReturnType, out var resultType) ||
            !Conversion.Classify(TypeSymbol.Null, resultType).IsImplicit {
            return nil
        }
        return Result[T].Single(winner.Method, BuildMappingArray(winner.Mapping, argumentNames), false)
    }

    private func IsGenericTaskResult(type Type?) bool ->
    type != nil && type.IsGenericType && ClrTypeUtilities.AreSame(type.GetGenericTypeDefinition(), typeof(Task[_]))

    private func ContainsCallSuspensionSyntax(argument SyntaxNode?) bool {
        if argument == nil {
            return false
        }
        let pending = Stack[SyntaxNode]()
        pending.Push(argument)
        while pending.Count != 0 {
            let node = pending.Pop()
            if node is AwaitExpressionSyntax or
                UnaryExpressionSyntax{OperatorToken: {Kind: SyntaxKind.LeftArrowToken}} {
                return true
            }
            if node is not(LambdaExpressionSyntax or FunctionLiteralExpressionSyntax or FunctionDeclarationSyntax) {
                for child in node.GetChildren() {
                    if child is not SyntaxToken {
                        pending.Push(child)
                    }
                }
            }
        }
        return false
    }

    private func IsValueTaskDelegate(type Type) bool ->
    ClrLoadContext.TryGetDelegateSignature(PeelByRef(type) ?? type, out _, out var result) &&
        (
            result?.FullName == "System.Threading.Tasks.ValueTask" ||
                result?.FullName?.StartsWith("System.Threading.Tasks.ValueTask`1", StringComparison.Ordinal) == true
        )

    private func HasLaterFixedTargetRanking[T MethodBase](
        candidates List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ],
        arguments IReadOnlyList[Type?],
        anonymousFunctionArgumentCheck((int32) -> bool)?
    ) bool {
        if candidates.Count < 2 {
            return false
        }
        // #6752 and #6799 compare fixed delegate or literal targets. Keep
        // those fixes when no other supplied argument distinguishes the signatures.
        var targetArgument = false
        for var i = 0; i < arguments.Count; i++ {
            let literal = anonymousFunctionArgumentCheck?(i) == true ||
                arguments[i] == nil ||
                object.ReferenceEquals(arguments[i], DefaultLiteralArgumentType)
            if literal {
                targetArgument = true
            } else {
                let first = candidates[0].ParamTypes[i]
                if candidates.Any(candidate -> !ClrTypeUtilities.AreSame(first, candidate.ParamTypes[i])) {
                    return false
                }
            }
        }
        return targetArgument
    }

    private func TryGetReleasedConversions(
        method MethodBase,
        targets []Type,
        mapping []?int32,
        sources IReadOnlyList[Type?],
        explicitTypeArgs IReadOnlyList[Type]?,
        constantNarrowingArgumentCheck((int32, Type) -> bool)?,
        expanded bool,
        functionLiteralArgumentCheck((int32) -> bool)?,
        anonymousFunctionArgumentCheck((int32) -> bool)?,
        conversions []ImplicitConversionKind,
        symbolicSources IReadOnlyList[TypeSymbol]?,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        symbolicSpanArguments []?bool,
        blockStatementSlots []?bool,
        contextualCall CallExpressionSyntax?,
        boundArguments IReadOnlyList[BoundExpression]?,
        boundArgumentOffset int32,
        trailingParameterCountToIgnore((MethodBase) -> int32)?,
        out released []ImplicitConversionKind,
        out needsSpanMaterialization bool
    ) bool {
        released = conversions
        needsSpanMaterialization = false
        let openMethod = if explicitTypeArgs == nil && method is MethodInfo{IsGenericMethod: true} generic {
            GetOpenMethodDefinition(generic)
        } else {
            nil
        }
        let parameters = openMethod?.GetParameters()
        var paramsIndex int32? = nil
        for var i = 0; i < targets.Length; i++ {
            let target = PeelByRef(targets[i]) ?? targets[i]
            let kind = UnwrapDiagnosticConversion(conversions[i])
            let symbolicSource = if symbolicSources != nil && i < symbolicSources.Count {
                symbolicSources[i]
            } else if boundArguments != nil &&
                i >= boundArgumentOffset &&
                i - boundArgumentOffset < boundArguments.Count {
                boundArguments[i - boundArgumentOffset].Type
            } else {
                nil
            }
            if GetCallLambda(contextualCall, boundArguments, i - boundArgumentOffset) is {} lambda &&
                lambda.Parameters.Any(parameter -> parameter.Type == nil) &&
                !AcceptsReleasedLambdaShape(target, lambda.Parameters.Count) {
                return false
            }
            if kind == ImplicitConversionKind.ArrayToSpan ||
                kind == ImplicitConversionKind.UserDefinedImplicit &&
                sources[i]?.IsArray == true &&
                IsSpanTarget(target) {
                // #7099 preserves symbolic array element types. The released pass can
                // only use an actual CLR conversion, not one proved from an erased type.
                if sources[i] is not{} array ||
                    !array.IsArray ||
                    symbolicSource != nil &&
                    Conversion.NeedsSymbolicNominalProof(symbolicSource) {
                    return false
                }
                let conversion = ClassifyImplicit(target, array)
                if conversion == ImplicitConversionKind.None {
                    return false
                }
                if symbolicSource != nil && !ClrTypeUtilities.SafeIsValueType(array.GetElementType()) {
                    let slot = mapping?[i] ?? i
                    let symbolicTarget = symbolicParameterType?(method, slot, expanded) ??
                        ClrNullability.GetParameterTypeSymbol(method.GetParameters()[slot])
                    if !ConversionClassifier.HasUserDefinedOperatorForTypes(
                        symbolicSource,
                        symbolicTarget,
                        allowExplicit: false
                    ) {
                        needsSpanMaterialization = true
                    }
                }
                if object.ReferenceEquals(released, conversions) {
                    released = conversions.ToArray()
                }
                released[i] = conversion
            }
            // An erased reference upcast cannot settle a ranking that depends
            // on the nominal element type of a competing span.
            if kind == ImplicitConversionKind.Reference && symbolicSpanArguments?[i] == true {
                return false
            }
            let underlying = NullableLifting.GetValueTypeNullableUnderlyingClr(target) ?? target
            if sources[i] is {} delegateSource {
                let literal = functionLiteralArgumentCheck?(i) == true
                let anonymous = anonymousFunctionArgumentCheck?(i) == true
                var expandedElement = expanded
                if expanded &&
                    (literal || anonymous) &&
                    ClrTypeUtilities.IsDelegateType(target) &&
                    ClrTypeUtilities.IsDelegateType(delegateSource) {
                    paramsIndex ??= (parameters ?? method.GetParameters()).Length -
                    (trailingParameterCountToIgnore?(method) ?? 0) - 1
                    expandedElement = MapArgumentToParameter(mapping, i, paramsIndex ?? -1, true) == paramsIndex
                }
                if !HasReleasedDelegateReturnConversion(target, delegateSource, expandedElement, literal, anonymous) &&
                    (expandedElement || constantNarrowingArgumentCheck?(i, target) != true) {
                    return false
                }
                if blockStatementSlots?[i] == true &&
                    (
                        conversions[i] == ImplicitConversionKind.Reference ||
                            conversions[i] == ImplicitConversionKind.Boxing
                    ) &&
                    ClrLoadContext.TryGetDelegateSignature(target, out _, out var targetReturn) &&
                    ClrLoadContext.TryGetDelegateSignature(delegateSource, out _, out var sourceReturn) &&
                    targetReturn?.FullName != "System.Void" &&
                    !ClrTypeUtilities.AreSame(targetReturn, sourceReturn) {
                    if object.ReferenceEquals(released, conversions) {
                        released = conversions.ToArray()
                    }
                    released[i] = ImplicitConversionKind.DelegateReturnCovariance
                }
            }
            if underlying.IsEnum &&
                sources[i] is {} source &&
                !ClrTypeUtilities.SafeIsEnum(NullableLifting.GetValueTypeNullableUnderlyingClr(source) ?? source) &&
                constantNarrowingArgumentCheck?(i, target) == true {
                // #7034 added the implicit enum-zero conversion.
                return false
            }
            if openMethod != nil && parameters != nil && sources[i]?.IsArray == true && IsSpanTarget(target) {
                let slot = mapping?[i] ?? i
                if slot >= 0 && slot < parameters.Length {
                    let independentBounds = Dictionary[Type, Type]()
                    for var j = 0; j < targets.Length; j++ {
                        let otherSlot = mapping?[j] ?? j
                        if j != i &&
                            otherSlot >= 0 &&
                            otherSlot < parameters.Length &&
                            sources[j] is {} source &&
                            !IsResolutionSentinel(source) &&
                            !IsSpanTarget(targets[j]) &&
                            !UnifyForInference(parameters[otherSlot].ParameterType, source, independentBounds) {
                            return false
                        }
                    }
                    for typeParameter in openMethod.GetGenericArguments() {
                        if MentionsGenericParameter(parameters[slot].ParameterType, typeParameter) &&
                            !independentBounds.ContainsKey(typeParameter) {
                            return false
                        }
                    }
                }
            }
        }
        return true
    }

    // The released ranker prefers the void target to an adapted block result.
    // An exact result still wins, including the task overloads.
    private func GetReleasedBlockStatementSlots[T MethodBase](
        candidates List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ],
        sources IReadOnlyList[Type?],
        call CallExpressionSyntax?,
        arguments IReadOnlyList[BoundExpression]?,
        offset int32
    ) []?bool {
        var slots []?bool = nil
        for var i = 0; i < sources.Count; i++ {
            if GetCallLambda(call, arguments, i - offset) is LambdaExpressionSyntax{
                IsAsync: false,
                Body: BlockExpressionSyntax{Expression: {} tail}
            } &&
                AssignmentTargetSyntaxFacts.IsDiscardableBlockTail(tail) &&
                candidates.Any(candidate -> candidate.Conversions[i] == ImplicitConversionKind.LambdaToVoidDelegate) {
                slots ??= [sources.Count]bool
                slots[i] = true
            }
        }
        return slots
    }

    private func HasConstantDelegateReturn(conversions []ImplicitConversionKind, targets []Type) bool {
        for var i = 0; i < conversions.Length; i++ {
            if IsConstantDelegateReturn(conversions[i], targets[i]) {
                return true
            }
        }
        return false
    }

    private func IsConstantDelegateReturn(kind ImplicitConversionKind, target Type) bool ->
    kind == ImplicitConversionKind.ConstantNarrowing && ClrTypeUtilities.IsDelegateType(PeelByRef(target) ?? target)

    private func AcceptsReleasedLambdaShape(target Type, arity int32) bool {
        let target = if MemberLookup.TryGetExpressionTreeDelegateType(target, out var delegateType) {
            delegateType
        } else {
            target
        }
        return ClrLoadContext.TryGetDelegateSignature(target, out var parameters, out _) && parameters.Length == arity
    }

    internal func HasReleasedDelegateReturnConversion(
        target Type,
        source Type,
        expanded bool,
        literal bool,
        anonymous bool = false
    ) bool {
        if !ClrTypeUtilities.IsDelegateType(target) || !ClrTypeUtilities.IsDelegateType(source) {
            return true
        }
        let direct = ClassifyImplicit(target, source)
        if direct != ImplicitConversionKind.None &&
            (
                direct != ImplicitConversionKind.DelegateReturnNumericWidening ||
                    !ClrLoadContext.TryGetDelegateSignature(target, out _, out var result) ||
                    !NullableLifting.IsValueTypeNullableClr(result)
            ) {
            return true
        }
        // The released normal form can box an anonymous function's result,
        // but a lifted numeric delegate conversion was added later.
        let bodyConversion = literal ||
            anonymous &&
            direct == ImplicitConversionKind.None &&
            ClrLoadContext.TryGetDelegateSignature(target, out _, out var returnType) &&
            !ClrTypeUtilities.SafeIsValueType(returnType)
        return !expanded && bodyConversion && IsLambdaBodyConvertibleToDelegate(target, source, nil)
    }

    private func FinalizeMixedNilApplicability[T MethodBase](
        candidates List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ],
        argumentCount int32
    ) {
        if !candidates.Any(
            candidate -> candidate.Conversions.Contains(ImplicitConversionKind.MixedNilLambdaApplicability)
        ) {
            return
        }
        let treeSlots = [argumentCount]bool
        for candidate in candidates {
            if candidate.Conversions.Contains(ImplicitConversionKind.MixedNilLambdaApplicability) {
                continue
            }
            for var i = 0; i < candidate.ParamTypes.Length; i++ {
                treeSlots[i] |= MemberLookup.TryGetExpressionTreeDelegateType(candidate.ParamTypes[i], out _)
            }
        }
        for var c = candidates.Count - 1; c >= 0; c-- {
            let candidate = candidates[c]
            if !candidate.Conversions.Contains(ImplicitConversionKind.MixedNilLambdaApplicability) {
                continue
            }
            let conversions = candidate.Conversions.ToArray()
            var valid = true
            for var i = 0; i < conversions.Length; i++ {
                if conversions[i] != ImplicitConversionKind.MixedNilLambdaApplicability {
                    continue
                }
                if !treeSlots[i] {
                    valid = false
                    break
                }
                conversions[i] = ImplicitConversionKind.DelegateReturnCovariance
            }
            if valid {
                candidates[c] = (
                    candidate.Method,
                    conversions,
                    candidate.ParamTypes,
                    candidate.Mapping,
                    candidate.IsExpanded
                )
            } else {
                candidates.RemoveAt(c)
            }
        }
    }

    private func SelectApplicable[T MethodBase](
        applicable List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ],
        argTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        trailingParameterCountToIgnore((MethodBase) -> int32)?,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?,
        symbolicArgTypes IReadOnlyList[TypeSymbol]?,
        anonymousFunctionArgumentCheck((int32) -> bool)?,
        preferDerivedDeclaringType bool,
        requireUniqueApplicable bool,
        staticRecoveryContext bool,
        modernRanking bool,
        releasedContextualTie bool = false,
        releasedShapeProbe bool = false
    ) Result[T] {
        if HasCandidateWithoutDelegateRefKindMismatch(applicable) {
            let refKindMatched = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ](applicable.Count)
            for candidate in applicable {
                if !HasDelegateRefKindMismatch(candidate.Conversions) {
                    refKindMatched.Add(candidate)
                }
            }
            if refKindMatched.Count > 0 && refKindMatched.Count < applicable.Count {
                applicable.Clear()
                applicable.AddRange(refKindMatched)
            }
        }
        if HasCandidateWithoutUserDefinedConversionNullabilityMismatch(applicable) {
            let operatorMatched = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ](applicable.Count)
            for candidate in applicable {
                if !HasUserDefinedConversionNullabilityMismatch(candidate.Conversions) {
                    operatorMatched.Add(candidate)
                }
            }
            if operatorMatched.Count > 0 && operatorMatched.Count < applicable.Count {
                applicable.Clear()
                applicable.AddRange(operatorMatched)
            }
        }
        if HasCandidateWithoutContainerNullabilityMismatch(applicable) {
            let containerMatched = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ](applicable.Count)
            let hasValidNormalForm = applicable.Any(
                candidate -> !candidate.IsExpanded && !HasContainerNullabilityMismatch(candidate.Conversions)
            )
            for candidate in applicable {
                if !HasContainerNullabilityMismatch(candidate.Conversions) ||
                    (!candidate.IsExpanded && !hasValidNormalForm) {
                    containerMatched.Add(candidate)
                }
            }
            if containerMatched.Count > 0 && containerMatched.Count < applicable.Count {
                applicable.Clear()
                applicable.AddRange(containerMatched)
            }
        }
        if HasCandidateWithoutSymbolicConversionMismatch(applicable) {
            let matched = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ](applicable.Count)
            for candidate in applicable {
                if !HasSymbolicConversionMismatch(candidate.Conversions) {
                    matched.Add(candidate)
                }
            }
            if matched.Count > 0 && matched.Count < applicable.Count {
                applicable.Clear()
                applicable.AddRange(matched)
            }
        }
        // Keep the span candidates if all applicable forms need one. Liveness then reports the error.
        if applicable.Any(
            candidate -> candidate.Conversions.Contains(ImplicitConversionKind.ArrayToSpanBeforeSuspension)
        ) {
            if applicable.Any(
                candidate -> IsMaterializableSpanAlternative(
                    candidate.Method,
                    candidate.Conversions,
                    staticRecoveryContext
                )
            ) {
                applicable.RemoveAll(
                    candidate -> candidate.Conversions.Contains(ImplicitConversionKind.ArrayToSpanBeforeSuspension)
                )
            } else {
                for candidate in applicable {
                    for var i = 0; i < candidate.Conversions.Length; i++ {
                        if candidate.Conversions[i] == ImplicitConversionKind.ArrayToSpanBeforeSuspension {
                            candidate.Conversions[i] = ImplicitConversionKind.ArrayToSpan
                        }
                    }
                }
            }
        }
        // Collection Add hides applicable base methods before comparing conversions.
        let derived = if preferDerivedDeclaringType {
            FilterToMostDerivedDeclaringType(applicable, useBaseSlotOwners: true)
        } else {
            applicable
        }
        // An instance can hide a farther tier, but cannot win a static call.
        let pool = if staticRecoveryContext {
            derived.Where(candidate -> candidate.Method.IsStatic).ToList()
        } else {
            derived
        }
        if pool.Count == 0 {
            return Result[T].NoneApplicable()
        }
        if pool.Count == 1 {
            let only = pool[0]
            return Result[T].Single(only.Method, BuildMappingArray(only.Mapping, argumentNames), only.IsExpanded)
        }
        if requireUniqueApplicable {
            return Result[T].AmbiguousResult(pool.Select(candidate -> candidate.Method).ToImmutableArray())
        }
        return RankApplicable(
            pool,
            argTypes,
            argumentNames,
            trailingParameterCountToIgnore,
            symbolicParameterType,
            recoverSymbols,
            symbolicArgTypes,
            anonymousFunctionArgumentCheck,
            preferDerivedDeclaringType,
            modernRanking,
            releasedContextualTie,
            releasedShapeProbe
        )
    }

    private func HasSymbolicConversionMismatch(conversions []ImplicitConversionKind) bool {
        for conversion in conversions {
            if conversion == ImplicitConversionKind.SymbolicConversionMismatch {
                return true
            }
        }
        return false
    }

    private func HasCandidateWithoutSymbolicConversionMismatch[T MethodBase](
        candidates List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]
    ) bool {
        for candidate in candidates {
            if !HasSymbolicConversionMismatch(candidate.Conversions) {
                return true
            }
        }
        return false
    }

    private func HasDelegateRefKindMismatch(conversions []ImplicitConversionKind) bool {
        for conversion in conversions {
            if conversion == ImplicitConversionKind.DelegateRefKindMismatch {
                return true
            }
        }
        return false
    }

    private func HasCandidateWithoutDelegateRefKindMismatch[T MethodBase](
        candidates List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]
    ) bool {
        for candidate in candidates {
            if !HasDelegateRefKindMismatch(candidate.Conversions) {
                return true
            }
        }
        return false
    }

    private func IsEncodedContainerNullabilityMismatch(conversion ImplicitConversionKind) bool ->
    int32(conversion) > int32(ImplicitConversionKind.ContainerNullabilityConversionBase) &&
        int32(conversion) <= int32(ImplicitConversionKind.ContainerNullabilityConversionBase) +
        int32(ImplicitConversionKind.SymbolicConversionMismatch)

    private func IsContainerNullabilityMismatch(conversion ImplicitConversionKind) bool ->
    conversion == ImplicitConversionKind.ContainerNullabilityMismatch ||
        IsEncodedContainerNullabilityMismatch(conversion)

    // Preserve the original conversion (including symbolic/supplementary refinements)
    // while marking it as diagnostic-only for applicability filtering.
    private func MarkContainerNullabilityMismatch(conversion ImplicitConversionKind) ImplicitConversionKind ->
    cast[ImplicitConversionKind](int32(ImplicitConversionKind.ContainerNullabilityConversionBase) + int32(conversion))

    private func UnwrapDiagnosticConversion(conversion ImplicitConversionKind) ImplicitConversionKind {
        if IsEncodedContainerNullabilityMismatch(conversion) {
            return cast[ImplicitConversionKind](
                int32(conversion) - int32(ImplicitConversionKind.ContainerNullabilityConversionBase)
            )
        }
        return conversion
    }

    private func HasContainerNullabilityMismatch(conversions []ImplicitConversionKind) bool {
        for conversion in conversions {
            if IsContainerNullabilityMismatch(conversion) {
                return true
            }
        }
        return false
    }

    private func HasCandidateWithoutContainerNullabilityMismatch[T MethodBase](
        candidates List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]
    ) bool {
        for candidate in candidates {
            if !HasContainerNullabilityMismatch(candidate.Conversions) {
                return true
            }
        }
        return false
    }

    private func HasUserDefinedConversionNullabilityMismatch(conversions []ImplicitConversionKind) bool {
        for conversion in conversions {
            if conversion == ImplicitConversionKind.UserDefinedConversionNullabilityMismatch {
                return true
            }
        }
        return false
    }

    private func HasCandidateWithoutUserDefinedConversionNullabilityMismatch[T MethodBase](
        candidates List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]
    ) bool {
        for candidate in candidates {
            if !HasUserDefinedConversionNullabilityMismatch(candidate.Conversions) {
                return true
            }
        }
        return false
    }

    /// Issue #2347: returns `true` when [`argument`](paramref)
    /// is a method-group reference (either a same-compilation user-function
    /// group or an imported/CLR one) that has not yet been resolved to a single
    /// concrete method — i.e. its shape depends entirely on the eventual target
    /// delegate signature, which is not known until overload resolution (and any
    /// generic type-argument inference) has picked a candidate. Such an argument
    /// carries (cref:TypeSymbol.Error) as its natural type. Recognising
    /// this shape lets every CLR call-binding path (constructors, static/instance
    /// methods, extension methods, constrained interface/object-member calls)
    /// defer it the same way an untyped arrow lambda is deferred — contributing
    /// no CLR type to the argument-type vector fed to (cref:Resolve{T})
    /// (so generic inference and applicability fall back to the other
    /// arguments) — and then resolving it against the winning candidate's actual
    /// parameter type afterwards via `ConversionClassifier.BindConversion`.
    /// This is what makes a bare method group (e.g. `Char.IsAsciiHexDigit`)
    /// behave like the equivalent lambda when passed to an imported generic
    /// extension method (e.g. `Enumerable.All<TSource>`), instead of
    /// only working for same-compilation generic functions.
    /// @param argument The bound argument expression to inspect.
    /// @returns `true` when the argument is an unresolved method group.
    func IsUnresolvedMethodGroupArgument(argument BoundExpression) bool -> argument is BoundMethodGroupExpression &&
        argument.FunctionType == nil ||
        argument is BoundClrMethodGroupExpression &&
        argument.ResolvedMethod == nil

    /// Issue #3501 A5: whether [`argument`](paramref) is ANY method-group
    /// argument — resolved single-candidate groups included. Method groups
    /// contribute only output-type inference, so even a group with a natural
    /// function type must route through the method-group inference callback
    /// instead of hard-unifying its natural type against the delegate slots.
    /// @param argument The bound argument to inspect.
    /// @returns Whether the argument is a method group.
    func IsMethodGroupArgument(argument BoundExpression) bool -> argument is BoundMethodGroupExpression ||
        argument is BoundClrMethodGroupExpression

    /// Issue #506: returns `true` when [`parameter`](paramref)
    /// is the trailing `params T[]` parameter — i.e. carries the
    /// (cref:ParamArrayAttribute) marker and is a single-dimensional
    /// array. Detected via (cref:CustomAttributeData) so the check works
    /// even when the candidate is reflected through a MetadataLoadContext.
    /// @param parameter The parameter to inspect.
    /// @returns Whether the parameter is a `params` array.
    func IsParamsArrayParameter(parameter ParameterInfo?) bool {
        if parameter == nil {
            return false
        }
        let paramType Type? = parameter.ParameterType
        if paramType == nil {
            return false
        }
        var attrs IList[CustomAttributeData]?
        try {
            attrs = parameter.GetCustomAttributesData()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        if attrs == nil {
            return false
        }
        for var i = 0; i < attrs.Count; i++ {
            let name = attrs[i]?.AttributeType?.FullName
            if paramType.IsArray &&
                string.Equals(name, "System.ParamArrayAttribute", StringComparison.Ordinal) ||
                !paramType.IsArray &&
                string.Equals(
                    name,
                    "System.Runtime.CompilerServices.ParamCollectionAttribute",
                    StringComparison.Ordinal
                ) {
                return GetParamsElementClrType(paramType) != nil
            }
        }
        return false
    }

    internal func GetParamsElementClrType(type Type) Type? {
        if type.IsArray {
            return if type.GetArrayRank() == 1 { type.GetElementType() } else { nil }
        }
        if type.IsGenericType {
            if TryGetKnownParamsElementClrType(type, out var knownElement) {
                return knownElement
            }
        }
        if VariadicCarriers.HasCollectionBuilder(type) {
            return VariadicCarriers.GetIterationElementType(type)
        }
        // Issue #6625: any other collection type with a parameterless constructor
        // and an applicable `Add` is a C#13 params collection carrier too.
        if VariadicCarriers.TryGetAddCarrier(type, out var addElement) {
            return addElement
        }
        return nil
    }

    /// Issue #6625: the element type of a params collection the compiler knows by name.
    /// @param type The generic carrier type.
    /// @param element The element type, when the carrier is a known one.
    /// @returns `true` when [`type`](paramref) is a known params collection.
    internal func TryGetKnownParamsElementClrType(type Type, out element Type?) bool {
        element = nil
        if !type.IsGenericType {
            return false
        }
        let name = type.GetGenericTypeDefinition().FullName
        if name is "System.Span`1" or
            "System.ReadOnlySpan`1" or
            "System.Collections.Generic.IEnumerable`1" or
            "System.Collections.Generic.IReadOnlyCollection`1" or
            "System.Collections.Generic.IReadOnlyList`1" or
            "System.Collections.Generic.ICollection`1" or
            "System.Collections.Generic.IList`1" or
            "System.Collections.Generic.List`1" {
            element = type.GetGenericArguments()[0]
            return true
        }
        return false
    }

    /// Issue #506: returns the position of the trailing `params T[]`
    /// parameter on [`method`](paramref), or -1 when there is none.
    /// @param method The method to inspect.
    /// @returns The params parameter position, or -1.
    func GetParamsParameterIndex(method MethodBase?) int32 {
        if method == nil {
            return -1
        }
        var parameters []ParameterInfo
        try {
            parameters = method.GetParameters()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return -1
        }
        if parameters.Length == 0 {
            return -1
        }
        let lastIndex = parameters.Length - 1
        return if IsParamsArrayParameter(parameters[lastIndex]) { lastIndex } else { -1 }
    }

    /// Issue #320: determines whether a closed generic method's open definition
    /// returns exactly one of its own method type parameters (e.g.
    /// `T GetService<T>()`, `T GetRequiredService<T>()`,
    /// `T CreateInstance<T>()`). When it does, the caller can recover the
    /// real return type from the explicit type-argument symbol at the reported
    /// position, which is necessary when the method was closed with a placeholder
    /// CLR type because the type argument is a user-defined type with no
    /// reference-context CLR type.
    /// @param closed The closed generic method.
    /// @param position The method type-parameter position of the return type, when matched.
    /// @returns `true` when the return type is a bare method type parameter.
    func TryGetGenericMethodParameterReturnPosition(closed MethodInfo?, out position int32) bool {
        position = -1
        if closed == nil || !closed.IsGenericMethod {
            return false
        }
        let open_ = if closed.IsGenericMethodDefinition { closed } else { closed.GetGenericMethodDefinition() }
        let ret Type? = open_.ReturnType
        if ret != nil && ret.IsGenericParameter && ret.DeclaringMethod != nil {
            position = ret.GenericParameterPosition
            return true
        }
        return false
    }

    /// Issue #1599: determines whether the parameter at [`parameterIndex`](paramref)
    /// of a closed generic method's open definition is typed by exactly one of the
    /// method's own type parameters — including through a by-ref (`out`/`ref`)
    /// wrapper, e.g. the `out TEnum` parameter of
    /// `bool TryParse<TEnum>(string, out TEnum)`. When it does, the caller can
    /// recover the real parameter (pointee) type from the explicit type-argument symbol
    /// at the reported position, which is necessary when the method was closed over a
    /// value-type placeholder (or an (cref:object) erasure) because the type
    /// argument is a same-compilation user value type with no reference-context CLR type.
    /// This is the parameter analogue of
    /// (cref:TryGetGenericMethodParameterReturnPosition(MethodInfo, out int)) and
    /// is what lets an inline `out var` declaration recover the correct pointee type
    /// instead of leaking the placeholder.
    /// @param closed The closed generic method.
    /// @param parameterIndex The zero-based parameter position to inspect.
    /// @param position The method type-parameter position of the parameter, when matched.
    /// @returns `true` when the parameter (pointee) is a bare method type parameter.
    func TryGetGenericMethodParameterPosition(closed MethodInfo?, parameterIndex int32, out position int32) bool {
        position = -1
        if closed == nil || !closed.IsGenericMethod || parameterIndex < 0 {
            return false
        }
        let open_ = if closed.IsGenericMethodDefinition { closed } else { closed.GetGenericMethodDefinition() }
        let parameters = open_.GetParameters()
        if parameterIndex >= parameters.Length {
            return false
        }
        let paramType Type? = parameters[parameterIndex].ParameterType
        let pointee Type? = if paramType != nil && paramType.IsByRef { paramType.GetElementType() } else { paramType }
        if pointee != nil && pointee.IsGenericParameter && pointee.DeclaringMethod != nil {
            position = pointee.GenericParameterPosition
            return true
        }
        return false
    }

    /// Issue #2146: implements the C# §7.5.3.4 "better conversion target" rule
    /// for reference-type targets, mirroring (cref:CompareNumericTargets).
    /// Returns a negative value when [`t1`](paramref) is the better
    /// (more-derived) target, positive when [`t2`](paramref) is, and 0 when
    /// the two targets are unrelated (neither implicitly converts to the other),
    /// preserving genuine ambiguity. Convertibility is probed one-directionally
    /// via (cref:ClassifyImplicit) so user classes, interfaces, and
    /// imported/BCL reference types are handled uniformly.
    /// @param t1 The first candidate target type.
    /// @param t2 The second candidate target type.
    /// @returns -1, 0, or +1 per the description above.
    func CompareReferenceTargets(t1 Type?, t2 Type?) int32 {
        let t1 = PeelByRef(t1)
        let t2 = PeelByRef(t2)
        if t1 == nil || t2 == nil || ClrTypeUtilities.AreSame(t1, t2) {
            return 0
        }
        // T1 is a better target than T2 when an implicit conversion T1->T2
        // exists (T1 is more derived) and none exists T2->T1.
        let t1ToT2 = (
            ClassifyImplicit(t2, t1) is not ImplicitConversionKind.None and not ImplicitConversionKind.Identity
        )
        let t2ToT1 = (
            ClassifyImplicit(t1, t2) is not ImplicitConversionKind.None and not ImplicitConversionKind.Identity
        )
        if t1ToT2 && !t2ToT1 {
            return -1
        }
        if t2ToT1 && !t1ToT2 {
            return 1
        }
        return 0
    }

    /// Compares numeric targets before conversion mechanism costs.
    /// @param paramA The first applicable target.
    /// @param paramB The second applicable target.
    /// @param source The numeric source type.
    /// @returns A negative value prefers the first target; zero leaves other ranking rules unchanged.
    func CompareNumericConversionTargets(paramA Type?, paramB Type?, source Type?) int32 {
        if !NumericWideningLattice.IsNumericPrimitive(source?.FullName) {
            return 0
        }
        let targetA = if paramA is {IsByRef: true} byRefA { byRefA.GetElementType() } else { paramA }
        let targetB = if paramB is {IsByRef: true} byRefB { byRefB.GetElementType() } else { paramB }
        // Preserve actual identity conversions, not matches against a nullable target's underlying type.
        if ClrTypeUtilities.AreSame(targetA, source) || ClrTypeUtilities.AreSame(targetB, source) {
            return 0
        }
        if NumericWideningLattice.IsNumericPrimitive(targetA?.FullName) &&
            NumericWideningLattice.IsNumericPrimitive(targetB?.FullName) {
            return CompareNumericTargets(targetA, targetB, source)
        }
        let underlyingA = NullableLifting.GetValueTypeNullableUnderlyingClr(targetA)
        let underlyingB = NullableLifting.GetValueTypeNullableUnderlyingClr(targetB)
        let numericA = NumericWideningLattice.IsNumericPrimitive(underlyingA?.FullName)
        let numericB = NumericWideningLattice.IsNumericPrimitive(underlyingB?.FullName)
        if numericA && numericB {
            return CompareNumericTargets(underlyingA, underlyingB, source)
        }
        // A nullable value boxes as its underlying value or null, including conversions to implemented interfaces.
        if numericA && targetB?.IsValueType == false {
            return CompareReferenceTargets(underlyingA, targetB)
        }
        if numericB && targetA?.IsValueType == false {
            return CompareReferenceTargets(targetA, underlyingB)
        }
        return 0
    }

    /// Issue #6705: C#'s better conversion from expression for a function argument against two delegate or
    /// `Expression<D>` targets; see `CallBindingHandleQueries.CompareFunctionArgumentTargets`.
    /// @returns `null` when the rule does not apply; otherwise the ranking, where zero is a tie.
    private func CompareFunctionArgumentTargets(
        source Type?,
        sourceIsAnonymousFunction bool,
        symbolicSource TypeSymbol?,
        paramA Type,
        paramB Type
    ) int32? {
        if !sourceIsAnonymousFunction {
            return nil
        }
        // A metadata-context lambda's natural delegate can have an unreadable `Invoke`, so read the bound
        // function shape first, as applicability does.
        var sourceFn FunctionTypeSymbol? = nil
        if (
            symbolicSource == nil || !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(symbolicSource, out sourceFn)
        ) &&
            (source == nil || !MemberLookup.TryGetDelegateFunctionType(source, out sourceFn)) {
            return nil
        }
        if !MemberLookup.TryGetLambdaTargetFunctionType(paramA, out var fnA) ||
            !MemberLookup.TryGetLambdaTargetFunctionType(paramB, out var fnB) {
            return nil
        }
        return CallBindingHandleQueries.CompareFunctionArgumentShapes(sourceFn, sourceIsAnonymousFunction, fnA, fnB)
    }

    /// Compares two candidate conversion targets for the same source type per
    /// C# §7.5.3.4 "Better conversion target". Returns a negative value when
    /// [`t1`](paramref) is the better target, a positive value when
    /// [`t2`](paramref) is better, or zero when neither dominates.
    /// @param t1 The first candidate target type.
    /// @param t2 The second candidate target type.
    /// @param source The source argument type.
    /// @returns -1, 0, or +1 per the description above.
    func CompareNumericTargets(t1 Type?, t2 Type?, source Type?) int32 {
        let t1 = PeelByRef(t1)
        let t2 = PeelByRef(t2)
        if t1 == nil || t2 == nil || source == nil {
            return 0
        }
        if ClrTypeUtilities.AreSame(t1, t2) {
            return 0
        }
        // Identity always wins over widening — caller handles that via the
        // conversion-kind comparison; here we only break ties between two
        // widenings, so identity to either target is not in scope.
        let t1ToT2 = ClassifyImplicit(t2, t1) != ImplicitConversionKind.None
        let t2ToT1 = ClassifyImplicit(t1, t2) != ImplicitConversionKind.None
        // T1 is a better target than T2 if an implicit conversion T1→T2 exists
        // and none exists T2→T1 (T1 is the "smaller"/closer numeric type).
        if t1ToT2 && !t2ToT1 {
            return -1
        }
        if t2ToT1 && !t1ToT2 {
            return 1
        }
        // Signed integral T1 beats unsigned integral T2 (and vice versa) per
        // the signed-vs-unsigned subclause when neither dominates by the
        // conversion-direction rule above (e.g. int vs. uint).
        if t1.FullName is {} t1Name && t2.FullName is {} t2Name {
            if SignedBeatsUnsigned.TryGetValue(t1Name, out var t1Beats) && t1Beats.Contains(t2Name) {
                return -1
            }
            if SignedBeatsUnsigned.TryGetValue(t2Name, out var t2Beats) && t2Beats.Contains(t1Name) {
                return 1
            }
        }
        return 0
    }

    /// Formats a CLR method/constructor signature into a short human-readable
    /// form suitable for a diagnostic: `Name[T1, T2](P1, P2, …)`. Used by
    /// the ambiguous-overload diagnostic (issue #505) to list the competing
    /// candidates so the caller can choose how to disambiguate (typically by
    /// supplying an explicit type-argument list).
    /// @param method The CLR method or constructor.
    /// @returns The formatted signature.
    func FormatMethodSignature(method MethodBase?) string {
        if method == nil {
            return "<null>"
        }
        let sb = StringBuilder()
        sb.Append(method.Name)
        if method is MethodInfo mi && mi.IsGenericMethod {
            sb.Append('[')
            let typeArgs = mi.GetGenericArguments()
            for var i = 0; i < typeArgs.Length; i++ {
                if i > 0 {
                    sb.Append(", ")
                }
                sb.Append(FormatTypeName(typeArgs[i]))
            }
            sb.Append(']')
        }
        sb.Append('(')
        let parameters = method.GetParameters()
        for var i = 0; i < parameters.Length; i++ {
            if i > 0 {
                sb.Append(", ")
            }
            sb.Append(FormatTypeName(parameters[i].ParameterType))
        }
        sb.Append(')')
        return sb.ToString()
    }

    /// Attempts to infer the type arguments of an open generic method
    /// definition from the supplied argument types. Implements a deliberately
    /// scoped subset of C# §7.5.2 "Type inference": only the input-type
    /// inference phase against argument CLR types, plus exact unification on
    /// recursive generic / array shapes. Deferred lambdas are not considered;
    /// a deferred method group can contribute output inference through
    /// [`methodGroupInference`](paramref) after its delegate input types
    /// are inferred from the other arguments. Returns `true` with
    /// [`typeArgs`](paramref) populated when every method type parameter
    /// receives a single consistent bound; `false` otherwise.
    /// @param openMethod An open generic method definition (i.e.
    /// (cref:MethodBase.IsGenericMethodDefinition) is `true`).
    /// @param argTypes CLR types of the supplied arguments.
    /// @param typeArgs On success, the inferred type arguments in declaration order.
    /// @param methodGroupInference Optional deferred method-group signature resolver.
    /// @param trailingParameterCountToIgnore Trailing ABI-only parameters excluded from inference.
    /// @returns Whether inference succeeded.
    func TryInferTypeArguments(
        openMethod MethodInfo?,
        argTypes IReadOnlyList[Type?],
        @NotNullWhen(true) out typeArgs []?Type,
        methodGroupInference((int32, IReadOnlyList[Type]) -> (Parameters[]Type, Return Type)?)? = nil,
        trailingParameterCountToIgnore int32 = 0
    ) bool {
        typeArgs = nil
        if openMethod == nil || !openMethod.IsGenericMethodDefinition {
            return false
        }
        var parameters = openMethod.GetParameters()
        if trailingParameterCountToIgnore > 0 {
            parameters = parameters[.. ^trailingParameterCountToIgnore]
        }
        // Issue #327/#321: allow the call to omit trailing optional parameters.
        // We infer type arguments from the supplied positional arguments only;
        // any omitted optional parameter must therefore not introduce a method
        // type parameter that is otherwise un-inferable (the loop below still
        // requires every type parameter to receive a bound).
        if parameters.Length < argTypes.Count {
            return false
        }
        for var i = argTypes.Count; i < parameters.Length; i++ {
            if !IsOptionalParameter(parameters[i]) {
                return false
            }
        }
        let typeParams = openMethod.GetGenericArguments()
        let bounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
        let collectedBounds = ClrInferenceBounds()
        for var i = 0; i < argTypes.Count; i++ {
            let arg Type? = argTypes[i]
            if arg == nil {
                continue
            }
            // Unify the parameter against the argument; soft-fail (skip this
            // arg) when shapes don't line up, hard-fail only on a true
            // bound-conflict for a method type parameter.
            if !UnifyForInference(
                parameters[i].ParameterType,
                arg,
                bounds,
                ClrInferenceBoundKind.Lower,
                collectedBounds
            ) {
                return false
            }
        }
        if methodGroupInference != nil {
            for var i = 0; i < argTypes.Count; i++ {
                if argTypes[i] == nil {
                    if !TryInferSingleCandidateMethodGroupArgument(
                        parameters[i].ParameterType,
                        i,
                        bounds,
                        collectedBounds,
                        methodGroupInference
                    ) {
                        TryInferMethodGroupArgument(
                            parameters[i].ParameterType,
                            i,
                            bounds,
                            collectedBounds,
                            methodGroupInference
                        )
                    }
                }
            }
        }
        let result = [typeParams.Length]Type
        for var i = 0; i < typeParams.Length; i++ {
            if !bounds.TryGetValue(typeParams[i], out var bound) {
                return false
            }
            result[i] = bound
        }
        typeArgs = result
        return true
    }

    internal func GetEffectiveExtensionReceiverClrType(receiver TypeSymbol, references ReferenceResolver? = nil) Type? {
        if CallBindingHandleQueries.TryGetUnwrappedReflectionType(receiver, references, out var clrType) {
            return clrType
        }
        if TypeSymbol.ContainsTypeParameter(receiver) || TypeSymbol.ContainsSameCompilationUserType(receiver) {
            return nil
        }
        return if MemberLookup.TryProjectErasedClrType(receiver, references, out var projected) {
            projected
        } else {
            default(Type?)
        }
    }

    /// Tests only an extension receiver, without binding its arguments.
    /// Shares final resolution's inference, constraints and CLR conversions;
    /// unknown symbolic receivers or argument-dependent bounds stay possible.
    internal func MayAcceptExtensionReceiver(
        method MethodInfo,
        receiver TypeSymbol,
        argumentCount int32?,
        argumentNames IReadOnlyList[string?]?
    ) bool {
        let receiverClr = GetEffectiveExtensionReceiverClrType(receiver)
        if receiverClr == nil ||
            receiverClr.ContainsGenericParameters ||
            TypeSymbol.ContainsSameCompilationUserType(receiver) {
            return true
        }
        return MayAcceptExtensionReceiverForClrType(method, receiver, receiverClr, argumentCount, argumentNames)
    }

    private func MayAcceptExtensionReceiverForClrType(
        method MethodInfo,
        receiver TypeSymbol,
        receiverClr Type,
        argumentCount int32?,
        argumentNames IReadOnlyList[string?]?
    ) bool {
        let parameters = method.GetParameters()
        if parameters.Length == 0 {
            return false
        }
        let receiverRefKind = RefCapabilities.GetParameterRefKind(parameters[0])
        let requiresIdentity = receiverRefKind is RefKind.Ref or RefKind.Out
        var parameterType = parameters[0].ParameterType
        if parameterType.IsByRef {
            parameterType = parameterType.GetElementType() ?? parameterType
        }
        if !parameterType.ContainsGenericParameters {
            if requiresIdentity {
                return ClrTypeUtilities.AreSame(parameterType, receiverClr)
            }
            if !parameters[0].ParameterType.IsByRef &&
                IsSpanTarget(parameterType) &&
                Conversion.OneDimensionalArrayElement(receiver) != nil {
                return VariadicCarriers.GetImplicitArraySpanOperand(
                    receiver,
                    ClrNullability.GetParameterTypeSymbol(parameters[0])
                ) != nil
            }
            return ClassifyImplicit(parameterType, receiverClr) != ImplicitConversionKind.None ||
                Conversion
                    .ClassifyNonStructural(receiver, ClrNullability.GetParameterTypeSymbol(parameters[0]))
                    .IsImplicit
        }
        let bounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
        var receiverMatches bool
        if requiresIdentity {
            let exact = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
            receiverMatches = InferExactExtensionReceiverTypeArguments(parameterType, receiverClr, exact)
            for entry in exact {
                bounds[entry.Key] = entry.Value
            }
        } else {
            receiverMatches = UnifyForInference(parameterType, receiverClr, bounds)
        }
        if !receiverMatches {
            return false
        }
        if !AllExtensionTypeParametersMayBeInferred(
            method,
            parameterType,
            bounds.Keys,
            argumentCount,
            argumentNames,
            out var argumentDependent
        ) {
            return false
        }
        if requiresIdentity {
            let independent = method
                .GetGenericArguments()
                .Where(
                    (parameter Type) -> argumentDependent.Contains(parameter) &&
                        !MentionsGenericParameter(parameterType, parameter)
                )
                .ToHashSet(GenericParameterIdentityComparer.Instance)
            return ExtensionReceiverBoundsMayApply(method, receiver, parameterType, bounds, independent)
        }
        if !parameters[0].ParameterType.IsByRef &&
            IsSpanTarget(parameterType) &&
            Conversion.OneDimensionalArrayElement(receiver) != nil {
            return ExtensionReceiverBoundsMayApply(method, receiver, parameterType, bounds, argumentDependent)
        }
        let operators = List[MethodInfo]()
        ClrOperatorResolution.CollectOperators(receiverClr, "op_Implicit", operators)
        ClrOperatorResolution.CollectOperators(
            NullableLifting.GetValueTypeNullableUnderlyingClr(parameterType) ?? parameterType,
            "op_Implicit",
            operators
        )
        if !OpenExtensionReceiverStandardShapeMayApply(receiverClr, parameterType) &&
            !ImplicitOperatorShapeMayApplyForExtensionReceiver(receiver, receiverClr, parameterType, operators) {
            return false
        }
        for conversion in operators {
            let conversionParameters = conversion.GetParameters()
            let convertedBounds = Dictionary[Type, Type](bounds, GenericParameterIdentityComparer.Instance)
            if conversionParameters.Length == 1 &&
                UnifyForInference(conversionParameters[0].ParameterType, receiverClr, convertedBounds) &&
                IndependentExtensionReceiverOutputMayApply(
                    method,
                    receiver,
                    convertedBounds,
                    argumentDependent,
                    conversionParameters[0].ParameterType
                ) {
                return true
            }
        }
        if OpenExtensionReceiverStandardShapeMayApply(receiverClr, parameterType) {
            for carrier in GetReceiverInferenceCarriers(receiverClr) {
                if ExtensionReceiverCarrierMayApply(
                    method,
                    receiver,
                    parameterType,
                    carrier,
                    bounds,
                    argumentDependent
                ) {
                    return true
                }
            }
        }
        for conversion in operators {
            let conversionParameters = conversion.GetParameters()
            let convertedBounds = Dictionary[Type, Type](bounds, GenericParameterIdentityComparer.Instance)
            if conversionParameters.Length != 1 ||
                !UnifyForInference(conversionParameters[0].ParameterType, receiverClr, convertedBounds) {
                continue
            }
            if ExtensionReceiverBoundsMayApply(
                method,
                receiver,
                parameterType,
                convertedBounds,
                argumentDependent,
                receiverTerms: List[(Type, Type)](){(receiverClr, conversionParameters[0].ParameterType)}
            ) {
                return true
            }
            for carrier in GetReceiverInferenceCarriers(conversion.ReturnType) {
                if ExtensionReceiverCarrierMayApply(
                    method,
                    receiver,
                    parameterType,
                    carrier,
                    convertedBounds,
                    argumentDependent,
                    conversionInputType: conversionParameters[0].ParameterType
                ) {
                    return true
                }
            }
        }
        return false
    }

    private func ImplicitOperatorShapeMayApplyForExtensionReceiver(
        receiver TypeSymbol,
        receiverClr Type,
        parameterType Type,
        operators List[MethodInfo]
    ) bool -> operators
        .Any(
            (conversion MethodInfo) -> {
                let inputs = conversion.GetParameters()
                return inputs.Length == 1 &&
                    (
                        if inputs[0].ParameterType.ContainsGenericParameters {
                            OpenExtensionReceiverStandardShapeMayApply(receiverClr, inputs[0].ParameterType)
                        } else {
                            IsInferenceBoundPromotion(inputs[0].ParameterType, receiverClr) ||
                                Conversion
                                    .ClassifyNonStructural(receiver, ClrNullability.GetParameterTypeSymbol(inputs[0]))
                                    .IsImplicit
                        }
                    ) &&
                    OpenExtensionReceiverStandardShapeMayApply(conversion.ReturnType, parameterType)
            }
        )

    internal func CanAcceptExtensionReceiverForTypeArgumentDiagnostic(
        method MethodInfo,
        receiver TypeSymbol,
        explicitTypeArgs []?Type,
        hasDirectInstanceCandidates bool
    ) bool {
        let parameters = method.GetParameters()
        if parameters.Length == 0 {
            return false
        }
        let receiverRefKind = RefCapabilities.GetParameterRefKind(parameters[0])
        let requiresIdentity = receiverRefKind is RefKind.Ref or RefKind.Out
        var parameterType = parameters[0].ParameterType
        if parameterType.IsByRef {
            parameterType = parameterType.GetElementType() ?? parameterType
        }
        let candidateClrTypes = CollectExtensionReceiverCandidateClrTypes(receiver)
        if candidateClrTypes.Count == 0 {
            return false
        }
        let acceptsClosedParameter = func(closedParam ParameterInfo, closedParamType Type, receiverClr Type) bool {
            if requiresIdentity {
                return ClrTypeUtilities.AreSame(closedParamType, receiverClr)
            }
            return ClassifyImplicit(closedParamType, receiverClr) != ImplicitConversionKind.None ||
                Conversion
                    .ClassifyNonStructural(receiver, ClrNullability.GetParameterTypeSymbol(closedParam))
                    .IsImplicit
        }
        for receiverClr in candidateClrTypes {
            if !parameterType.ContainsGenericParameters {
                if acceptsClosedParameter(parameters[0], parameterType, receiverClr) {
                    return true
                }
                continue
            }
            if explicitTypeArgs != nil &&
                method.IsGenericMethodDefinition &&
                method.GetGenericArguments().Length == explicitTypeArgs.Length {
                var closed MethodInfo
                try {
                    closed = method.MakeGenericMethod(explicitTypeArgs)
                } catch (ex Exception) when ex is ArgumentException ||
                    ex is InvalidOperationException ||
                    IsMetadataLoadFailure(ex) {
                    continue
                }
                let closedParam = closed.GetParameters()[0]
                var closedParamType = closedParam.ParameterType
                if closedParamType.IsByRef {
                    closedParamType = closedParamType.GetElementType() ?? closedParamType
                }
                if acceptsClosedParameter(closedParam, closedParamType, receiverClr) {
                    return true
                }
                continue
            }
            if requiresIdentity {
                let exact = Dictionary[Type, Type]()
                if InferExactExtensionReceiverTypeArguments(parameterType, receiverClr, exact) {
                    return true
                }
                continue
            }
            if OpenExtensionReceiverStandardShapeMayApply(receiverClr, parameterType) {
                return true
            }
            if !hasDirectInstanceCandidates {
                let operators = List[MethodInfo]()
                ClrOperatorResolution.CollectOperators(receiverClr, "op_Implicit", operators)
                ClrOperatorResolution.CollectOperators(
                    NullableLifting.GetValueTypeNullableUnderlyingClr(parameterType) ?? parameterType,
                    "op_Implicit",
                    operators
                )
                if ImplicitOperatorShapeMayApplyForExtensionReceiver(receiver, receiverClr, parameterType, operators) {
                    return true
                }
            }
        }
        return false
    }

    private func CollectExtensionReceiverCandidateClrTypes(receiver TypeSymbol) List[Type] {
        let candidates = List[Type]()
        let AddCandidate = func(clr Type?) {
            if clr != nil && !clr.ContainsGenericParameters && !candidates.Contains(clr) {
                candidates.Add(clr)
            }
        }
        let CollectFromUserInterface = func(userInterface InterfaceSymbol?) {
            if userInterface == nil {
                return
            }
            for candidate in userInterface.SelfAndAllBaseInterfaces() {
                for importedBase in candidate.BaseClrInterfaces {
                    AddCandidate(MemberLookupHandleQueries.GetReflectionTypeOrNull(importedBase))
                }
            }
        }
        let CollectFromStruct = func(aggregate StructSymbol) {
            for current in aggregate.GetHierarchy() {
                for implemented in current.ImplementedClrInterfaces {
                    AddCandidate(MemberLookupHandleQueries.GetReflectionTypeOrNull(implemented))
                }
                for iface in current.Interfaces {
                    CollectFromUserInterface(iface)
                }
            }
            if MemberLookup.TryProjectErasedClrType(aggregate, out var erasedAggregate) {
                AddCandidate(erasedAggregate)
            } else {
                AddCandidate(typeof(object))
            }
        }
        let baseReceiver = PlatformTypeSymbol.StripTopLevel(receiver)
        if baseReceiver is StructSymbol aggregate {
            CollectFromStruct(aggregate)
        } else if baseReceiver is InterfaceSymbol userInterface {
            CollectFromUserInterface(userInterface)
            AddCandidate(typeof(object))
        } else if baseReceiver is TypeParameterSymbol tp {
            AddCandidate(MemberLookupHandleQueries.GetReflectionTypeOrNull(tp.ClrInterfaceConstraint))
            CollectFromUserInterface(tp.InterfaceConstraint)
            if tp.ClassConstraint is StructSymbol classStruct {
                CollectFromStruct(classStruct)
            } else if MemberLookupHandleQueries.TryGetReflectionType(
                tp.ClassConstraint,
                references: nil,
                out var classClr
            ) {
                AddCandidate(classClr)
            } else if tp.HasValueTypeConstraint {
                AddCandidate(typeof(ValueType))
            } else {
                AddCandidate(typeof(object))
            }
        } else if baseReceiver is EnumSymbol {
            AddCandidate(typeof(Enum))
            AddCandidate(typeof(int32))
        } else if baseReceiver is DelegateTypeSymbol {
            AddCandidate(typeof(MulticastDelegate))
        } else {
            AddCandidate(GetEffectiveExtensionReceiverClrType(receiver))
            if candidates.Count == 0 && MemberLookup.TryProjectErasedClrType(baseReceiver, out var erased) {
                AddCandidate(erased)
            }
        }
        return candidates
    }

    internal func AllExtensionTypeParametersMayBeInferred(
        method MethodInfo,
        parameterType Type,
        inferredFromReceiver ICollection[Type],
        argumentCount int32?,
        argumentNames IReadOnlyList[string?]?,
        out argumentDependent HashSet[Type]
    ) bool {
        let parameters = method.GetParameters()
        let typeParameters = method.GetGenericArguments()
        var remainingParameters = parameters.Skip(1).Take(argumentCount ?? int32.MaxValue).ToArray()
        if argumentNames != nil {
            if !TryBuildNamedArgumentReordering(method, argumentNames.Count, argumentNames, out var mapping) &&
                !TryBuildNamedArgumentReordering(
                    method,
                    argumentNames.Count,
                    argumentNames,
                    isExpanded: true,
                    out mapping
                ) {
                remainingParameters = Array.Empty[ParameterInfo]()
            } else if mapping != nil {
                remainingParameters = mapping.Skip(1).Select((index int32) -> parameters[index]).ToArray()
            }
        }
        let dependent = typeParameters
            .Where(
                (typeParameter Type) -> (
                    argumentCount == nil && !MentionsGenericParameter(parameterType, typeParameter)
                ) ||
                    remainingParameters.Any(
                        (parameter ParameterInfo) -> MentionsGenericParameter(parameter.ParameterType, typeParameter)
                    )
            )
            .ToHashSet(GenericParameterIdentityComparer.Instance)
        argumentDependent = dependent
        return !typeParameters.Any(
            (typeParameter Type) -> !inferredFromReceiver.Contains(
                typeParameter,
                GenericParameterIdentityComparer.Instance
            ) &&
                !dependent.Contains(typeParameter)
        )
    }

    private func OpenExtensionReceiverStandardShapeMayApply(
        source Type,
        target Type,
        tupleElementConversions bool = true
    ) bool {
        if source.IsGenericParameter || target.IsGenericParameter {
            return true
        }
        let underlying = NullableLifting.GetValueTypeNullableUnderlyingClr(target)
        if underlying != nil {
            return OpenExtensionReceiverStandardShapeMayApply(
                NullableLifting.GetValueTypeNullableUnderlyingClr(source) ?? source,
                underlying,
                tupleElementConversions
            )
        }
        if target.IsArray {
            let sourceElement = source.GetElementType()
            let targetElement = target.GetElementType()
            if !source.IsArray ||
                source.GetArrayRank() != target.GetArrayRank() ||
                source.IsSZArray != target.IsSZArray ||
                sourceElement == nil ||
                targetElement == nil {
                return false
            }
            if tupleElementConversions || sourceElement.IsValueType || targetElement.IsValueType {
                let exact = Dictionary[Type, Type]()
                return if sourceElement.ContainsGenericParameters && !targetElement.ContainsGenericParameters {
                    InferExactExtensionReceiverTypeArguments(sourceElement, targetElement, exact)
                } else {
                    InferExactExtensionReceiverTypeArguments(targetElement, sourceElement, exact)
                }
            }
            return OpenExtensionReceiverStandardShapeMayApply(
                sourceElement,
                targetElement,
                tupleElementConversions: false
            )
        }
        if !target.IsGenericType {
            let kind = ClassifyImplicit(target, source)
            return kind is not(
                ImplicitConversionKind.None or
                    ImplicitConversionKind.UserDefinedImplicit or
                    ImplicitConversionKind.DelegateRefKindMismatch
            )
        }
        let definition = target.GetGenericTypeDefinition()
        let matched = FindClosedGeneric(source, definition)
        if matched == nil {
            for alternative in GetExtensionReceiverGenericShapes(source, definition) {
                if OpenExtensionReceiverStandardShapeMayApply(alternative, target, tupleElementConversions) {
                    return true
                }
            }
            return IsStructurallyInferrableDelegate(target, source) ||
                TryGetChannelViewElement(definition, source, out _)
        }
        let sources = matched.GetGenericArguments()
        let targets = target.GetGenericArguments()
        if sources.Length != targets.Length {
            return false
        }
        let slots = definition.GetGenericArguments()
        let tupleElements = tupleElementConversions &&
            definition.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true
        let exact = Dictionary[Type, Type]()
        for var i = 0; i < sources.Length; i++ {
            let variance = if tupleElements {
                GenericParameterAttributes.Covariant
            } else if sources[i].IsValueType || targets[i].IsValueType {
                GenericParameterAttributes.None
            } else {
                slots[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            }
            let compatible = switch variance {
                case GenericParameterAttributes.Covariant: OpenExtensionReceiverStandardShapeMayApply(
                    sources[i],
                    targets[i],
                    tupleElementConversions: tupleElements
                )
                case GenericParameterAttributes.Contravariant: OpenExtensionReceiverStandardShapeMayApply(
                    targets[i],
                    sources[i],
                    tupleElementConversions: false
                )
                default: if sources[i].ContainsGenericParameters && !targets[i].ContainsGenericParameters {
                    InferExactExtensionReceiverTypeArguments(sources[i], targets[i], exact)
                } else {
                    InferExactExtensionReceiverTypeArguments(targets[i], sources[i], exact)
                }
            }
            if !compatible {
                return tupleElementConversions && IsStructurallyInferrableDelegate(target, source)
            }
        }
        return true
    }

    private func GetExtensionReceiverGenericShapes(source Type, definition Type) List[Type] {
        let shapes = List[Type]()
        for carrier in GetReceiverInferenceCarriers(source) {
            if carrier.IsGenericType &&
                ClrTypeUtilities.AreSame(carrier.GetGenericTypeDefinition(), definition) &&
                !shapes.Any((shape Type) -> ClrTypeUtilities.AreSame(shape, carrier)) {
                shapes.Add(carrier)
            }
        }
        return shapes
    }

    private func IndependentExtensionReceiverOutputMayApply(
        method MethodInfo,
        receiver TypeSymbol,
        bounds IReadOnlyDictionary[Type, Type],
        argumentDependent HashSet[Type],
        conversionInputType Type? = nil
    ) bool {
        let receiverClr = GetEffectiveExtensionReceiverClrType(receiver)
        if receiverClr == nil {
            return true
        }
        let parameters = method.GetGenericArguments()
        var contextObject = parameters[0]
        while contextObject.BaseType is {} baseType {
            contextObject = baseType
        }
        let arguments = parameters
            .Select(
                (parameter Type) -> if bounds.TryGetValue(parameter, out var bound) &&
                    !bound.ContainsGenericParameters {
                    ClrTypeUtilities.RemapHostCoreTypeToContext(bound, contextObject) ?? bound
                } else {
                    parameter
                }
            )
            .ToArray()
        let freeBounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
        for var i = 0; i < parameters.Length; i++ {
            if arguments[i].ContainsGenericParameters {
                freeBounds[parameters[i]] = parameters[i]
            }
        }
        var partiallyClosedMethod MethodInfo
        try {
            partiallyClosedMethod = method.MakeGenericMethod(arguments)
        } catch (ex ArgumentException) {
            return false
        }
        let receiverType = partiallyClosedMethod.GetParameters()[0].ParameterType
        let underlyingReceiver = NullableLifting.GetValueTypeNullableUnderlyingClr(receiverType)
        let operators = List[MethodInfo]()
        ClrOperatorResolution.CollectOperators(underlyingReceiver ?? receiverType, "op_Implicit", operators)
        for conversion in operators {
            let inputs = conversion.GetParameters()
            if inputs.Length == 1 &&
                (conversion.ReturnType == receiverType || conversion.ReturnType == underlyingReceiver) &&
                (
                    if inputs[0].ParameterType.ContainsGenericParameters {
                        OpenExtensionReceiverStandardShapeMayApply(receiverClr, inputs[0].ParameterType)
                    } else {
                        IsInferenceBoundPromotion(inputs[0].ParameterType, receiverClr) ||
                            Conversion
                                .ClassifyNonStructural(receiver, ClrNullability.GetParameterTypeSymbol(inputs[0]))
                                .IsImplicit
                    }
                ) {
                if ArgumentDependentBoundsMaySatisfyConstraints(
                    parameters,
                    arguments,
                    List[(Type, Type, bool)](){(receiverClr, conversionInputType ?? inputs[0].ParameterType, true)},
                    argumentDependent,
                    freeBounds
                ) {
                    return true
                }
            }
        }
        return false
    }

    private func ExtensionReceiverCarrierMayApply(
        method MethodInfo,
        receiver TypeSymbol,
        parameterType Type,
        carrier Type,
        bounds Dictionary[Type, Type],
        argumentDependent HashSet[Type],
        conversionInputType Type? = nil
    ) bool {
        if !OpenExtensionReceiverStandardShapeMayApply(carrier, parameterType) {
            return false
        }
        if parameterType.IsGenericType {
            let shapes = GetExtensionReceiverGenericShapes(carrier, parameterType.GetGenericTypeDefinition())
            if shapes.Count > 1 {
                return shapes.Any(
                    (shape Type) -> ExtensionReceiverCarrierMayApply(
                        method,
                        receiver,
                        parameterType,
                        shape,
                        bounds,
                        argumentDependent,
                        conversionInputType
                    )
                )
            }
        }
        let candidateBounds = Dictionary[Type, Type](bounds, GenericParameterIdentityComparer.Instance)
        let receiverTerms = List[(Type, Type)](){(carrier, parameterType)}
        if conversionInputType != nil && GetEffectiveExtensionReceiverClrType(receiver) is {} source {
            receiverTerms.Add((source, conversionInputType))
        }
        if UnifyForInference(parameterType, carrier, candidateBounds) {
            let freeBounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
            if conversionInputType != nil {
                for entry in candidateBounds {
                    if entry.Value.IsGenericParameter &&
                        argumentDependent.Contains(entry.Key) &&
                        !MentionsGenericParameter(conversionInputType, entry.Value) {
                        freeBounds[entry.Key] = entry.Value
                    }
                }
            }
            if ExtensionReceiverBoundsMayApply(
                method,
                receiver,
                parameterType,
                candidateBounds,
                argumentDependent,
                freeBounds,
                receiverTerms
            ) {
                return true
            }
        }
        let underlying = NullableLifting.GetValueTypeNullableUnderlyingClr(parameterType)
        if underlying == nil {
            return false
        }
        let wrappedBounds = Dictionary[Type, Type](bounds, GenericParameterIdentityComparer.Instance)
        return UnifyForInference(underlying, carrier, wrappedBounds) &&
            ExtensionReceiverBoundsMayApply(
                method,
                receiver,
                parameterType,
                wrappedBounds,
                argumentDependent,
                receiverTerms: receiverTerms
            )
    }

    /// Validate receiver witnesses against closed signatures. Upper bounds
    /// retain compatible but unenumerable subtypes for later argument inference.
    private func ExtensionReceiverBoundsMayApply(
        method MethodInfo,
        receiver TypeSymbol,
        parameterType Type,
        bounds Dictionary[Type, Type],
        argumentDependent HashSet[Type],
        freeBounds IReadOnlyDictionary[Type, Type]? = nil,
        receiverTerms IReadOnlyList[(Type, Type)]? = nil
    ) bool {
        let receiverClr = GetEffectiveExtensionReceiverClrType(receiver)
        if receiverClr == nil {
            return true
        }
        let receiverBounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
        if !UnifyForInference(parameterType, receiverClr, receiverBounds) ||
            receiverBounds.Any(
                (entry KeyValuePair[Type, Type]) -> !argumentDependent.Contains(entry.Key) &&
                    (
                        !bounds.TryGetValue(entry.Key, out var argument) ||
                            !ClrTypeUtilities.AreSame(entry.Value, argument)
                    )
            ) {
            return false
        }
        let typeParameters = method.GetGenericArguments()
        var hasOpenReceiverBound = false
        for parameter in typeParameters {
            if !MentionsGenericParameter(parameterType, parameter) {
                continue
            }
            if bounds.TryGetValue(parameter, out var bound) && !bound.ContainsGenericParameters {
                continue
            }
            if !argumentDependent.Contains(parameter) {
                return false
            }
            hasOpenReceiverBound = true
        }
        if hasOpenReceiverBound &&
            IndependentExtensionReceiverOutputMayApply(method, receiver, bounds, argumentDependent) {
            return true
        }
        // Close metadata signatures with primitives from their own load context.
        var contextObject = typeParameters[0]
        while contextObject.BaseType is {} baseType {
            contextObject = baseType
        }
        let contextBounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
        for entry in bounds {
            contextBounds[entry.Key] = ClrTypeUtilities.RemapHostCoreTypeToContext(entry.Value, contextObject) ??
                entry.Value
        }
        let typeArguments = typeParameters
            .Select(
                (parameter Type) -> if contextBounds.TryGetValue(parameter, out var argument) {
                    argument
                } else {
                    parameter
                }
            )
            .ToArray()
        if !ClosedExtensionReceiverConversionMayApply(method, receiver, typeArguments) {
            return false
        }
        let constraintsSatisfied = SatisfiesDeclaredConstraints(
            typeParameters,
            typeArguments,
            default,
            out _,
            out _,
            deferAnnotatedNullabilityChecks: true
        )
        if typeArguments.Any((argument Type) -> argument.ContainsGenericParameters) || !constraintsSatisfied {
            return ArgumentDependentBoundsMaySatisfyConstraints(
                typeParameters,
                typeArguments,
                (receiverTerms ?? List[(Type, Type)](){(receiverClr, parameterType)})
                    .Select((term(Type, Type)) -> (term.Item1, term.Item2, true))
                    .ToList(),
                argumentDependent,
                freeBounds
            )
        }
        return true
    }

    private func ArgumentDependentBoundsMaySatisfyConstraints(
        parameters []Type,
        arguments []Type,
        receiverTerms IReadOnlyList[(Type, Type, bool)],
        argumentDependent HashSet[Type],
        freeBounds IReadOnlyDictionary[Type, Type]?,
        pinnedParameters HashSet[int32]? = nil,
        constraintAlternatives IReadOnlyDictionary[(Type, Type), Type]? = nil,
        validateAlternatives bool = true,
        refinements Dictionary[HashSet[(int32, Type, Type, Type, bool)], bool]? = nil,
        discoveredDomains Dictionary[(Type, Type), List[Type]]? = nil
    ) bool {
        let refinements = refinements ??
            Dictionary[HashSet[(int32, Type, Type, Type, bool)], bool](
                HashSet[(int32, Type, Type, Type, bool)].CreateSetComparer()
            )
        let arguments = NormalizeExtensionReceiverArguments(parameters, arguments)
        var possibleArguments = cast[[]Type](arguments.Clone())
        for var index = 0; index < parameters.Length; index++ {
            let parameter = parameters[index]
            if !arguments[index].ContainsGenericParameters &&
                pinnedParameters?.Contains(index) != true &&
                argumentDependent.Contains(parameter) &&
                (
                    freeBounds?.ContainsKey(parameter) == true ||
                        receiverTerms.Any(
                            (term(Type, Type, bool)) ->
                            MentionsGenericParameter(term.Item1, parameter) ||
                                MentionsGenericParameter(term.Item2, parameter)
                        )
                ) {
                possibleArguments[index] = parameter
            }
        }
        possibleArguments = NormalizeExtensionReceiverArguments(parameters, possibleArguments)
        for var i = 0; i < parameters.Length; i++ {
            let attributes = ExtensionReceiverParameterAttributes(parameters, possibleArguments, i)
            if (attributes & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
                (attributes & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
                return false
            }
        }
        let choices = if constraintAlternatives != nil {
            Dictionary[(Type, Type), Type](constraintAlternatives)
        } else {
            Dictionary[(Type, Type), Type]()
        }
        let receiverTerms = ExpandExtensionReceiverConstraintTerms(
            parameters,
            possibleArguments,
            receiverTerms,
            choices
        )
        let refine = CreateExtensionReceiverRefinementQuery(
            parameters,
            possibleArguments,
            receiverTerms,
            choices,
            refinements
        )
        let domains = Dictionary[(Type, Type), List[Type]]()
        let constraintTerms = List[(Type, Type, bool)](receiverTerms)
        for var i = 0; i < parameters.Length; i++ {
            if possibleArguments[i].ContainsGenericParameters {
                continue
            }
            for rawConstraint in parameters[i].GetGenericParameterConstraints() {
                let constraint = SubstituteExtensionReceiverTerm(rawConstraint, parameters, possibleArguments)
                constraintTerms.Add((possibleArguments[i], constraint, false))
            }
        }
        let strictTerms = HashSet[(Type, Type)](
            constraintTerms
                .Where((term(Type, Type, bool)) -> !term.Item3)
                .Select(
                    (term(Type, Type, bool)) -> (
                        SubstituteExtensionReceiverTerm(term.Item1, parameters, possibleArguments),
                        SubstituteExtensionReceiverTerm(term.Item2, parameters, possibleArguments)
                    )
                )
        )
        for term in constraintTerms {
            let source = SubstituteExtensionReceiverTerm(term.Item1, parameters, possibleArguments)
            let constraint = SubstituteExtensionReceiverTerm(term.Item2, parameters, possibleArguments)
            let key = (source, constraint)
            let numericDomain = !strictTerms.Contains(key) &&
                constraint.IsGenericParameter &&
                parameters.Contains(constraint) &&
                source.IsValueType &&
                NumericWideningLattice.WideningTargets(source.FullName).Any()
            if source.ContainsGenericParameters ||
                !constraint.ContainsGenericParameters ||
                (!constraint.IsGenericType && !numericDomain) ||
                choices.ContainsKey(key) {
                continue
            }
            let candidates = if numericDomain {
                GetReceiverInferenceCarriers(source)
                    .Where(
                        (candidate Type) -> candidate.IsValueType ||
                            (
                                ExtensionReceiverParameterAttributes(
                                    parameters,
                                    possibleArguments,
                                    Array.IndexOf(parameters, constraint)
                                ) &
                                GenericParameterAttributes.NotNullableValueTypeConstraint
                            ) == 0
                    )
                    .ToList()
            } else {
                GetExtensionReceiverGenericShapes(source, constraint.GetGenericTypeDefinition())
            }
            let matches = candidates
                .Where(
                    (candidate Type) -> OpenExtensionReceiverStandardShapeMayApply(
                        candidate,
                        constraint,
                        tupleElementConversions: false
                    )
                )
                .ToList()
            if matches.Count == 0 {
                if !OpenExtensionReceiverStandardShapeMayApply(
                    source,
                    constraint,
                    tupleElementConversions: term.Item3
                ) {
                    return false
                }
                continue
            }
            if matches.Count == 1 {
                choices[key] = matches[0]
                continue
            }
            domains[key] = matches
            if discoveredDomains != nil {
                discoveredDomains[key] = matches
            }
        }
        if !ExtensionReceiverBoundDomainsMayApply(parameters, possibleArguments, choices, receiverTerms, refinements) {
            return false
        }
        if validateAlternatives {
            let discovered = Dictionary[(Type, Type), List[Type]]()
            let validate = func(selected IReadOnlyDictionary[(Type, Type), Type]) bool {
                discovered.Clear()
                return ArgumentDependentBoundsMaySatisfyConstraints(
                    parameters,
                    possibleArguments,
                    receiverTerms,
                    argumentDependent,
                    freeBounds,
                    pinnedParameters,
                    selected,
                    validateAlternatives: false,
                    refinements: refinements,
                    discoveredDomains: discovered
                )
            }
            if !ExtensionReceiverConstraintDomainsMayApply(
                parameters,
                possibleArguments,
                domains,
                choices,
                validate,
                discovered
            ) {
                return false
            }
        }
        for var index = 0; index < parameters.Length; index++ {
            if !ExtensionReceiverParameterIsOpen(parameters, possibleArguments, index) {
                continue
            }
            let parameter = parameters[index]
            let lowerBounds = List[Type]()
            let upperBounds = List[Type]()
            let referenceUpperBounds = List[Type]()
            CollectFixedExtensionReceiverConstraintBounds(
                parameters,
                possibleArguments,
                index,
                lowerBounds,
                upperBounds,
                choices,
                referenceUpperBounds
            )
            CollectExtensionReceiverTermBounds(
                parameters,
                possibleArguments,
                index,
                receiverTerms,
                lowerBounds,
                upperBounds,
                choices,
                referenceUpperBounds
            )
            let exactBounds = upperBounds
                .Where((bound Type) -> !bound.ContainsGenericParameters && !InferenceBoundMayRefine(bound))
                .ToList()
            let requiresValue = (
                ExtensionReceiverParameterAttributes(parameters, possibleArguments, index) &
                GenericParameterAttributes.NotNullableValueTypeConstraint
            ) != 0
            let openClassBounds = List[Type]()
            let pendingConstraints = Queue[Type](
                parameter
                    .GetGenericParameterConstraints()
                    .Concat(upperBounds.Where((bound Type) -> bound.IsGenericParameter))
            )
            let visitedConstraints = HashSet[Type]()
            while pendingConstraints.Count > 0 {
                let rawConstraint = pendingConstraints.Dequeue()
                if !visitedConstraints.Add(rawConstraint) {
                    continue
                }
                if rawConstraint.IsGenericParameter {
                    for inherited in rawConstraint.GetGenericParameterConstraints() {
                        pendingConstraints.Enqueue(inherited)
                    }
                    EnqueueExtensionReceiverUpperBounds(
                        rawConstraint,
                        parameters,
                        possibleArguments,
                        choices,
                        receiverTerms,
                        pendingConstraints
                    )
                }
                let constraint = SubstituteExtensionReceiverTerm(rawConstraint, parameters, possibleArguments)
                if constraint.IsInterface {
                    upperBounds.Add(constraint)
                    continue
                }
                if constraint.ContainsGenericParameters {
                    if !constraint.IsGenericParameter {
                        openClassBounds.Add(constraint)
                    }
                    continue
                }
                if !InferenceBoundMayRefine(constraint) {
                    exactBounds.Add(constraint)
                } else if requiresValue &&
                    constraint.FullName != "System.Object" &&
                    constraint.FullName != "System.ValueType" &&
                    constraint.FullName != "System.Enum" {
                    return false
                } else {
                    upperBounds.Add(constraint)
                }
            }
            let inferred = Dictionary[Type, Type]()
            for upper in upperBounds {
                if lowerBounds.Any((lower Type) -> ClrTypeUtilities.AreSame(lower, upper)) {
                    exactBounds.Add(upper)
                }
            }
            for constraint in openClassBounds {
                for upper in upperBounds.Concat(exactBounds) {
                    if !upper.IsInterface && !InferCompatibleExtensionReceiverClassBounds(upper, constraint, inferred) {
                        return false
                    }
                }
            }
            for var i = 0; i < parameters.Length; i++ {
                if !ExtensionReceiverParameterIsOpen(parameters, possibleArguments, i) ||
                    !inferred.TryGetValue(parameters[i], out var candidate) ||
                    candidate.ContainsGenericParameters {
                    continue
                }
                let candidateArguments = cast[[]Type](possibleArguments.Clone())
                candidateArguments[i] = candidate
                let pinned = if pinnedParameters != nil { HashSet[int32](pinnedParameters) } else { HashSet[int32]() }
                pinned.Add(i)
                return ArgumentDependentBoundsMaySatisfyConstraints(
                    parameters,
                    candidateArguments,
                    receiverTerms,
                    argumentDependent,
                    freeBounds,
                    pinned,
                    choices,
                    validateAlternatives,
                    refinements,
                    discoveredDomains
                )
            }
            if exactBounds.Count > 0 {
                let candidateArguments = cast[[]Type](possibleArguments.Clone())
                candidateArguments[index] = exactBounds[0]
                if !ExtensionReceiverBoundDomainsMayApply(
                    parameters,
                    candidateArguments,
                    choices,
                    receiverTerms,
                    refinements
                ) {
                    return false
                }
                let pinned = if pinnedParameters != nil { HashSet[int32](pinnedParameters) } else { HashSet[int32]() }
                pinned.Add(index)
                return ArgumentDependentBoundsMaySatisfyConstraints(
                    parameters,
                    candidateArguments,
                    receiverTerms,
                    argumentDependent,
                    freeBounds,
                    pinned,
                    choices,
                    validateAlternatives,
                    refinements,
                    discoveredDomains
                )
            }
            if requiresValue && referenceUpperBounds.Count > 0 {
                return false
            }
            for upper in upperBounds {
                if !requiresValue &&
                    !InferenceBoundMayHaveCompatibleSubtype(
                        upper,
                        parameter,
                        parameters,
                        possibleArguments,
                        refinements,
                        refine
                    ) {
                    return false
                }
            }
            if !InferenceUpperBoundsMayRefineTogether(parameter, upperBounds, refinements, refine) {
                return false
            }
        }
        return SatisfiesDeclaredConstraints(
            parameters,
            NormalizeExtensionReceiverArguments(parameters, possibleArguments),
            default,
            out _,
            out _,
            deferAnnotatedNullabilityChecks: true
        )
    }

    private func ExtensionReceiverConstraintRoot(parents []int32, index int32) int32 {
        var root = index
        while parents[root] != root {
            root = parents[root]
        }
        return root
    }

    private func ExtensionReceiverConstraintParameterParents(parameters []Type, arguments []Type) []int32 {
        let parametersParents = Enumerable.Range(0, parameters.Length).ToArray()
        for var i = 0; i < parameters.Length; i++ {
            if arguments[i].ContainsGenericParameters {
                for var j = 0; j < parameters.Length; j++ {
                    if MentionsGenericParameter(arguments[i], parameters[j]) {
                        parametersParents[ExtensionReceiverConstraintRoot(parametersParents, i)] =
                        ExtensionReceiverConstraintRoot(parametersParents, j)
                    }
                }
            }
        }
        for var i = 0; i < parameters.Length; i++ {
            if !arguments[i].ContainsGenericParameters {
                continue
            }
            for constraint in parameters[i].GetGenericParameterConstraints() {
                for var j = 0; j < parameters.Length; j++ {
                    if arguments[j].ContainsGenericParameters && MentionsGenericParameter(constraint, parameters[j]) {
                        parametersParents[ExtensionReceiverConstraintRoot(parametersParents, i)] =
                        ExtensionReceiverConstraintRoot(parametersParents, j)
                    }
                }
            }
        }
        return parametersParents
    }

    private func ExtensionReceiverConstraintDomainsMayApply(
        parameters []Type,
        arguments []Type,
        domains IReadOnlyDictionary[(Type, Type), List[Type]],
        choices IReadOnlyDictionary[(Type, Type), Type],
        validate Func[IReadOnlyDictionary[(Type, Type), Type], bool],
        discovered IReadOnlyDictionary[(Type, Type), List[Type]]
    ) bool {
        if domains.Count == 0 {
            return true
        }
        let parametersParents = ExtensionReceiverConstraintParameterParents(parameters, arguments)
        let keys = domains.Keys.ToList()
        let roots = List[HashSet[int32]]()
        for key in keys {
            let mentions = HashSet[int32]()
            for var i = 0; i < parameters.Length; i++ {
                if arguments[i].ContainsGenericParameters && MentionsGenericParameter(key.Item2, parameters[i]) {
                    mentions.Add(ExtensionReceiverConstraintRoot(parametersParents, i))
                }
            }
            roots.Add(mentions)
        }
        let parents = Enumerable.Range(0, keys.Count).ToArray()
        for var i = 0; i < keys.Count; i++ {
            for var j = 0; j < i; j++ {
                if roots[i].Overlaps(roots[j]) {
                    parents[ExtensionReceiverConstraintRoot(parents, i)] = ExtensionReceiverConstraintRoot(parents, j)
                }
            }
        }
        let components = Dictionary[int32, List[(Type, Type)]]()
        for var i = 0; i < keys.Count; i++ {
            let root = ExtensionReceiverConstraintRoot(parents, i)
            if !components.TryGetValue(root, out var component) {
                component = List[(Type, Type)]()
                components[root] = component
            }
            component.Add(keys[i])
        }
        for component in components.Values {
            if !ExtensionReceiverConstraintComponentMayApply(
                component,
                domains,
                choices,
                validate,
                discovered,
                HashSet[string](StringComparer.Ordinal)
            ) {
                return false
            }
        }
        return true
    }

    private func ExtensionReceiverConstraintComponentMayApply(
        component IReadOnlyList[(Type, Type)],
        domains IReadOnlyDictionary[(Type, Type), List[Type]],
        selected IReadOnlyDictionary[(Type, Type), Type],
        validate Func[IReadOnlyDictionary[(Type, Type), Type], bool],
        discovered IReadOnlyDictionary[(Type, Type), List[Type]],
        failed HashSet[string]
    ) bool {
        let state = string.Join(
            ",",
            component.Select(
                (key(Type, Type)) ->
                if selected.TryGetValue(key, out var choice) {
                    domains[key].FindIndex((candidate Type) -> ClrTypeUtilities.AreSame(choice, candidate))
                } else {
                    -1
                }
            )
        )
        if failed.Contains(state) {
            return false
        }
        if !validate(selected) {
            failed.Add(state)
            return false
        }
        let choices = Dictionary[(Type, Type), Type](selected)
        let remaining = Dictionary[(Type, Type), List[Type]]()
        for key in component {
            remaining[key] = domains[key].ToList()
        }
        var changed = true
        while changed {
            changed = false
            for key in component {
                if choices.ContainsKey(key) {
                    continue
                }
                let alternatives = remaining[key]
                for var i = alternatives.Count - 1; i >= 0; i-- {
                    let candidate = Dictionary[(Type, Type), Type](choices)
                    candidate[key] = alternatives[i]
                    if !validate(candidate) {
                        alternatives.RemoveAt(i)
                    }
                }
                if alternatives.Count == 0 {
                    failed.Add(state)
                    return false
                }
                if alternatives.Count == 1 {
                    choices[key] = alternatives[0]
                    changed = true
                }
            }
        }
        var branch = component[0]
        var smallest = int32.MaxValue
        for key in component {
            if !choices.ContainsKey(key) && remaining[key].Count < smallest {
                branch = key
                smallest = remaining[key].Count
            }
        }
        if smallest == int32.MaxValue {
            if !validate(choices) {
                return false
            }
            let extended = component.ToList()
            let expandedDomains = Dictionary[(Type, Type), List[Type]](domains)
            for domain in discovered {
                if !expandedDomains.ContainsKey(domain.Key) && !choices.ContainsKey(domain.Key) {
                    extended.Add(domain.Key)
                    expandedDomains[domain.Key] = domain.Value
                }
            }
            return extended.Count == component.Count ||
                ExtensionReceiverConstraintComponentMayApply(
                    extended,
                    expandedDomains,
                    choices,
                    validate,
                    discovered,
                    failed
                )
        }
        for alternative in remaining[branch] {
            let candidate = Dictionary[(Type, Type), Type](choices)
            candidate[branch] = alternative
            if ExtensionReceiverConstraintComponentMayApply(
                component,
                domains,
                candidate,
                validate,
                discovered,
                failed
            ) {
                return true
            }
        }
        failed.Add(state)
        return false
    }

    private func InferCompatibleExtensionReceiverClassBounds(
        upper Type,
        constraint Type,
        inferred Dictionary[Type, Type]
    ) bool {
        if upper.IsGenericParameter || constraint.IsGenericParameter {
            return true
        }
        if upper.IsArray || constraint.IsArray {
            // Array constructions are validated jointly by the variance solver.
            if upper.IsArray && constraint.IsArray {
                return upper.IsSZArray == constraint.IsSZArray && upper.GetArrayRank() == constraint.GetArrayRank()
            }
            let other = if upper.IsArray { constraint } else { upper }
            return other.FullName is "System.Object" or "System.Array"
        }
        let Definition = func(type Type) Type {
            return if type.IsGenericType { type.GetGenericTypeDefinition() } else { type }
        }
        let Match = func(type Type, definition Type) Type? {
            for var current Type? = type; current != nil; current = ClrTypeUtilities.SafeGetBaseType(current) {
                if ClrTypeUtilities.AreSame(Definition(current), definition) {
                    return current
                }
            }
            return nil
        }
        var pattern Type? = constraint
        var actual = Match(upper, Definition(constraint))
        if actual == nil {
            pattern = Match(constraint, Definition(upper))
            actual = upper
        }
        return pattern != nil && InferExactExtensionReceiverTypeArguments(pattern, actual, inferred)
    }

    private func InferExactExtensionReceiverTypeArguments(
        pattern Type,
        actual Type,
        inferred Dictionary[Type, Type]
    ) bool {
        if pattern == actual {
            return true
        }
        if pattern.IsGenericParameter {
            if inferred.TryGetValue(pattern, out var existing) {
                return existing == actual ||
                    !existing.ContainsGenericParameters &&
                    !actual.ContainsGenericParameters &&
                    ClrTypeUtilities.AreSame(existing, actual)
            }
            inferred[pattern] = actual
            return true
        }
        if pattern.HasElementType || actual.HasElementType {
            if pattern.IsArray != actual.IsArray ||
                pattern.IsByRef != actual.IsByRef ||
                pattern.IsPointer != actual.IsPointer ||
                (
                    pattern.IsArray &&
                        (pattern.GetArrayRank() != actual.GetArrayRank() || pattern.IsSZArray != actual.IsSZArray)
                ) {
                return false
            }
            let patternElement = pattern.GetElementType()
            let actualElement = actual.GetElementType()
            return patternElement != nil &&
                actualElement != nil &&
                InferExactExtensionReceiverTypeArguments(patternElement, actualElement, inferred)
        }
        if !pattern.IsGenericType || !actual.IsGenericType {
            return ClrTypeUtilities.AreSame(pattern, actual)
        }
        if !ClrTypeUtilities.AreSame(pattern.GetGenericTypeDefinition(), actual.GetGenericTypeDefinition()) {
            return false
        }
        let patterns = pattern.GetGenericArguments()
        let arguments = actual.GetGenericArguments()
        for var i = 0; i < patterns.Length; i++ {
            if !InferExactExtensionReceiverTypeArguments(patterns[i], arguments[i], inferred) {
                return false
            }
        }
        return true
    }

    private func InferenceBoundMayRefine(type Type) bool {
        if type.IsValueType {
            return false
        }
        if type.IsArray {
            return type.GetElementType() is {} element && InferenceBoundMayRefine(element)
        }
        if !type.IsSealed {
            return true
        }
        if !type.IsGenericType || !ClrTypeUtilities.IsDelegateType(type) {
            return false
        }
        let arguments = type.GetGenericArguments()
        let slots = type.GetGenericTypeDefinition().GetGenericArguments()
        for var i = 0; i < arguments.Length; i++ {
            if arguments[i].IsValueType {
                continue
            }
            let variance = slots[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            if (variance == GenericParameterAttributes.Covariant && InferenceBoundMayRefine(arguments[i])) ||
                (variance == GenericParameterAttributes.Contravariant && arguments[i].FullName != "System.Object") {
                return true
            }
        }
        return false
    }

    private func InferenceRefinementShape(type Type) Type? {
        if !type.IsArray {
            return if type.IsGenericType { type.GetGenericTypeDefinition() } else { type }
        }
        let contextObject = ResolveObjectInSameContext(type) ?? typeof(object)
        let enumerable = contextObject.Assembly.GetType("System.Collections.Generic.IEnumerable`1")
        if enumerable == nil {
            return nil
        }
        // Reuse a same-context metadata slot for the array element equation.
        let element = enumerable.GetGenericArguments()[0]
        return if type.IsSZArray { element.MakeArrayType() } else { element.MakeArrayType(type.GetArrayRank()) }
    }

    private func CreateExtensionReceiverRefinementQuery(
        parameters []Type,
        arguments []Type,
        receiverTerms IReadOnlyList[(Type, Type, bool)],
        choices IReadOnlyDictionary[(Type, Type), Type],
        refinements Dictionary[HashSet[(int32, Type, Type, Type, bool)], bool]
    ) Func[Type, []Type, IReadOnlyList[(Type, Type, bool)], bool] {
        return func(owner Type, prototypeSlots []Type, terms IReadOnlyList[(Type, Type, bool)]) bool {
            let parents = ExtensionReceiverConstraintParameterParents(parameters, arguments)
            for term in receiverTerms {
                ConnectExtensionReceiverTermParameters(
                    SubstituteExtensionReceiverTerm(term.Item1, parameters, arguments),
                    SubstituteExtensionReceiverTerm(term.Item2, parameters, arguments),
                    parameters,
                    parents
                )
            }
            let roots = Enumerable
                .Range(0, parameters.Length)
                .Where(
                    (i int32) -> parameters[i] == owner ||
                        terms.Any((term(Type, Type, bool)) -> MentionsGenericParameter(term.Item2, parameters[i]))
                )
                .Select((i int32) -> ExtensionReceiverConstraintRoot(parents, i))
                .ToHashSet()
            let component = Enumerable
                .Range(0, parameters.Length)
                .Where((i int32) -> roots.Contains(ExtensionReceiverConstraintRoot(parents, i)))
                .ToArray()
            let attributes = ExtensionReceiverParameterAttributes(
                parameters,
                arguments,
                Array.IndexOf(parameters, owner)
            )
            if (attributes & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 ||
                (
                    (attributes & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
                        terms[0].Item1.GetConstructor(Type.EmptyTypes) == nil
                ) {
                return false
            }
            if choices.Values.All((selected Type) -> !selected.ContainsGenericParameters) &&
                terms.All((term(Type, Type, bool)) -> !term.Item2.ContainsGenericParameters) &&
                component.All(
                    (i int32) -> parameters[i] == arguments[i] &&
                        parameters[i]
                            .GetGenericParameterConstraints()
                            .All(
                                (constraint Type) -> !constraint.ContainsGenericParameters ||
                                    constraint.IsGenericParameter
                            )
                ) {
                let key = HashSet[(int32, Type, Type, Type, bool)](
                    terms.Select((term(Type, Type, bool)) -> (0, term.Item1, term.Item2, term.Item2, term.Item3))
                )
                if refinements.TryGetValue(key, out var cached) {
                    return cached
                }
                refinements[key] = true
                let possible = ArgumentDependentBoundsMaySatisfyConstraints(
                    prototypeSlots,
                    prototypeSlots,
                    terms,
                    HashSet[Type](GenericParameterIdentityComparer.Instance),
                    nil,
                    refinements: refinements
                )
                refinements[key] = possible
                return possible
            }
            var slots = prototypeSlots
            if component.Any((i int32) -> slots.Any((slot Type) -> MentionsGenericParameter(slot, parameters[i]))) {
                slots = prototypeSlots.ToArray()
                let contextObject = ResolveObjectInSameContext(prototypeSlots[0]) ?? typeof(object)
                let available = contextObject
                    .Assembly
                    .GetTypes()
                    .Where((type Type) -> type.IsGenericTypeDefinition)
                    .OrderBy((type Type) -> type.FullName ?? type.Name, StringComparer.Ordinal)
                    .SelectMany((type Type) -> type.GetGenericArguments())
                    .Distinct()
                    .ToArray()
                for var i = 0; i < slots.Length; i++ {
                    if !component.Any((index int32) -> MentionsGenericParameter(prototypeSlots[i], parameters[index])) {
                        continue
                    }
                    let slotAttributes = prototypeSlots[i].GenericParameterAttributes &
                    ~GenericParameterAttributes.VarianceMask
                    let replacement = available.FirstOrDefault(
                        (candidate Type) ->
                        (candidate.GenericParameterAttributes & ~GenericParameterAttributes.VarianceMask) ==
                        slotAttributes &&
                            candidate
                                .GetGenericParameterConstraints()
                                .All(
                                    (constraint Type) ->
                                    (slotAttributes & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 &&
                                        constraint.FullName == "System.ValueType"
                                ) &&
                            !parameters.Any((existing Type) -> MentionsGenericParameter(existing, candidate)) &&
                            !slots.Any((existing Type) -> MentionsGenericParameter(existing, candidate)) &&
                            !arguments.Any((argument Type) -> MentionsGenericParameter(argument, candidate)) &&
                            !receiverTerms.Any(
                                (term(Type, Type, bool)) ->
                                MentionsGenericParameter(term.Item1, candidate) ||
                                    MentionsGenericParameter(term.Item2, candidate)
                            ) &&
                            !terms.Any((term(Type, Type, bool)) -> MentionsGenericParameter(term.Item2, candidate))
                    )
                    if replacement == nil {
                        return true
                    }
                    // Alpha-rename only the new scope, never enclosing target variables.
                    slots[i] = replacement
                }
            }
            let projectedParameters = component.Select((i int32) -> parameters[i]).Concat(slots).ToArray()
            let projectedArguments = component.Select((i int32) -> arguments[i]).Concat(slots).ToArray()
            let projectedTerms = terms
                .Select(
                    (term(Type, Type, bool)) -> (
                        SubstituteExtensionReceiverTerm(term.Item1, prototypeSlots, slots),
                        term.Item2,
                        term.Item3
                    )
                )
                .ToList()
            for var i = 0; i < slots.Length; i++ {
                if slots[i] != prototypeSlots[i] {
                    for constraint in prototypeSlots[i].GetGenericParameterConstraints() {
                        projectedTerms.Add(
                            (slots[i], SubstituteExtensionReceiverTerm(constraint, prototypeSlots, slots), false)
                        )
                    }
                }
            }
            if component.Length > 0 {
                projectedTerms.AddRange(
                    receiverTerms.Select(
                        (term(Type, Type, bool)) -> (
                            SubstituteExtensionReceiverTerm(term.Item1, parameters, arguments),
                            SubstituteExtensionReceiverTerm(term.Item2, parameters, arguments),
                            term.Item3
                        )
                    )
                )
                for parameter in parameters {
                    for constraint in parameter.GetGenericParameterConstraints() {
                        let source = SubstituteExtensionReceiverTerm(parameter, parameters, arguments)
                        let target = SubstituteExtensionReceiverTerm(constraint, parameters, arguments)
                        if component.Any(
                            (i int32) -> MentionsGenericParameter(source, parameters[i]) ||
                                MentionsGenericParameter(target, parameters[i])
                        ) {
                            projectedTerms.Add((source, target, false))
                        }
                    }
                }
            }
            let state = HashSet[(int32, Type, Type, Type, bool)](
                projectedTerms.Select((term(Type, Type, bool)) -> (0, term.Item1, term.Item2, term.Item2, term.Item3))
            )
            state.Add((3, owner, owner, owner, false))
            for var i = 0; i < projectedParameters.Length; i++ {
                state.Add((1, projectedParameters[i], projectedArguments[i], projectedArguments[i], false))
            }
            if component.Length > 0 {
                for choice in choices {
                    state.Add((2, choice.Key.Item1, choice.Key.Item2, choice.Value, false))
                }
            }
            if refinements.TryGetValue(state, out var cached) {
                return cached
            }
            refinements[state] = true
            let equations = Dictionary[Type, Type]()
            for var i = 0; i < projectedParameters.Length; i++ {
                if projectedParameters[i] != projectedArguments[i] {
                    equations[projectedParameters[i]] = projectedArguments[i]
                }
            }
            if !UnifyExtensionReceiverConstructorEquation(
                ResolveExtensionReceiverEquations(owner, equations),
                projectedTerms[0].Item1,
                slots,
                equations
            ) {
                refinements[state] = false
                return false
            }
            for term in projectedTerms {
                var source = ResolveExtensionReceiverEquations(term.Item1, equations)
                let target = ResolveExtensionReceiverEquations(term.Item2, equations)
                var exact = false
                if component.Length > 0 && choices.TryGetValue((source, target), out var selected) {
                    source = selected
                    exact = target.IsGenericParameter
                }
                if !CollectExtensionReceiverConversionBounds(
                    source,
                    target,
                    projectedParameters[0],
                    List[Type](),
                    List[Type](),
                    exact: exact,
                    tupleElementConversions: term.Item3,
                    equations: equations,
                    equationSlots: slots
                ) {
                    refinements[state] = false
                    return false
                }
            }
            for var i = 0; i < projectedArguments.Length; i++ {
                projectedArguments[i] = ResolveExtensionReceiverEquations(projectedArguments[i], equations)
            }
            let projectedChoices = Dictionary[(Type, Type), Type]()
            if component.Length > 0 {
                for choice in choices {
                    let key = (
                        ResolveExtensionReceiverEquations(choice.Key.Item1, equations),
                        ResolveExtensionReceiverEquations(choice.Key.Item2, equations)
                    )
                    let selected = ResolveExtensionReceiverEquations(choice.Value, equations)
                    if projectedChoices.TryGetValue(key, out var previous) && previous != selected {
                        refinements[state] = false
                        return false
                    }
                    projectedChoices[key] = selected
                }
            }
            let possible = ArgumentDependentBoundsMaySatisfyConstraints(
                projectedParameters,
                projectedArguments,
                projectedTerms,
                HashSet[Type](GenericParameterIdentityComparer.Instance),
                nil,
                constraintAlternatives: projectedChoices,
                refinements: refinements
            )
            refinements[state] = possible
            return possible
        }
    }

    private func InferenceUpperBoundsMayRefineTogether(
        owner Type,
        bounds IReadOnlyList[Type],
        refinements Dictionary[HashSet[(int32, Type, Type, Type, bool)], bool],
        refine Func[Type, []Type, IReadOnlyList[(Type, Type, bool)], bool]? = nil
    ) bool {
        for var i = 0; i < bounds.Count; i++ {
            let bound = bounds[i]
            for var j = 0; j < i; j++ {
                let other = bounds[j]
                if bound.ContainsGenericParameters || other.ContainsGenericParameters {
                    let contract = if bound.ContainsGenericParameters { bound } else { other }
                    let family = if bound.ContainsGenericParameters { other } else { bound }
                    if contract.IsInterface && !family.ContainsGenericParameters && family.IsSealed {
                        let source = if InferenceBoundMayRefine(family) {
                            InferenceRefinementShape(family)
                        } else {
                            family
                        }
                        if source != nil &&
                            !OpenExtensionReceiverStandardShapeMayApply(
                                source,
                                contract,
                                tupleElementConversions: false
                            ) {
                            return false
                        }
                    }
                    continue
                }
                if (!InferenceBoundMayRefine(bound) && !IsExtensionReceiverBoundPromotion(other, bound)) ||
                    (!InferenceBoundMayRefine(other) && !IsExtensionReceiverBoundPromotion(bound, other)) {
                    return false
                }
                if IsExtensionReceiverBoundPromotion(bound, other) || IsExtensionReceiverBoundPromotion(other, bound) {
                    continue
                }
                if bound.IsInterface || other.IsInterface {
                    let family = if bound.IsInterface { other } else { bound }
                    let contract = if bound.IsInterface { bound } else { other }
                    if family.IsSealed {
                        if !InferenceBoundMayRefine(family) {
                            return false
                        }
                        let source = InferenceRefinementShape(family)
                        if source != nil &&
                            !OpenExtensionReceiverStandardShapeMayApply(
                                source,
                                contract,
                                tupleElementConversions: false
                            ) {
                            return false
                        }
                    }
                    continue
                }
                if bound.IsArray &&
                    other.IsArray &&
                    bound.IsSZArray == other.IsSZArray &&
                    bound.GetArrayRank() == other.GetArrayRank() {
                    continue
                }
                if !bound.IsGenericType ||
                    !other.IsGenericType ||
                    !ClrTypeUtilities.IsDelegateType(bound) ||
                    !ClrTypeUtilities.AreSame(bound.GetGenericTypeDefinition(), other.GetGenericTypeDefinition()) {
                    return false
                }
            }
        }
        let families = HashSet[Type]()
        for bound in bounds {
            if (!bound.IsArray && (!bound.IsGenericType || !ClrTypeUtilities.IsDelegateType(bound))) ||
                !InferenceBoundMayRefine(bound) {
                continue
            }
            let definition = InferenceRefinementShape(bound)
            if definition == nil || !families.Add(definition) {
                continue
            }
            let terms = bounds
                .Where(
                    (other Type) -> if bound.IsArray {
                        other.IsInterface ||
                            other.IsArray &&
                            other.IsSZArray == bound.IsSZArray &&
                            other.GetArrayRank() == bound.GetArrayRank()
                    } else {
                        other.IsGenericType && ClrTypeUtilities.AreSame(definition, other.GetGenericTypeDefinition())
                    }
                )
                .Select((other Type) -> (definition, other, false))
                .ToList()
            if terms.Count < 2 {
                continue
            }
            let key = HashSet[(int32, Type, Type, Type, bool)](
                terms.Select((term(Type, Type, bool)) -> (0, term.Item1, term.Item2, term.Item2, term.Item3))
            )
            let cacheable = refine == nil &&
                terms.All((term(Type, Type, bool)) -> !term.Item2.ContainsGenericParameters)
            if cacheable && refinements.TryGetValue(key, out var cached) {
                if !cached {
                    return false
                }
                continue
            }
            let parameters = if definition.GetElementType() is {} element {
                []Type{element}
            } else {
                definition.GetGenericArguments()
            }
            // Variance relates constructions, not nominal subclasses. Reuse
            // the symbolic solver for all of the family's slot obligations.
            // Active recursive obligations remain unknown, not impossible.
            if cacheable {
                refinements[key] = true
            }
            let possible = if refine != nil {
                refine(owner, parameters, terms)
            } else {
                ArgumentDependentBoundsMaySatisfyConstraints(
                    parameters,
                    parameters,
                    terms,
                    HashSet[Type](parameters, GenericParameterIdentityComparer.Instance),
                    nil,
                    refinements: refinements
                )
            }
            if cacheable {
                refinements[key] = possible
            }
            if !possible {
                return false
            }
        }
        return true
    }

    // CLR constraint bounds do not relax standalone G# argument conversions.
    private func IsExtensionReceiverBoundPromotion(target Type, source Type) bool ->
    IsInferenceBoundPromotion(target, source) ||
        (
            !target.IsValueType &&
                !source.IsValueType &&
                OpenExtensionReceiverStandardShapeMayApply(source, target, tupleElementConversions: false) &&
                IsVariantAssignable(target, source)
        )

    private func CollectFixedExtensionReceiverConstraintBounds(
        parameters []Type,
        arguments []Type,
        index int32,
        lowerBounds List[Type],
        upperBounds List[Type],
        constraintAlternatives IReadOnlyDictionary[(Type, Type), Type],
        referenceUpperBounds List[Type]? = nil
    ) {
        let parameter = parameters[index]
        for var i = 0; i < parameters.Length; i++ {
            if i == index || arguments[i].ContainsGenericParameters {
                continue
            }
            for constraint in parameters[i].GetGenericParameterConstraints() {
                if !MentionsGenericParameter(constraint, parameter) {
                    continue
                }
                let target = SubstituteExtensionReceiverTerm(constraint, parameters, arguments)
                let source = SubstituteExtensionReceiverTerm(arguments[i], parameters, arguments)
                let argument = if constraintAlternatives.TryGetValue((source, target), out var selected) {
                    selected
                } else {
                    source
                }
                CollectExtensionReceiverConversionBounds(
                    argument,
                    constraint,
                    parameter,
                    lowerBounds,
                    upperBounds,
                    referenceUpperBounds: referenceUpperBounds
                )
            }
        }
    }

    private func CollectExtensionReceiverConversionBounds(
        source Type,
        target Type,
        parameter Type,
        lowerBounds List[Type],
        upperBounds List[Type],
        exact bool = false,
        tupleElementConversions bool = false,
        referenceUpperBounds List[Type]? = nil,
        referenceVariance bool = false,
        equations Dictionary[Type, Type]? = nil,
        equationSlots([]Type)? = nil
    ) bool {
        if source == target {
            return true
        }
        if source.IsGenericParameter || target.IsGenericParameter {
            if source.IsGenericParameter && !tupleElementConversions && equations != nil {
                var nested = target
                while nested.IsArray && nested.GetElementType() is {} element {
                    if element == source {
                        return false
                    }
                    nested = element
                }
            }
            if exact &&
                source.ContainsGenericParameters &&
                target.ContainsGenericParameters &&
                equations != nil &&
                equationSlots != nil &&
                equationSlots.Any(
                    (slot Type) -> MentionsGenericParameter(source, slot) || MentionsGenericParameter(target, slot)
                ) {
                return UnifyExtensionReceiverConstructorEquation(source, target, equationSlots, equations)
            }
            if source.IsGenericParameter && MentionsGenericParameter(source, parameter) {
                upperBounds.Add(target)
                if !exact && referenceVariance && !target.ContainsGenericParameters {
                    referenceUpperBounds?.Add(target)
                }
                if exact && !target.ContainsGenericParameters {
                    lowerBounds.Add(target)
                }
            }
            if target.IsGenericParameter &&
                MentionsGenericParameter(target, parameter) &&
                !source.ContainsGenericParameters {
                lowerBounds.Add(source)
                if exact {
                    upperBounds.Add(source)
                }
            }
            return true
        }
        let underlying = if tupleElementConversions && !exact {
            NullableLifting.GetValueTypeNullableUnderlyingClr(target)
        } else {
            nil
        }
        if underlying != nil {
            return CollectExtensionReceiverConversionBounds(
                NullableLifting.GetValueTypeNullableUnderlyingClr(source) ?? source,
                underlying,
                parameter,
                lowerBounds,
                upperBounds,
                tupleElementConversions: true,
                referenceUpperBounds: referenceUpperBounds,
                referenceVariance: referenceVariance,
                equations: equations,
                equationSlots: equationSlots
            )
        }
        if source.IsArray &&
            target.IsArray &&
            source.GetArrayRank() == target.GetArrayRank() &&
            source.IsSZArray == target.IsSZArray {
            let sourceElement = source.GetElementType()
            let targetElement = target.GetElementType()
            if sourceElement != nil && targetElement != nil {
                let elementVariance = (referenceVariance || !tupleElementConversions) &&
                    !exact &&
                    !sourceElement.IsValueType &&
                    !targetElement.IsValueType
                return CollectExtensionReceiverConversionBounds(
                    sourceElement,
                    targetElement,
                    parameter,
                    lowerBounds,
                    upperBounds,
                    exact || !elementVariance,
                    tupleElementConversions,
                    referenceUpperBounds,
                    elementVariance,
                    equations,
                    equationSlots
                )
            }
            return true
        }
        if !target.IsGenericType {
            return true
        }
        let definition = target.GetGenericTypeDefinition()
        if !source.IsGenericType || !ClrTypeUtilities.AreSame(source.GetGenericTypeDefinition(), definition) {
            if !exact {
                let shapes = GetExtensionReceiverGenericShapes(source, definition)
                if shapes.Count == 1 {
                    return CollectExtensionReceiverConversionBounds(
                        shapes[0],
                        target,
                        parameter,
                        lowerBounds,
                        upperBounds,
                        tupleElementConversions: tupleElementConversions,
                        referenceUpperBounds: referenceUpperBounds,
                        referenceVariance: referenceVariance,
                        equations: equations,
                        equationSlots: equationSlots
                    )
                }
            }
            return true
        }
        let sources = source.GetGenericArguments()
        let targets = target.GetGenericArguments()
        let slots = definition.GetGenericArguments()
        let tupleElements = tupleElementConversions &&
            !exact &&
            definition.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true
        for var i = 0; i < sources.Length; i++ {
            let variance = if tupleElements {
                GenericParameterAttributes.Covariant
            } else if exact || sources[i].IsValueType || targets[i].IsValueType {
                GenericParameterAttributes.None
            } else {
                slots[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            }
            if variance == GenericParameterAttributes.Contravariant {
                if !CollectExtensionReceiverConversionBounds(
                    targets[i],
                    sources[i],
                    parameter,
                    lowerBounds,
                    upperBounds,
                    referenceUpperBounds: referenceUpperBounds,
                    referenceVariance: true,
                    equations: equations,
                    equationSlots: equationSlots
                ) {
                    return false
                }
            } else {
                if !CollectExtensionReceiverConversionBounds(
                    sources[i],
                    targets[i],
                    parameter,
                    lowerBounds,
                    upperBounds,
                    variance == GenericParameterAttributes.None,
                    tupleElements,
                    referenceUpperBounds,
                    referenceVariance || !tupleElements && variance != GenericParameterAttributes.None,
                    equations,
                    equationSlots
                ) {
                    return false
                }
            }
        }
        return true
    }

    private func SubstituteExtensionReceiverTerm(type Type, parameters []Type, arguments []Type) Type {
        var contextObject = parameters[0]
        while contextObject.BaseType is {} baseType {
            contextObject = baseType
        }
        var substituted = ClrTypeUtilities.RemapHostCoreTypeToContext(type, contextObject) ?? type
        let equations = Dictionary[Type, Type]()
        for var i = 0; i < parameters.Length; i++ {
            if parameters[i] != arguments[i] {
                equations[parameters[i]] = arguments[i]
            }
        }
        return ResolveExtensionReceiverEquations(substituted, equations)
    }

    private func CollectExtensionReceiverTermBounds(
        parameters []Type,
        arguments []Type,
        index int32,
        receiverTerms IReadOnlyList[(Type, Type, bool)],
        lowerBounds List[Type],
        upperBounds List[Type],
        choices IReadOnlyDictionary[(Type, Type), Type],
        referenceUpperBounds List[Type]? = nil
    ) int32 {
        var fixedLowerCount = lowerBounds.Count
        for var pass = 0; pass < 2; pass++ {
            let allowTupleElements = pass == 1
            for term in receiverTerms {
                if term.Item3 != allowTupleElements {
                    continue
                }
                var source = SubstituteExtensionReceiverTerm(term.Item1, parameters, arguments)
                let target = SubstituteExtensionReceiverTerm(term.Item2, parameters, arguments)
                var exact = false
                if choices.TryGetValue((source, target), out var selected) {
                    source = selected
                    exact = target.IsGenericParameter
                }
                CollectExtensionReceiverConversionBounds(
                    source,
                    target,
                    parameters[index],
                    lowerBounds,
                    upperBounds,
                    exact: exact,
                    tupleElementConversions: allowTupleElements,
                    referenceUpperBounds: referenceUpperBounds
                )
            }
            if !allowTupleElements {
                fixedLowerCount = lowerBounds.Count
            }
        }
        return fixedLowerCount
    }

    private func ExpandExtensionReceiverConstraintTerms(
        parameters []Type,
        arguments []Type,
        receiverTerms IReadOnlyList[(Type, Type, bool)],
        choices IReadOnlyDictionary[(Type, Type), Type]
    ) List[(Type, Type, bool)] {
        let terms = receiverTerms.ToList()
        let known = HashSet[(Type, Type, bool)](terms)
        // A simple dependency path visits at most every method parameter.
        // Recursive metadata relationships remain symbolic instead of
        // unfolding an unbounded sequence of constructed types.
        for var pass = 0; pass < parameters.Length; pass++ {
            var changed = false
            for var i = 0; i < parameters.Length; i++ {
                if !ExtensionReceiverParameterIsOpen(parameters, arguments, i) {
                    continue
                }
                let lower = List[Type]()
                let upper = List[Type]()
                CollectFixedExtensionReceiverConstraintBounds(parameters, arguments, i, lower, upper, choices)
                let fixedLowerCount = CollectExtensionReceiverTermBounds(
                    parameters,
                    arguments,
                    i,
                    terms,
                    lower,
                    upper,
                    choices
                )
                for var index = 0; index < lower.Count; index++ {
                    let source = lower[index]
                    if source.ContainsGenericParameters {
                        continue
                    }
                    if source.IsValueType &&
                        index >= fixedLowerCount &&
                        !upper.Any((bound Type) -> ClrTypeUtilities.AreSame(bound, source)) {
                        if NullableLifting.GetValueTypeNullableUnderlyingClr(source) != nil ||
                            source.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true {
                            continue
                        }
                        if NumericWideningLattice.WideningTargets(source.FullName).Any() {
                            let promotion = (source, parameters[i], true)
                            if known.Add(promotion) {
                                terms.Add(promotion)
                                changed = true
                            }
                            continue
                        }
                    }
                    for rawConstraint in parameters[i].GetGenericParameterConstraints() {
                        let constraint = SubstituteExtensionReceiverTerm(rawConstraint, parameters, arguments)
                        let term = (source, constraint, false)
                        if known.Add(term) {
                            terms.Add(term)
                            changed = true
                        }
                    }
                }
            }
            if !changed {
                break
            }
        }
        return terms
    }

    private func EnqueueExtensionReceiverUpperBounds(
        parameter Type,
        parameters []Type,
        arguments []Type,
        choices IReadOnlyDictionary[(Type, Type), Type],
        receiverTerms IReadOnlyList[(Type, Type, bool)],
        pending Queue[Type]
    ) {
        for var i = 0; i < parameters.Length; i++ {
            if !MentionsGenericParameter(parameter, parameters[i]) {
                continue
            }
            let lower = List[Type]()
            let upper = List[Type]()
            CollectFixedExtensionReceiverConstraintBounds(parameters, arguments, i, lower, upper, choices)
            CollectExtensionReceiverTermBounds(parameters, arguments, i, receiverTerms, lower, upper, choices)
            for bound in upper {
                pending.Enqueue(bound)
            }
        }
    }

    private func GetExtensionReceiverDomainCandidates(
        lowerBounds IReadOnlyList[Type],
        upperBounds IReadOnlyList[Type]
    ) List[Type] {
        let candidates = List[Type]()
        for lower in lowerBounds {
            candidates.AddRange(GetReceiverInferenceCarriers(lower))
        }
        candidates.AddRange(upperBounds.Where((upper Type) -> !upper.ContainsGenericParameters))
        return candidates
    }

    private func ExtensionReceiverBoundDomainsMayApply(
        parameters []Type,
        arguments []Type,
        choices IReadOnlyDictionary[(Type, Type), Type],
        receiverTerms IReadOnlyList[(Type, Type, bool)],
        refinements Dictionary[HashSet[(int32, Type, Type, Type, bool)], bool]
    ) bool {
        let arguments = NormalizeExtensionReceiverArguments(parameters, arguments)
        let refine = CreateExtensionReceiverRefinementQuery(parameters, arguments, receiverTerms, choices, refinements)
        if !SatisfiesDeclaredConstraints(
            parameters,
            arguments,
            default,
            out _,
            out _,
            deferAnnotatedNullabilityChecks: true
        ) {
            return false
        }
        for term in receiverTerms {
            if !OpenExtensionReceiverStandardShapeMayApply(
                SubstituteExtensionReceiverTerm(term.Item1, parameters, arguments),
                SubstituteExtensionReceiverTerm(term.Item2, parameters, arguments),
                tupleElementConversions: term.Item3
            ) {
                return false
            }
        }
        let inferred = Dictionary[Type, Type]()
        for var index = 0; index < parameters.Length; index++ {
            if !ExtensionReceiverParameterIsOpen(parameters, arguments, index) {
                continue
            }
            let parameter = parameters[index]
            let lowerBounds = List[Type]()
            let upperBounds = List[Type]()
            CollectFixedExtensionReceiverConstraintBounds(
                parameters,
                arguments,
                index,
                lowerBounds,
                upperBounds,
                choices
            )
            let fixedLowerCount = CollectExtensionReceiverTermBounds(
                parameters,
                arguments,
                index,
                receiverTerms,
                lowerBounds,
                upperBounds,
                choices
            )
            let pending = Queue[Type](
                parameter
                    .GetGenericParameterConstraints()
                    .Concat(upperBounds.Where((bound Type) -> bound.IsGenericParameter))
            )
            let visited = HashSet[Type]()
            while pending.Count > 0 {
                let rawConstraint = pending.Dequeue()
                if !visited.Add(rawConstraint) {
                    continue
                }
                if rawConstraint.IsGenericParameter {
                    for inherited in rawConstraint.GetGenericParameterConstraints() {
                        pending.Enqueue(inherited)
                    }
                    EnqueueExtensionReceiverUpperBounds(
                        rawConstraint,
                        parameters,
                        arguments,
                        choices,
                        receiverTerms,
                        pending
                    )
                }
                let constraint = SubstituteExtensionReceiverTerm(rawConstraint, parameters, arguments)
                if !constraint.IsGenericParameter {
                    upperBounds.Add(constraint)
                }
            }
            let requiresValue = (
                ExtensionReceiverParameterAttributes(parameters, arguments, index) &
                GenericParameterAttributes.NotNullableValueTypeConstraint
            ) != 0
            if requiresValue &&
                lowerBounds.Any((lower Type) -> !lower.IsValueType || NullableLifting.IsValueTypeNullableClr(lower)) {
                return false
            }
            for var lowerIndex = 0; lowerIndex < lowerBounds.Count; lowerIndex++ {
                let lower = lowerBounds[lowerIndex]
                if lowerIndex >= fixedLowerCount &&
                    lower.IsGenericType &&
                    lower.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true {
                    if !ExtensionReceiverTupleConstructorMayApply(
                        lower,
                        index,
                        parameters,
                        arguments,
                        upperBounds,
                        receiverTerms,
                        choices,
                        refinements
                    ) {
                        return false
                    }
                    continue
                }
                if upperBounds.Any(
                    (upper Type) -> if upper.ContainsGenericParameters {
                        !OpenExtensionReceiverStandardShapeMayApply(lower, upper, tupleElementConversions: false)
                    } else if lowerIndex >= fixedLowerCount && lower.IsValueType {
                        !OpenExtensionReceiverStandardShapeMayApply(lower, upper) &&
                            !GetReceiverInferenceCarriers(lower).Any(
                                (candidate Type) ->
                                IsInferenceBoundPromotion(candidate, lower) &&
                                    IsExtensionReceiverBoundPromotion(upper, candidate)
                            )
                    } else {
                        !IsExtensionReceiverBoundPromotion(upper, lower)
                    }
                ) {
                    return false
                }
            }
            let closed = upperBounds.Where((upper Type) -> !upper.ContainsGenericParameters).ToList()
            for constraint in upperBounds {
                if constraint.ContainsGenericParameters && !constraint.IsGenericParameter && !constraint.IsInterface {
                    for upper in closed {
                        if !upper.IsInterface &&
                            !InferCompatibleExtensionReceiverClassBounds(upper, constraint, inferred) {
                            return false
                        }
                    }
                    if constraint.IsGenericType {
                        for lower in lowerBounds {
                            let shapes = GetExtensionReceiverGenericShapes(lower, constraint.GetGenericTypeDefinition())
                            if shapes.Count == 1 &&
                                !InferExactExtensionReceiverTypeArguments(constraint, shapes[0], inferred) {
                                return false
                            }
                        }
                    }
                }
            }
            if !InferenceUpperBoundsMayRefineTogether(
                parameter,
                upperBounds
                    .Where((upper Type) -> !upper.ContainsGenericParameters || upper.IsInterface || upper.IsArray)
                    .ToList(),
                refinements,
                refine
            ) {
                return false
            }
            let exact = closed.FirstOrDefault(
                (upper Type) -> !InferenceBoundMayRefine(upper) ||
                    lowerBounds.Any((lower Type) -> ClrTypeUtilities.AreSame(lower, upper))
            )
            if exact != nil && !InferExactExtensionReceiverTypeArguments(parameter, exact, inferred) {
                return false
            }
            if exact != nil || lowerBounds.Count > 0 {
                let candidates = if exact != nil {
                    List[Type](){exact}
                } else {
                    GetExtensionReceiverDomainCandidates(lowerBounds, upperBounds)
                }
                var supported = false
                for candidate in candidates {
                    var lowerCompatible = true
                    for var i = 0; i < lowerBounds.Count; i++ {
                        let incompatible = if i < fixedLowerCount {
                            !IsExtensionReceiverBoundPromotion(candidate, lowerBounds[i])
                        } else {
                            !OpenExtensionReceiverStandardShapeMayApply(lowerBounds[i], candidate)
                        }
                        if incompatible {
                            lowerCompatible = false
                            break
                        }
                    }
                    if !lowerCompatible ||
                        closed.Any((upper Type) -> !IsExtensionReceiverBoundPromotion(upper, candidate)) {
                        continue
                    }
                    let candidateArguments = cast[[]Type](arguments.Clone())
                    candidateArguments[index] = candidate
                    if SatisfiesDeclaredConstraints(
                        parameters,
                        NormalizeExtensionReceiverArguments(parameters, candidateArguments),
                        default,
                        out _,
                        out _,
                        deferAnnotatedNullabilityChecks: true
                    ) {
                        supported = true
                        break
                    }
                }
                let requiresConstructor = (
                    ExtensionReceiverParameterAttributes(parameters, arguments, index) &
                    GenericParameterAttributes.DefaultConstructorConstraint
                ) != 0
                let nominalClassDomain = closed.Any(
                    (upper Type) -> !upper.IsInterface &&
                        !(upper.IsSealed && InferenceBoundMayRefine(upper)) &&
                        upper.FullName is not("System.Object" or "System.ValueType" or "System.Enum")
                )
                let finitePromotionDomain = (requiresValue || requiresConstructor) &&
                    lowerBounds.Any(
                        (lower Type) ->
                        lower.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) != true &&
                            NullableLifting.GetValueTypeNullableUnderlyingClr(lower) == nil
                    )
                if !supported && (exact != nil || nominalClassDomain || finitePromotionDomain) {
                    return false
                }
            }
        }
        let refinedArguments = cast[[]Type](arguments.Clone())
        var refined = false
        for var i = 0; i < parameters.Length; i++ {
            if !ExtensionReceiverParameterIsOpen(parameters, arguments, i) ||
                !inferred.TryGetValue(parameters[i], out var candidate) ||
                candidate.ContainsGenericParameters {
                continue
            }
            refinedArguments[i] = candidate
            refined = true
        }
        if refined {
            return ExtensionReceiverBoundDomainsMayApply(
                parameters,
                refinedArguments,
                choices,
                receiverTerms,
                refinements
            )
        }
        return true
    }

    private func ExtensionReceiverTupleConstructorMayApply(
        source Type,
        index int32,
        parameters []Type,
        arguments []Type,
        upperBounds IReadOnlyList[Type],
        receiverTerms IReadOnlyList[(Type, Type, bool)],
        choices IReadOnlyDictionary[(Type, Type), Type],
        refinements Dictionary[HashSet[(int32, Type, Type, Type, bool)], bool]
    ) bool {
        let definition = source.GetGenericTypeDefinition()
        let slots = definition.GetGenericArguments()
        let sourceArguments = source.GetGenericArguments()
        let parents = ExtensionReceiverConstraintParameterParents(parameters, arguments)
        for term in receiverTerms {
            ConnectExtensionReceiverTermParameters(
                SubstituteExtensionReceiverTerm(term.Item1, parameters, arguments),
                SubstituteExtensionReceiverTerm(term.Item2, parameters, arguments),
                parameters,
                parents
            )
        }
        let root = ExtensionReceiverConstraintRoot(parents, index)
        let component = Enumerable
            .Range(0, parameters.Length)
            .Where((i int32) -> ExtensionReceiverConstraintRoot(parents, i) == root)
            .ToArray()
        // Other components remain symbolic here and are checked by the caller.
        let componentParameters = component.Select((i int32) -> parameters[i]).ToArray()
        for candidate in GetReceiverInferenceCarriers(definition) {
            let preEquations = Dictionary[Type, Type]()
            for var i = 0; i < parameters.Length; i++ {
                if parameters[i] != arguments[i] {
                    preEquations[parameters[i]] = arguments[i]
                }
            }
            let equations = Dictionary[Type, Type](preEquations)
            equations[parameters[index]] = candidate
            try {
                if !CollectExtensionReceiverConstructorEquations(
                    parameters,
                    index,
                    upperBounds,
                    slots,
                    equations,
                    preEquations,
                    choices
                ) {
                    continue
                }
                var defaultedSlot = false
                for var i = 0; i < slots.Length; i++ {
                    if ResolveExtensionReceiverEquations(slots[i], equations) == slots[i] {
                        equations[slots[i]] = sourceArguments[i]
                        defaultedSlot = true
                    }
                }
                let possible = component
                    .Select((i int32) -> ResolveExtensionReceiverEquations(arguments[i], equations))
                    .ToArray()
                let terms = receiverTerms
                    .Select(
                        (term(Type, Type, bool)) -> (
                            ResolveExtensionReceiverEquations(term.Item1, equations),
                            ResolveExtensionReceiverEquations(term.Item2, equations),
                            term.Item3
                        )
                    )
                    .ToList()
                for var i = 0; i < parameters.Length; i++ {
                    for constraint in parameters[i].GetGenericParameterConstraints() {
                        let preSource = ResolveExtensionReceiverEquations(parameters[i], preEquations)
                        let preTarget = ResolveExtensionReceiverEquations(constraint, preEquations)
                        if defaultedSlot &&
                            MentionsGenericParameter(preTarget, parameters[index]) &&
                            !choices.ContainsKey((preSource, preTarget)) &&
                            preTarget.IsGenericType &&
                            !preSource.ContainsGenericParameters &&
                            GetExtensionReceiverGenericShapes(
                                preSource,
                                preTarget.GetGenericTypeDefinition()
                            ).Count > 1 {
                            continue
                        }
                        terms.Add(
                            (
                                ResolveExtensionReceiverEquations(parameters[i], equations),
                                ResolveExtensionReceiverEquations(constraint, equations),
                                false
                            )
                        )
                    }
                }
                let projectedChoices = Dictionary[(Type, Type), Type]()
                var consistent = true
                for choice in choices {
                    let key = (
                        ResolveExtensionReceiverEquations(choice.Key.Item1, equations),
                        ResolveExtensionReceiverEquations(choice.Key.Item2, equations)
                    )
                    let selected = ResolveExtensionReceiverEquations(choice.Value, equations)
                    if projectedChoices.TryGetValue(key, out var existing) && existing != selected {
                        consistent = false
                        break
                    }
                    projectedChoices[key] = selected
                }
                if !consistent {
                    continue
                }
                let pinned = Enumerable
                    .Range(0, componentParameters.Length)
                    .Where((i int32) -> componentParameters[i] != possible[i])
                    .ToHashSet()
                if ArgumentDependentBoundsMaySatisfyConstraints(
                    componentParameters,
                    possible,
                    terms,
                    componentParameters.ToHashSet(GenericParameterIdentityComparer.Instance),
                    nil,
                    pinned,
                    projectedChoices,
                    refinements: refinements
                ) {
                    return true
                }
            } catch (ex ArgumentException) {
                continue
            }
        }
        return false
    }

    private func ConnectExtensionReceiverTermParameters(source Type, target Type, parameters []Type, parents []int32) {
        if source.ContainsGenericParameters {
            let indices = Enumerable
                .Range(0, parameters.Length)
                .Where(
                    (i int32) -> MentionsGenericParameter(source, parameters[i]) ||
                        MentionsGenericParameter(target, parameters[i])
                )
                .ToArray()
            for var i = 1; i < indices.Length; i++ {
                parents[ExtensionReceiverConstraintRoot(parents, indices[i])] =
                ExtensionReceiverConstraintRoot(parents, indices[0])
            }
            return
        }
        if source.HasElementType &&
            target.HasElementType &&
            source.GetElementType() is {} sourceElement &&
            target.GetElementType() is {} targetElement {
            ConnectExtensionReceiverTermParameters(sourceElement, targetElement, parameters, parents)
            return
        }
        if !target.IsGenericType {
            return
        }
        let shapes = GetExtensionReceiverGenericShapes(source, target.GetGenericTypeDefinition())
        if shapes.Count > 1 {
            let indices = Enumerable
                .Range(0, parameters.Length)
                .Where((i int32) -> MentionsGenericParameter(target, parameters[i]))
                .ToArray()
            for var i = 1; i < indices.Length; i++ {
                parents[ExtensionReceiverConstraintRoot(parents, indices[i])] =
                ExtensionReceiverConstraintRoot(parents, indices[0])
            }
        } else if shapes.Count == 1 {
            let sources = shapes[0].GetGenericArguments()
            let targets = target.GetGenericArguments()
            for var i = 0; i < sources.Length; i++ {
                ConnectExtensionReceiverTermParameters(sources[i], targets[i], parameters, parents)
            }
        }
    }

    private func CollectExtensionReceiverConstructorEquations(
        parameters []Type,
        index int32,
        upperBounds IReadOnlyList[Type],
        slots []Type,
        equations Dictionary[Type, Type],
        preEquations IReadOnlyDictionary[Type, Type],
        choices IReadOnlyDictionary[(Type, Type), Type]
    ) bool {
        let constraints = List[(Type, Type)]()
        for parameter in parameters {
            for constraint in parameter.GetGenericParameterConstraints() {
                constraints.Add((parameter, constraint))
            }
        }
        constraints.AddRange(upperBounds.Select((upper Type) -> (parameters[index], upper)))
        let known = HashSet[(Type, Type)](constraints)
        for var pass = 0; pass <= parameters.Length + slots.Length; pass++ {
            let count = equations.Count
            let constraintCount = constraints.Count
            for var i = 0; i < constraints.Count; i++ {
                let preSource = ResolveExtensionReceiverEquations(constraints[i].Item1, preEquations)
                let preTarget = ResolveExtensionReceiverEquations(constraints[i].Item2, preEquations)
                let source = ResolveExtensionReceiverEquations(constraints[i].Item1, equations)
                let target = ResolveExtensionReceiverEquations(constraints[i].Item2, equations)
                if source.IsGenericParameter {
                    continue
                }
                if target.IsGenericParameter {
                    for constraint in target.GetGenericParameterConstraints() {
                        let term = (source, constraint)
                        if known.Add(term) {
                            constraints.Add(term)
                        }
                    }
                    continue
                }
                if target.IsGenericType {
                    let shapes = if choices.TryGetValue((preSource, preTarget), out var selectedShape) ||
                        choices.TryGetValue((source, target), out selectedShape) {
                        List[Type](){selectedShape}
                    } else {
                        GetExtensionReceiverGenericShapes(source, target.GetGenericTypeDefinition())
                    }
                    if shapes.Count == 1 {
                        let sources = shapes[0].GetGenericArguments()
                        let targets = target.GetGenericArguments()
                        let positions = target.GetGenericTypeDefinition().GetGenericArguments()
                        for var position = 0; position < sources.Length; position++ {
                            let invariant = sources[position].IsValueType ||
                                targets[position].IsValueType ||
                                (
                                    positions[
                                        position
                                    ].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                                ) ==
                            GenericParameterAttributes.None
                            if invariant &&
                                !UnifyExtensionReceiverConstructorEquation(
                                    sources[position],
                                    targets[position],
                                    slots,
                                    equations
                                ) {
                                return false
                            }
                        }
                        continue
                    }
                }
                if !OpenExtensionReceiverStandardShapeMayApply(source, target, tupleElementConversions: false) {
                    return false
                }
            }
            if equations.Count == count && constraints.Count == constraintCount {
                return true
            }
        }
        return true
    }

    private func UnifyExtensionReceiverConstructorEquation(
        source Type,
        target Type,
        slots []Type,
        equations Dictionary[Type, Type]
    ) bool {
        let source = ResolveExtensionReceiverEquations(source, equations)
        let target = ResolveExtensionReceiverEquations(target, equations)
        if source == target ||
            !source.ContainsGenericParameters &&
            !target.ContainsGenericParameters &&
            ClrTypeUtilities.AreSame(source, target) {
            return true
        }
        if source.IsGenericParameter || target.IsGenericParameter {
            let parameter = if source.IsGenericParameter &&
                (slots.Contains(source) || !target.IsGenericParameter || !slots.Contains(target)) {
                source
            } else {
                target
            }
            let value = if parameter == source { target } else { source }
            if MentionsGenericParameter(value, parameter) {
                return false
            }
            equations[parameter] = value
            return true
        }
        if source.HasElementType || target.HasElementType {
            if source.IsArray != target.IsArray ||
                source.IsByRef != target.IsByRef ||
                source.IsPointer != target.IsPointer ||
                source.IsArray &&
                (source.GetArrayRank() != target.GetArrayRank() || source.IsSZArray != target.IsSZArray) {
                return false
            }
            let sourceElement = source.GetElementType()
            let targetElement = target.GetElementType()
            return sourceElement != nil &&
                targetElement != nil &&
                UnifyExtensionReceiverConstructorEquation(sourceElement, targetElement, slots, equations)
        }
        if !source.IsGenericType ||
            !target.IsGenericType ||
            !ClrTypeUtilities.AreSame(source.GetGenericTypeDefinition(), target.GetGenericTypeDefinition()) {
            return false
        }
        let sources = source.GetGenericArguments()
        let targets = target.GetGenericArguments()
        for var i = 0; i < sources.Length; i++ {
            if !UnifyExtensionReceiverConstructorEquation(sources[i], targets[i], slots, equations) {
                return false
            }
        }
        return true
    }

    private func ResolveExtensionReceiverEquations(type Type, equations IReadOnlyDictionary[Type, Type]) Type {
        if equations.TryGetValue(type, out var replacement) && type != replacement {
            return ResolveExtensionReceiverEquations(replacement, equations)
        }
        if !type.ContainsGenericParameters {
            return type
        }
        if type.HasElementType && type.GetElementType() is {} element {
            let resolved = ResolveExtensionReceiverEquations(element, equations)
            if element != resolved {
                return if type.IsByRef {
                    resolved.MakeByRefType()
                } else if type.IsPointer {
                    resolved.MakePointerType()
                } else if type.IsSZArray {
                    resolved.MakeArrayType()
                } else {
                    resolved.MakeArrayType(type.GetArrayRank())
                }
            }
            return type
        }
        if type.IsGenericType {
            let arguments = type.GetGenericArguments()
            var changed = false
            for var i = 0; i < arguments.Length; i++ {
                let resolved = ResolveExtensionReceiverEquations(arguments[i], equations)
                if arguments[i] != resolved {
                    arguments[i] = resolved
                    changed = true
                }
            }
            if changed {
                return type.GetGenericTypeDefinition().MakeGenericType(arguments)
            }
        }
        return type
    }

    private func NormalizeExtensionReceiverArguments(parameters []Type, arguments []Type) []Type {
        let equations = Dictionary[Type, Type]()
        for var i = 0; i < parameters.Length; i++ {
            if parameters[i] != arguments[i] {
                equations[parameters[i]] = arguments[i]
            }
        }
        if equations.Count == 0 {
            return arguments
        }
        return arguments.Select((argument Type) -> ResolveExtensionReceiverEquations(argument, equations)).ToArray()
    }

    private func ExtensionReceiverParameterIsOpen(parameters []Type, arguments []Type, index int32) bool ->
    arguments[index] == parameters[index]

    private func ExtensionReceiverParameterAttributes(
        parameters []Type,
        arguments []Type,
        index int32
    ) GenericParameterAttributes {
        var attributes = parameters[index].GenericParameterAttributes
        for var i = 0; i < parameters.Length; i++ {
            if arguments[i] == parameters[index] {
                attributes |= parameters[i].GenericParameterAttributes
            }
        }
        return attributes
    }

    private func InferenceBoundMayHaveCompatibleSubtype(
        bound Type,
        parameter Type,
        parameters []Type,
        arguments []Type,
        refinements Dictionary[HashSet[(int32, Type, Type, Type, bool)], bool],
        refine Func[Type, []Type, IReadOnlyList[(Type, Type, bool)], bool]
    ) bool {
        if !InferenceBoundMayRefine(bound) ||
            (
                ExtensionReceiverParameterAttributes(parameters, arguments, Array.IndexOf(parameters, parameter)) &
                GenericParameterAttributes.NotNullableValueTypeConstraint
            ) != 0 {
            return false
        }
        if bound.IsSealed &&
            (
                ExtensionReceiverParameterAttributes(parameters, arguments, Array.IndexOf(parameters, parameter)) &
                GenericParameterAttributes.DefaultConstructorConstraint
            ) != 0 &&
            bound.GetConstructor(Type.EmptyTypes) == nil {
            return false
        }
        for rawConstraint in parameter.GetGenericParameterConstraints() {
            let constraint = SubstituteExtensionReceiverTerm(rawConstraint, parameters, arguments)
            if constraint.ContainsGenericParameters {
                if constraint.IsInterface &&
                    !InferenceUpperBoundsMayRefineTogether(parameter, []Type{bound, constraint}, refinements, refine) {
                    return false
                }
                continue
            }
            if constraint.IsValueType {
                return false
            }
            if !InferenceUpperBoundsMayRefineTogether(parameter, []Type{bound, constraint}, refinements, refine) {
                return false
            }
        }
        return true
    }

    private func ClosedExtensionReceiverConversionMayApply(
        method MethodInfo,
        receiver TypeSymbol,
        typeArguments []Type
    ) bool {
        var closedMethod MethodInfo
        try {
            closedMethod = method.MakeGenericMethod(typeArguments)
        } catch (ex ArgumentException) {
            // Live reflection enforces constraints while closing; the caller
            // checks those separately, including bounds later arguments can fix.
            return true
        }
        let parameter = closedMethod.GetParameters()[0]
        let parameterType = parameter.ParameterType
        let closedReceiver = if parameterType.IsByRef {
            parameterType.GetElementType() ?? parameterType
        } else {
            parameterType
        }
        let receiverClr = GetEffectiveExtensionReceiverClrType(receiver)
        if !parameterType.IsByRef &&
            !closedReceiver.ContainsGenericParameters &&
            IsSpanTarget(closedReceiver) &&
            Conversion.OneDimensionalArrayElement(receiver) != nil {
            return VariadicCarriers.GetImplicitArraySpanOperand(
                receiver,
                ClrNullability.GetParameterTypeSymbol(parameter)
            ) != nil
        }
        return if closedReceiver.ContainsGenericParameters {
            receiverClr is {} source && OpenExtensionReceiverStandardShapeMayApply(source, closedReceiver)
        } else {
            (
                ClassifyImplicit(closedReceiver, receiverClr) != ImplicitConversionKind.None ||
                    Conversion
                        .ClassifyNonStructural(receiver, ClrNullability.GetParameterTypeSymbol(parameter))
                        .IsImplicit
            )
        }
    }

    private func GetReceiverInferenceCarriers(type Type) List[Type] {
        let carriers = List[Type]()
        for var current Type? = type; current != nil; current = ClrTypeUtilities.SafeGetBaseType(current) {
            carriers.Add(current)
        }
        carriers.AddRange(ClrTypeUtilities.SafeGetInterfaces(type))
        let contextObject = ResolveObjectInSameContext(type) ?? typeof(object)
        if !carriers.Any((candidate Type) -> ClrTypeUtilities.AreSame(candidate, contextObject)) {
            carriers.Add(contextObject)
        }
        for name in NumericWideningLattice
            .WideningTargets(type.FullName)
            .OrderBy((name string) -> name, StringComparer.Ordinal) {
            let widened = type.Assembly.GetType(name) ?? Type.GetType(name)
            if widened != nil {
                carriers.Add(widened)
            }
        }
        return carriers
    }

    /// Partial method type inference for deferred arrow-lambda arguments
    /// (follow-up to issue #891). When a generic method's lambda
    /// parameter return type is a method type parameter that can only be
    /// inferred from the lambda body (e.g.
    /// `Select<TSource,TResult>(this IEnumerable<TSource>, Func<TSource,TResult>)`),
    /// full inference via (cref:TryInferTypeArguments) fails because
    /// `TResult` has no bound. This routine instead infers only the type
    /// parameters reachable from the supplied (non-lambda) argument types, then
    /// resolves each requested delegate parameter's <em>parameter</em> CLR types
    /// through those bounds. It succeeds for a slot only when every delegate
    /// parameter type is fully closed — the delegate's return type may remain an
    /// un-inferred method type parameter (it is later inferred from the lambda
    /// body, which now has typed parameters to bind against).
    /// @param method The candidate method (open generic definition or a
    /// constructed generic method whose definition is used for inference).
    /// @param argTypes CLR types of the supplied arguments in parameter
    /// order; deferred lambda slots are passed as `null`.
    /// @param lambdaParameterIndices Parameter indices (aligned to
    /// [`argTypes`](paramref)) that correspond to deferred lambdas.
    /// @param expectedArities The expected delegate arity (lambda
    /// parameter count) for each entry of [`lambdaParameterIndices`](paramref).
    /// @param closedLambdaParameterTypes On success, maps each requested
    /// parameter index to the closed CLR parameter types of its delegate.
    /// @returns Whether closed parameter types were determined for every
    /// requested lambda slot.
    func TryInferDeferredLambdaParameterTypes(
        method MethodInfo?,
        argTypes IReadOnlyList[Type?]?,
        lambdaParameterIndices IReadOnlyList[int32]?,
        expectedArities IReadOnlyList[int32]?,
        @NotNullWhen(true) out closedLambdaParameterTypes Dictionary[int32, []Type]?
    ) bool -> TryInferDeferredLambdaParameterTypes(
        method,
        argTypes,
        lambdaParameterIndices,
        expectedArities,
        out closedLambdaParameterTypes,
        out _
    )

    private func IsFuncOrActionDelegateSymbol(type TypeSymbol) bool ->
    CallBindingHandleQueries.IsFuncOrActionDelegateSymbol(type)

    private func IsRuntimeReferenceVarianceCompatible(source TypeSymbol, target TypeSymbol) bool {
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) {
            return true
        }
        return Conversion.IsVarianceArgumentCompatible(
            source.StripToBareShape(),
            target.StripToBareShape(),
            allowPlatformNilCheck: true
        )
    }

    private func AreSameOpenDelegateVarianceCompatible(source TypeSymbol, target TypeSymbol) bool {
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) {
            return true
        }
        if source is DelegateTypeSymbol || target is DelegateTypeSymbol {
            return Conversion.IsVarianceArgumentCompatible(source, target, allowPlatformNilCheck: true)
        }
        return CallBindingHandleQueries.AreSameOpenDelegateVarianceCompatible(
            source,
            target,
            IsRuntimeReferenceVarianceCompatible
        )
    }

    private func DoesDelegateSatisfyConcreteDelegateConstraint(
        boundSym TypeSymbol,
        knownDelegateType TypeSymbol?,
        deferredLambdaParameterCount int32,
        deferredLambdaExplicitParameterTypes ImmutableArray[TypeSymbol?],
        resolveDeferredNaturalDelegateType(() -> TypeSymbol?)?,
        hasNonNoneLambdaParameterRefKinds bool = false
    ) bool {
        if ConversionMetadataHelpers.IsSystemDelegateBaseType(boundSym) {
            return true
        }
        if knownDelegateType != nil {
            let strippedKnown = knownDelegateType.StripToBareShape()
            if strippedKnown is not FunctionTypeSymbol knownFn {
                return AreSameOpenDelegateVarianceCompatible(strippedKnown, boundSym)
            }
            if hasNonNoneLambdaParameterRefKinds {
                return false
            }
            if !IsFuncOrActionDelegateSymbol(boundSym) ||
                !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(boundSym, out var boundFn) ||
                boundFn == nil {
                return false
            }
            if knownFn.ParameterTypes.Length != boundFn.ParameterTypes.Length {
                return false
            }
            for var k = 0; k < boundFn.ParameterTypes.Length; k++ {
                if !IsRuntimeReferenceVarianceCompatible(boundFn.ParameterTypes[k], knownFn.ParameterTypes[k]) {
                    return false
                }
            }
            let boundIsVoid = FunctionTypeSymbol.IsVoidReturn(boundFn.ReturnType)
            let knownIsVoid = FunctionTypeSymbol.IsVoidReturn(knownFn.ReturnType)
            if boundIsVoid || knownIsVoid {
                return boundIsVoid == knownIsVoid
            }
            return IsRuntimeReferenceVarianceCompatible(knownFn.ReturnType, boundFn.ReturnType)
        }
        if deferredLambdaParameterCount >= 0 {
            if hasNonNoneLambdaParameterRefKinds {
                return false
            }
            if !IsFuncOrActionDelegateSymbol(boundSym) ||
                !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(boundSym, out var boundFn) ||
                boundFn == nil {
                return false
            }
            if boundFn.ParameterTypes.Length != deferredLambdaParameterCount {
                return false
            }
            var allExplicit = deferredLambdaParameterCount == 0 ||
                (
                    !deferredLambdaExplicitParameterTypes.IsDefault &&
                        deferredLambdaExplicitParameterTypes.Length == deferredLambdaParameterCount
                )
            if !deferredLambdaExplicitParameterTypes.IsDefault {
                for var k = 0;
                    k < deferredLambdaExplicitParameterTypes.Length && k < boundFn.ParameterTypes.Length;
                    k++ {
                    if deferredLambdaExplicitParameterTypes[k] is {} explicitParam {
                        if explicitParam == TypeSymbol.Error {
                            allExplicit = false
                            continue
                        }
                        if !IsRuntimeReferenceVarianceCompatible(boundFn.ParameterTypes[k], explicitParam) {
                            return false
                        }
                    } else {
                        allExplicit = false
                    }
                }
            }
            if allExplicit && resolveDeferredNaturalDelegateType != nil {
                if resolveDeferredNaturalDelegateType()?.StripToBareShape() is FunctionTypeSymbol naturalFn {
                    let boundIsVoid = FunctionTypeSymbol.IsVoidReturn(boundFn.ReturnType)
                    let naturalIsVoid = FunctionTypeSymbol.IsVoidReturn(naturalFn.ReturnType)
                    if boundIsVoid || naturalIsVoid {
                        return boundIsVoid == naturalIsVoid
                    }
                    return IsRuntimeReferenceVarianceCompatible(naturalFn.ReturnType, boundFn.ReturnType)
                }
            }
        }
        return true
    }

    internal func CanDelegateSatisfyGenericParameterConstraints(
        tp Type,
        methodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        knownDelegateType TypeSymbol? = nil,
        deferredLambdaParameterCount int32 = -1,
        deferredLambdaExplicitParameterTypes ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        resolveDeferredNaturalDelegateType(() -> TypeSymbol?)? = nil,
        hasNonNoneLambdaParameterRefKinds bool = false
    ) bool {
        if !tp.IsGenericParameter {
            return false
        }
        try {
            if (
                tp.GenericParameterAttributes &
                (
                    GenericParameterAttributes.NotNullableValueTypeConstraint |
                    GenericParameterAttributes.DefaultConstructorConstraint
                )
            ) != GenericParameterAttributes.None {
                return false
            }
            for constraint in tp.GetGenericParameterConstraints() {
                if constraint.IsGenericParameter {
                    if constraint.DeclaringMethod != nil && !methodTypeArguments.IsDefault {
                        let pos = constraint.GenericParameterPosition
                        if pos >= 0 && pos < methodTypeArguments.Length && methodTypeArguments[pos] is {} boundSym {
                            let stripped = boundSym.StripToBareShape()
                            if stripped == TypeSymbol.Object {
                                continue
                            }
                            if stripped is FunctionTypeSymbol ||
                                stripped is DelegateTypeSymbol ||
                                MemberLookupHandleQueries.IsImportedDelegateType(stripped) {
                                if !DoesDelegateSatisfyConcreteDelegateConstraint(
                                    stripped,
                                    knownDelegateType,
                                    deferredLambdaParameterCount,
                                    deferredLambdaExplicitParameterTypes,
                                    resolveDeferredNaturalDelegateType,
                                    hasNonNoneLambdaParameterRefKinds
                                ) {
                                    return false
                                }
                                continue
                            }
                            if TypeSymbol.ContainsSameCompilationUserType(stripped) {
                                return false
                            }
                            if ConversionMetadataHelpers.IsHandleBackedType(stripped) {
                                if !CallBindingHandleQueries.IsMulticastDelegateAssignableTo(stripped) {
                                    return false
                                }
                                continue
                            }
                            if !MemberLookupHandleQueries.TryGetReflectionType(
                                stripped,
                                references: nil,
                                out var boundClr
                            ) {
                                return false
                            }
                            let conv = ClassifyImplicit(boundClr, typeof(MulticastDelegate))
                            if !(conv is ImplicitConversionKind.Identity or ImplicitConversionKind.Reference) {
                                return false
                            }
                        }
                    }
                    continue
                }
                if constraint.ContainsGenericParameters {
                    return false
                }
                let conv = ClassifyImplicit(constraint, typeof(MulticastDelegate))
                if !(conv is ImplicitConversionKind.Identity or ImplicitConversionKind.Reference) {
                    return false
                }
            }
            return true
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
    }

    func TryInferDeferredLambdaParameterTypes(
        method MethodInfo?,
        argTypes IReadOnlyList[Type?]?,
        lambdaParameterIndices IReadOnlyList[int32]?,
        expectedArities IReadOnlyList[int32]?,
        @NotNullWhen(true) out closedLambdaParameterTypes Dictionary[int32, []Type]?,
        out inferredBounds Dictionary[Type, Type]?,
        symbolicMethodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        explicitMethodTypeArguments []?Type = nil,
        expandedParamsArgTypes IReadOnlyList[Type]? = nil
    ) bool {
        closedLambdaParameterTypes = nil
        inferredBounds = nil
        if method == nil || argTypes == nil || lambdaParameterIndices == nil || expectedArities == nil {
            return false
        }
        var openMethod MethodInfo
        var parameters []ParameterInfo
        try {
            openMethod = if method.IsGenericMethodDefinition {
                method
            } else {
                (if method.IsGenericMethod { method.GetGenericMethodDefinition() } else { method })
            }
            if !openMethod.IsGenericMethodDefinition {
                return false
            }
            parameters = openMethod.GetParameters()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        if parameters.Length < argTypes.Count {
            return false
        }
        let bounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
        let collectedBounds = ClrInferenceBounds()
        var hasExplicitTypeArgs = false
        if explicitMethodTypeArguments is {} explicitArgs && explicitArgs.Length > 0 {
            hasExplicitTypeArgs = true
            try {
                let genericParams = openMethod.GetGenericArguments()
                if genericParams.Length != explicitArgs.Length {
                    return false
                }
                for var g = 0; g < genericParams.Length; g++ {
                    bounds[genericParams[g]] = explicitArgs[g]
                }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                return false
            }
        } else {
            let paramsIndex = parameters.Length - 1
            let hasParamsElem = expandedParamsArgTypes != nil &&
                paramsIndex >= 0 &&
                IsParamsArrayParameter(parameters[paramsIndex]) &&
                GetParamsElementClrType(parameters[paramsIndex].ParameterType) != nil
            for var i = 0; i < argTypes.Count; i++ {
                if hasParamsElem && i == paramsIndex {
                    continue
                }
                let arg Type? = argTypes[i]
                if arg == nil {
                    continue
                }
                try {
                    let initialBoundKind = if parameters[i].ParameterType.IsByRef &&
                        !RefCapabilities.IsReadOnlyParameterKind(RefCapabilities.GetParameterRefKind(parameters[i])) {
                        ClrInferenceBoundKind.Exact
                    } else {
                        ClrInferenceBoundKind.Lower
                    }
                    if !UnifyForInference(parameters[i].ParameterType, arg, bounds, initialBoundKind, collectedBounds) {
                        return false
                    }
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    return false
                }
            }
            if hasParamsElem && expandedParamsArgTypes != nil {
                let paramsElemType = GetParamsElementClrType(parameters[paramsIndex].ParameterType)!!
                for elemArg in expandedParamsArgTypes {
                    try {
                        if !UnifyForInference(
                            paramsElemType,
                            elemArg,
                            bounds,
                            ClrInferenceBoundKind.Lower,
                            collectedBounds
                        ) {
                            return false
                        }
                    } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                        return false
                    }
                }
            }
        }
        try {
            let genericParams = openMethod.GetGenericArguments()
            var refinableReturnParams HashSet[int32]? = nil
            if !hasExplicitTypeArgs {
                for var k = 0; k < lambdaParameterIndices.Count; k++ {
                    let paramIndex = lambdaParameterIndices[k]
                    if paramIndex < 0 || paramIndex >= parameters.Length {
                        continue
                    }
                    var delegateType = ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex])
                    if IsParamsArrayParameter(parameters[paramIndex]) &&
                        GetParamsElementClrType(delegateType) is {} paramsDelegateElem {
                        delegateType = paramsDelegateElem
                    }
                    if delegateType.IsGenericType &&
                        !delegateType.IsGenericTypeDefinition &&
                        string.Equals(
                            delegateType.GetGenericTypeDefinition().FullName,
                            "System.Linq.Expressions.Expression`1",
                            StringComparison.Ordinal
                        ) {
                        let expressionArgs = delegateType.GetGenericArguments()
                        if expressionArgs.Length == 1 {
                            delegateType = expressionArgs[0]
                        }
                    }
                    if delegateType.GetMethodSafe("Invoke") is {} invoke &&
                        invoke.ReturnType is {} returnType &&
                        !returnType.IsSameAs(typeof(Void)) {
                        refinableReturnParams ??= HashSet[int32]()
                        CollectMethodGenericParameterPositions(returnType, refinableReturnParams)
                    }
                }
            }
            let clrTypeArgs = [genericParams.Length]Type
            var constraintSymbolicArgs = symbolicMethodTypeArguments
            var symbolicBuilder []?TypeSymbol? = nil
            for var g = 0; g < genericParams.Length; g++ {
                if refinableReturnParams != nil &&
                    refinableReturnParams.Contains(genericParams[g].GenericParameterPosition) &&
                    !collectedBounds.Exact.ContainsKey(genericParams[g]) {
                    clrTypeArgs[g] = genericParams[g]
                    if !symbolicMethodTypeArguments.IsDefaultOrEmpty && g < symbolicMethodTypeArguments.Length {
                        symbolicBuilder ??= symbolicMethodTypeArguments.ToArray()
                        symbolicBuilder[g] = nil
                    }
                } else {
                    clrTypeArgs[g] = if bounds.TryGetValue(genericParams[g], out var boundType) {
                        boundType
                    } else {
                        genericParams[g]
                    }
                }
            }
            if symbolicBuilder != nil {
                constraintSymbolicArgs = ImmutableArray.Create(symbolicBuilder)
            }
            if !SatisfiesGenericConstraints(
                openMethod,
                clrTypeArgs,
                constraintSymbolicArgs,
                allowPartialUnresolvedTypeArgs: !hasExplicitTypeArgs,
                deferAnnotatedNullabilityChecks: symbolicMethodTypeArguments.IsDefault
            ) {
                return false
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        let result = Dictionary[int32, []Type]()
        for var k = 0; k < lambdaParameterIndices.Count; k++ {
            let paramIndex = lambdaParameterIndices[k]
            if paramIndex < 0 || paramIndex >= parameters.Length {
                return false
            }
            var invoke MethodInfo?
            var invokeParams []ParameterInfo
            try {
                var delegateType = ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex])
                if IsParamsArrayParameter(parameters[paramIndex]) &&
                    GetParamsElementClrType(delegateType) is {} paramsDelegateElem {
                    delegateType = paramsDelegateElem
                }
                // Issue #2375: mirror UnifyForInference's #2142 unwrap — a
                // deferred lambda slot whose delegate parameter is
                // `Expression<TDelegate>` (e.g. `HasOne<TRelated>(Expression<Func<TEntity, TRelated>>)`)
                // has no `Invoke` method of its own; unwrap to `TDelegate`
                // first so this closes the lambda's parameter types instead
                // of unconditionally bailing out for every expression-tree
                // deferred lambda parameter.
                if delegateType.IsGenericType &&
                    !delegateType.IsGenericTypeDefinition &&
                    string.Equals(
                        delegateType.GetGenericTypeDefinition().FullName,
                        "System.Linq.Expressions.Expression`1",
                        StringComparison.Ordinal
                    ) {
                    let expressionArgs = delegateType.GetGenericArguments()
                    if expressionArgs.Length != 1 {
                        return false
                    }
                    delegateType = expressionArgs[0]
                }
                invoke = delegateType.GetMethodSafe("Invoke")
                if invoke == nil {
                    return false
                }
                invokeParams = invoke.GetParameters()
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                return false
            }
            if (invokeParams.Length != expectedArities[k]) {
                return false
            }
            let closedParams = [invokeParams.Length]Type
            for var p = 0; p < invokeParams.Length; p++ {
                if !TryCloseInferredType(invokeParams[p].ParameterType, bounds, out var closedParam) ||
                    closedParam == nil {
                    return false
                }
                closedParams[p] = closedParam
            }
            result[paramIndex] = closedParams
        }
        closedLambdaParameterTypes = result
        inferredBounds = bounds
        return true
    }

    private func CollectMethodGenericParameterPositions(type Type?, positions HashSet[int32]) {
        if type == nil {
            return
        }
        try {
            if type.IsGenericParameter {
                if type.DeclaringMethod != nil {
                    positions.Add(type.GenericParameterPosition)
                }
                return
            }
            if type.HasElementType {
                CollectMethodGenericParameterPositions(type.GetElementType(), positions)
                return
            }
            if type.IsGenericType {
                for arg in type.GetGenericArguments() {
                    CollectMethodGenericParameterPositions(arg, positions)
                }
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            /* A type whose metadata is unavailable adds no parameter positions. */
        }
    }

    /// Issue #4026: the per-position genuineness flags for a call site's
    /// explicit type-argument list, or `null` when there is no
    /// list.
    /// @remarks A type argument is GENUINE when it denotes a type applicability can rank
    /// against for real. A same-compilation class, struct or enum, and an
    /// in-scope type parameter, have no reference-context CLR type: the binder
    /// closes the candidate over an erasure SURROGATE
    /// (`MemberLookup.TryProjectErasedClrType`'s imported base, or
    /// `object`) and re-emits the real symbol into the MethodSpec, so those
    /// positions must keep their erased-slot exemption. The predicate is the one
    /// the ARGUMENT side already uses to decide the same question
    /// (`ExpressionBinder.IsErasedArgumentApplicabilityMismatch`), so a
    /// nested surrogate such as `M[List[Derived]](...)` — whose CLR type is
    /// the erased `List<object>`, not null — is correctly not genuine.
    /// @param typeArgSymbols The explicit type-argument symbols in source order.
    /// @returns The flags, or `null` when no explicit list was written.
    func BuildGenuineExplicitTypeArgFlags(typeArgSymbols ImmutableArray[TypeSymbol]) IReadOnlyList[bool]? {
        if typeArgSymbols.IsDefaultOrEmpty {
            return nil
        }
        let flags = [typeArgSymbols.Length]bool
        for var i = 0; i < typeArgSymbols.Length; i++ {
            let typeArgument TypeSymbol? = typeArgSymbols[i]
            flags[i] = typeArgument != nil &&
                !TypeSymbol.ContainsSameCompilationUserType(typeArgument) &&
                !TypeSymbol.ContainsTypeParameter(typeArgument)
        }
        return flags
    }

    /// Issue #4026 (review): the source-index to parameter-position mapping the
    /// resolver itself uses for named arguments, exposed so the SYMBOLIC
    /// type-argument recovery can reorder its vector the same way
    /// (cref:TryBuildOrderedArgTypesForInference) already reorders the
    /// CLR one.
    /// @remarks Without it the two inferences disagree the moment a call names its
    /// arguments out of order: CLR inference reorders and recovers `T`,
    /// symbolic recovery zips in SOURCE order and pairs
    /// `Marked[T](int marker, Dictionary<string, T> entries)`'s map
    /// with `int`, so no symbolic `T` is recovered and the MethodSpec
    /// closes over the erasure again — the very `StackUnexpected` #4026 is
    /// about, reached through `Marked(entries: entries, marker: 0)`.
    /// Answers `false` when the call has no named argument at
    /// all (nothing to reorder) or when the names do not match this candidate.
    /// @param openMethod The candidate whose parameters the names bind against.
    /// @param argCount The number of source arguments.
    /// @param argumentNames The per-source-index names; null entries are positional.
    /// @param mapping The source-index to parameter-position mapping.
    /// @returns True when a reordering mapping was produced.
    internal func TryBuildNamedArgumentReordering(
        openMethod MethodInfo,
        argCount int32,
        argumentNames IReadOnlyList[string?]?,
        @NotNullWhen(true) out mapping []?int32
    ) bool -> TryBuildNamedArgumentReordering(openMethod, argCount, argumentNames, isExpanded: false, out mapping)

    /// Builds the source-to-parameter mapping for symbolic inference, retaining
    /// every expanded params argument as a source slot mapped to the params
    /// parameter.
    /// @param openMethod The candidate whose parameters the names bind against.
    /// @param argCount The number of source arguments.
    /// @param argumentNames The per-source-index names; null entries are positional.
    /// @param isExpanded Whether trailing scalar arguments bind to the params element.
    /// @param mapping The source-index to parameter-position mapping.
    /// @returns True when a reordering mapping was produced.
    internal func TryBuildNamedArgumentReordering(
        openMethod MethodBase?,
        argCount int32,
        argumentNames IReadOnlyList[string?]?,
        isExpanded bool,
        @NotNullWhen(true) out mapping []?int32
    ) bool {
        mapping = nil
        if openMethod == nil || argumentNames == nil || !HasAnyNamedArgument(argumentNames) {
            return false
        }
        return TryBuildNamedArgumentMapping(
            openMethod.GetParameters(),
            argCount,
            argumentNames,
            isExpanded,
            out mapping
        )
    }

    /// Issue #1833: identifies a generic candidate whose only structural
    /// mismatch is a value-type-erased type argument (a same-compilation user
    /// struct/enum, or a struct-constrained type parameter) that fails to
    /// satisfy an explicit CLR base-class constraint — e.g. a concrete
    /// non-enum struct, or a plain `[T struct]` type parameter, forwarded
    /// to `Enum.TryParse[TEnum]`'s `where TEnum : Enum` bound. This
    /// distinguishes that specific "binds through overload resolution but only
    /// fails CLR verification" hole from every other reason a candidate can be
    /// inapplicable (arity mismatch, wrong argument types, an unconstrained type
    /// parameter, ...), which must keep surfacing the generic "cannot find
    /// function" diagnostic exactly as it did before `#1833`.
    /// @param openMethod The open generic method definition considered as a candidate.
    /// @param typeArgs The CLR type arguments (with user value types erased).
    /// @param typeArgSymbols The recovered symbolic type-argument vector.
    /// @param typeParameterName On success, the violated type parameter's name.
    /// @param typeArgument On success, the offending type-argument symbol.
    /// @param constraintDescription On success, a human-readable description of the violated constraint.
    /// @returns `true` when a base-constraint violation of this specific shape was found.
    internal func TryDescribeValueTypeBaseConstraintViolation(
        openMethod MethodInfo?,
        typeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out typeParameterName string?,
        @NotNullWhen(true) out typeArgument TypeSymbol?,
        @NotNullWhen(true) out constraintDescription string?
    ) bool {
        typeParameterName = nil
        typeArgument = nil
        constraintDescription = nil
        if openMethod == nil || typeArgs == nil || typeArgSymbols.IsDefaultOrEmpty {
            return false
        }
        var typeParams []Type
        try {
            typeParams = openMethod.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        if typeParams.Length != typeArgs.Length || typeParams.Length != typeArgSymbols.Length {
            return false
        }
        for var i = 0; i < typeParams.Length; i++ {
            let arg Type? = typeArgs[i]
            if arg == nil || arg.IsGenericParameter || !IsValueTypeErasedSymbol(typeArgSymbols[i]) {
                continue
            }
            let param = typeParams[i]
            var typeConstraints []Type
            try {
                typeConstraints = param.GetGenericParameterConstraints()
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                continue
            }
            for constraint in typeConstraints {
                if constraint == nil ||
                    constraint.IsInterface ||
                    constraint.IsGenericParameter ||
                    constraint.ContainsGenericParameters {
                    continue
                }
                if !ValueTypeErasedSymbolSatisfiesBaseConstraint(typeArgSymbols[i], constraint) {
                    typeParameterName = param.Name
                    typeArgument = typeArgSymbols[i]
                    constraintDescription = constraint.FullName ?? constraint.Name
                    return true
                }
            }
        }
        return false
    }

    /// Issue #4032: the generic TYPE mirror of
    /// (cref:SatisfiesGenericConstraints(MethodInfo, Type[], ImmutableArray{TypeSymbol?})).
    /// @remarks (cref:Type.MakeGenericType(Type[])) validates constraints when
    /// the definition is a live runtime type, and does NOT when it comes from
    /// a (cref:System.Reflection.MetadataLoadContext) — which is where
    /// every `/reference` assembly lives. So a base clause such as
    /// `class Bad : Handler[string]` over
    /// `Handler<TOptions> where TOptions : SchemeOptions` was
    /// closed with no complaint, and the emitted `extends` row threw
    /// `TypeLoadException: GenericArguments[0], 'System.String', …
    /// violates the constraint of type parameter 'TOptions'` at run time.
    /// Same defect, same remedy, one type parameter over.
    /// @param openDefinition The open generic type definition.
    /// @param typeArgs The candidate type arguments in declaration order.
    /// @param typeArgSymbols The symbolic type-argument vector, which lets the checks see through
    /// the `object` erasure of same-compilation user types.
    /// @param failedIndex The position that failed, or `-1`.
    /// @param failedConstraint The type-bound constraint that failed, or `null` when a
    /// special (`class` / `struct` / `new()`) constraint did.
    /// @returns `true` when every constraint is satisfied.
    internal func SatisfiesGenericTypeConstraints(
        openDefinition Type?,
        typeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        out failedIndex int32,
        out failedConstraint Type?
    ) bool {
        failedIndex = -1
        failedConstraint = nil
        if openDefinition == nil || typeArgs == nil {
            return true
        }
        var typeParams []Type
        try {
            typeParams = openDefinition.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        return SatisfiesDeclaredConstraints(typeParams, typeArgs, typeArgSymbols, out failedIndex, out failedConstraint)
    }

    /// Issue #4037: for an OPEN instantiation of a generic type definition —
    /// one whose type argument at [`index`](paramref) is the enclosing
    /// declaration's OWN type parameter, as in
    /// `class Unforwarded[T] : Handler[T]` — decides whether that type
    /// parameter's constraint set IMPLIES the constraint the definition
    /// declares at that position.
    /// @remarks This is a different question from
    /// (cref:SatisfiesGenericTypeConstraints), which asks "does this
    /// ARGUMENT satisfy the bound" and can only answer for a closed
    /// instantiation. Here there is no argument to test: `T` stands for
    /// every type its own bounds admit, so the instantiation is valid exactly
    /// when `T`'s bounds are at least as strong as the definition's.
    /// Measured against `csc`, which reports `CS0314` for this shape
    /// at a base clause, a field type, a local type, an interface list entry
    /// and a return type alike.
    ///
    /// <b>A DEPENDENT bound is deliberately not asked.</b> When the
    /// definition's constraint at this position mentions another of the
    /// definition's own type parameters (`Coupled<T, U> where U :
    /// IList<T>`), answering it requires substituting the whole
    /// symbolic vector, which is the repair #4031 had to make for a sibling
    /// parameter and is the exact shape a placeholder answer gets wrong. Such
    /// a position reports satisfied, so the rule only ever ADDS rejections it
    /// can prove.
    /// @param openDefinition The open generic type definition.
    /// @param index The type-argument position to ask about.
    /// @param argument The type parameter written at that position.
    /// @param failedConstraint The type-bound constraint that is not forwarded, or
    /// `null` when a special (`class` / `struct` /
    /// `new()`) constraint is not, or when nothing failed.
    /// @param declaredParameterName The definition's own name for the parameter at [`index`](paramref)
    /// (e.g. `TOptions`), when a constraint failed.
    /// @returns `true` when the constraint set is forwarded.
    internal func TypeParameterForwardsDeclaredConstraints(
        openDefinition Type?,
        index int32,
        argument TypeParameterSymbol?,
        out failedConstraint Type?,
        out declaredParameterName string?
    ) bool {
        failedConstraint = nil
        declaredParameterName = nil
        if openDefinition == nil || argument == nil || index < 0 {
            return true
        }
        var declaredParameter Type
        var attrs GenericParameterAttributes
        var siblings []Type
        try {
            siblings = openDefinition.GetGenericArguments()
            if index >= siblings.Length {
                return true
            }
            declaredParameter = siblings[index]
            attrs = declaredParameter.GenericParameterAttributes
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            // An unreadable generic parameter cannot be proven satisfied (#5176).
            return false
        }
        declaredParameterName = declaredParameter.Name
        let special = attrs & GenericParameterAttributes.SpecialConstraintMask
        if (special & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 &&
            !argument.HasValueTypeConstraint &&
            !argument.HasUnmanagedConstraint {
            return false
        }
        if HasDeclaredUnmanagedConstraint(declaredParameter) &&
            !GSharp.Core.CodeAnalysis.Binding.Binder.IsUnmanagedTypeForConstraint(argument) {
            return false
        }
        let parameterNullability = GetDeclaredGenericParameterNullability(declaredParameter)
        if (special & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
            if !argument.HasReferenceTypeConstraint && !TypeParameterHasClassBound(argument) {
                return false
            }
            if parameterNullability == ReferenceNullabilityKind.NotNull &&
                !GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesNotNullConstraint(argument) {
                return false
            }
        } else if HasDeclaredNotNullConstraint(declaredParameter) &&
            !IsMapReferenceKeyView(declaredParameter, argument) &&
            !GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesNotNullConstraint(argument) {
            return false
        }
        if (special & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
            (special & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 &&
            !argument.HasDefaultConstructorConstraint &&
            !argument.HasValueTypeConstraint &&
            !argument.HasUnmanagedConstraint {
            return false
        }
        var typeConstraints []Type
        try {
            typeConstraints = declaredParameter.GetGenericParameterConstraints()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            // Checked after special flags (#6023): an unreadable type bound fails closed (#5176).
            failedConstraint = declaredParameter
            return false
        }
        for var c = 0; c < typeConstraints.Length; c++ {
            let constraint = typeConstraints[c]
            if constraint == nil {
                continue
            }
            var dependent bool
            try {
                // A bound that mentions any type parameter — the definition's
                // own, most commonly — is the #4031 shape. Skip it.
                dependent = constraint.IsGenericParameter || constraint.ContainsGenericParameters
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                failedConstraint = declaredParameter
                return false
            }
            if dependent {
                continue
            }
            if constraint.IsGenericType {
                let metadataFailureMark = ClrNullability.MarkMetadataReadFailures()
                if TryEvaluateGenericConstraintSymbolically(
                    declaredParameter,
                    c,
                    constraint,
                    siblings,
                    Array.Empty[Type](),
                    default(ImmutableArray[TypeSymbol?]),
                    argument,
                    out var symbolicSatisfied
                ) {
                    if symbolicSatisfied &&
                        SatisfiesAnnotatedClrTypeConstraint(
                            declaredParameter,
                            c,
                            constraint,
                            siblings,
                            Array.Empty[Type](),
                            default(ImmutableArray[TypeSymbol?]),
                            argument
                        ) {
                        continue
                    }
                    failedConstraint = constraint
                    return false
                }
                if ClrNullability.MetadataReadFailedSince(metadataFailureMark) {
                    failedConstraint = constraint
                    return false
                }
            }
            if TypeParameterSatisfiesClrBound(argument, constraint) &&
                SatisfiesAnnotatedClrTypeConstraint(
                    declaredParameter,
                    c,
                    constraint,
                    siblings,
                    Array.Empty[Type](),
                    default(ImmutableArray[TypeSymbol?]),
                    argument
                ) {
                continue
            }
            failedConstraint = constraint
            return false
        }
        return true
    }

    // Issue #4400: classifies an argument against a candidate's resolved CLR
    // parameter. Identical to ClassifyImplicit, except that an untyped
    // `default` is applicable to an `in` (readonly by-ref) slot, as in C# (it is
    // materialized at the pointee and passed through a readonly temp). A
    // `ref`/`out` slot still rejects it, so an `M(int)` / `M(ref int)` overload
    // set keeps selecting `M(int)` for `M(default)`.
    private func ClassifyArgumentAtParameter(
        parameter ParameterInfo,
        target Type,
        source Type?,
        supplementaryInterfaceCheck((Type, Type) -> bool)?
    ) ImplicitConversionKind -> if (
        object.ReferenceEquals(source, DefaultLiteralArgumentType) ||
            object.ReferenceEquals(source, NeverArgumentType) ||
            object.ReferenceEquals(source, DeferredBranchyArgumentType)
    ) &&
        target.IsByRef &&
        RefCapabilities.IsReadOnlyParameterKind(RefCapabilities.GetParameterRefKind(parameter)) {
        ImplicitConversionKind.Identity
    } else {
        ClassifyImplicit(target, source, supplementaryInterfaceCheck)
    }

    /// Issue #4037: whether a type parameter's own bounds prove it is a
    /// reference type — either an explicit `class` constraint or a
    /// class-typed bound, both of which imply it in every instantiation.
    /// @param argument The type parameter.
    /// @returns `true` when the parameter is provably a reference type.
    private func TypeParameterHasClassBound(argument TypeParameterSymbol) bool {
        // The depth bound terminates a cycle in a chain of forwarded bounds.
        var current TypeSymbol? = argument.ClassConstraint
        for var depth = 0; current != nil && depth < ForwardedBoundChainLimit; depth++ {
            switch current {
                case nested is TypeParameterSymbol {
                    if nested.HasReferenceTypeConstraint {
                        return true
                    }
                    current = nested.ClassConstraint
                    continue
                }
                case structSymbol is StructSymbol when structSymbol.IsClass == true {
                    return true
                }
                default {
                    if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                        nullableUnderlying is StructSymbol{IsClass: true} {
                        return true
                    }
                    return ConversionMetadataHelpers.IsClassType(current) &&
                        !ConversionMetadataHelpers.IsValueType(current)
                }
            }
        }
        return false
    }

    /// Issue #4037: whether a type parameter's own bounds imply the CLR bound
    /// [`constraint`](paramref) — an interface bound through
    /// (cref:TypeParameterSatisfiesClrInterfaceBound), a base-class
    /// bound through (cref:TypeParameterSatisfiesClrClassBound). Both
    /// walk the class bound of every parameter this one stands for
    /// (issue #4084), which may end in an imported CLR class or a
    /// same-compilation user class.
    /// @remarks Issue #4083: the two halves are separate methods because the generic
    /// METHOD path calls the class half DIRECTLY, without this method's
    /// `object`/`ValueType` early-out — see that method's remarks
    /// for why accepting `System.ValueType` there would be a false accept.
    /// @param argument The type parameter written as the type argument.
    /// @param constraint The CLR bound the definition declares.
    /// @returns `true` when the bound is forwarded.
    private func TypeParameterSatisfiesClrBound(argument TypeParameterSymbol, constraint Type) bool {
        try {
            if constraint.IsSameAs(typeof(object)) || constraint.IsSameAs(typeof(ValueType)) {
                return true
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
        return if constraint.IsInterface {
            TypeParameterSatisfiesClrInterfaceBound(argument, constraint)
        } else {
            TypeParameterSatisfiesClrClassBound(argument, constraint)
        }
    }

    /// Issue #4037 / issue #4083: whether a type parameter's own bounds imply
    /// the imported BASE-CLASS bound [`constraint`](paramref), by walking
    /// the class bound of every parameter it stands for.
    /// @remarks Extracted from (cref:TypeParameterSatisfiesClrBound) by
    /// issue #4083 so the generic-METHOD path can call it too. It is the exact
    /// base-class analogue of what #4070 did for the interface half:
    /// `Probes.NeedsScheme[T]()` inside `func callIt[T SchemeOptions]()`
    /// reported `GS0159 Cannot find function` because the candidate was
    /// silently FILTERED out, while `class Fwd[T SchemeOptions] :
    /// SchemeConstrained[T]` bound. `csc` accepts both.
    ///
    /// Called WITHOUT (cref:TypeParameterSatisfiesClrBound)'s
    /// `object`/`ValueType` early-out, which is why it is a separate
    /// method rather than a call to its parent: on the method path a
    /// `System.ValueType` bound is the metadata shadow of
    /// `where T : struct`, and that is settled by the special-constraint
    /// arms before this loop is reached — accepting it here on a
    /// reference-constrained parameter would be a false ACCEPT the CLR then
    /// refuses.
    ///
    /// Issue #4084: the chain is
    /// (cref:Binder.EnumerateForwardedParameterChain), which follows
    /// `TypeParameterBound` as well as a type-parameter-valued
    /// `ClassConstraint`, so `[U SchemeOptions, T U]` forwards
    /// `U`'s bound onto `T`. It terminates on a visited set rather
    /// than a depth limit.
    /// @param argument The type parameter written as the type argument.
    /// @param constraint The imported base-class bound the definition declares.
    /// @returns `true` when the base-class bound is forwarded.
    private func TypeParameterSatisfiesClrClassBound(argument TypeParameterSymbol, constraint Type) bool {
        for parameter in GSharp.Core.CodeAnalysis.Binding.Binder.EnumerateForwardedParameterChain(argument) {
            if ClassBoundReachesImportedType(parameter.ClassConstraint, constraint) {
                return true
            }
            let unwrappedClass = if parameter.ClassConstraint is {} cc &&
                cc.TryGetStatedNullableUnderlying(out var nullableClassUnderlying) {
                nullableClassUnderlying
            } else {
                parameter.ClassConstraint
            }
            if unwrappedClass is StructSymbol userClass &&
                UserReferenceTypeErasedSymbolSatisfiesBaseConstraint(
                    userClass,
                    constraint,
                    requireExactGenericCandidate: true
                ) {
                return true
            }
        }
        return false
    }

    /// Issues #4037/#4083/#4084: whether a NON-parameter class bound has a CLR
    /// representation that is name-assignable to [`constraint`](paramref).
    /// A type-parameter-valued bound answers `false` here — the
    /// caller's chain already visits it in its own right.
    /// @param bound The class bound, if any.
    /// @param constraint The CLR bound the definition declares.
    /// @returns `true` when the bound reaches the constraint.
    private func ClassBoundReachesImportedType(bound TypeSymbol?, constraint Type) bool {
        if bound == nil || bound is TypeParameterSymbol || !CanCompareCandidateSymbolOnClrType(bound, constraint) {
            return false
        }
        return CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(bound, constraint)
    }

    /// Issue #4037 (review) / issue #4070: whether a type parameter's own
    /// bounds imply the imported INTERFACE bound [`constraint`](paramref)
    /// — either directly, through one of its own interface bounds, or through
    /// its class-constraint chain, because a class bound proves every interface
    /// that class implements.
    /// @remarks Extracted from (cref:TypeParameterSatisfiesClrBound) so the
    /// SAME walk answers the question on both paths that ask it. #4070
    /// enumerated them: the generic-TYPE construction path
    /// ((cref:TypeParameterSatisfiesClrBound), #4037's `GS0580`)
    /// walked the class chain; the generic-METHOD path
    /// (`SatisfiesDeclaredConstraints`' #2617 arm, since #750/ADR-0088)
    /// did not, so `Probes.NeedsDisposable[T]()` inside
    /// `func callIt[T DisposableBase]()` reported `GS0159 Cannot find
    /// function` while `class Forwarded[T DisposableBase] :
    /// DisposableConstrained[T]` bound. `csc` accepts both (measured).
    /// The leaf `ErasedSymbolSatisfiesInterfaceConstraint` is deliberately
    /// left byte-identical — its type-parameter arm reads only interface
    /// bounds, and it has other callers that must keep that meaning.
    ///
    /// Issue #4084 CLOSED the dependent-bound gap this once declined:
    /// the walk read only `ClassConstraint`, so
    /// `[TBase DisposableBase, TDerived TBase]` did not forward
    /// `TBase`'s `IDisposable` onto `TDerived` — `GS0159`
    /// at a generic method, `GS0580` at a generic type, two different
    /// wrong answers to one question `csc` answers yes. The chain is now
    /// (cref:Binder.EnumerateForwardedParameterChain), #4067's existing
    /// symbol walk, which follows
    /// (cref:TypeParameterSymbol.TypeParameterBound) as well and
    /// terminates on a visited set rather than a depth limit — so one chain
    /// serves both paths and the base-class sibling
    /// ((cref:TypeParameterSatisfiesClrClassBound)) alike.
    ///
    /// The METHOD-path caller additionally guards on the UNSUBSTITUTED
    /// constraint mentioning no type parameter, which is the same skip the
    /// generic-TYPE path applies (#4031/#4041) — a self-referential bound such
    /// as `where T : IEquatable<T>` cannot be answered on the erased
    /// vector. See that call site for the measurement.
    /// @param argument The type parameter written as the type argument.
    /// @param constraint The imported interface bound the definition declares.
    /// @returns `true` when the interface bound is forwarded.
    private func TypeParameterSatisfiesClrInterfaceBound(argument TypeParameterSymbol, constraint Type) bool {
        // Issue #4084: the chain is every parameter this one PROVABLY stands
        // for — through a dependent bound (`[TBase DisposableBase, TDerived
        // TBase]`) as well as through a type-parameter-valued class
        // constraint. The former was the gap: both askers read only
        // `ClassConstraint`, so `TDerived` did not forward `TBase`'s
        // `IDisposable` and the two paths gave DIFFERENT wrong answers for
        // the same program — `GS0159` at a generic method, `GS0580` at a
        // generic type. `csc` accepts both, because
        // `TDerived : TBase : DisposableBase : IDisposable` holds in every
        // instantiation.
        for parameter in GSharp.Core.CodeAnalysis.Binding.Binder.EnumerateForwardedParameterChain(argument) {
            if ErasedSymbolSatisfiesInterfaceConstraint(parameter, constraint, requireExactGenericCandidate: true) {
                return true
            }
            // Issue #4037 (review): a CLASS bound implies every interface that
            // class implements — `[T DisposableOptions]` forwards
            // `where T : IDisposable` when `DisposableOptions : IDisposable`,
            // and `csc` accepts exactly that (measured; the first version of
            // this rule reported GS0580 on it, which is a FALSE rejection of
            // valid code). `ErasedSymbolSatisfiesInterfaceConstraint`'s
            // type-parameter arm reads only the interface bounds, so the class
            // bound has to be walked here.
            if ClassBoundReachesImportedType(parameter.ClassConstraint, constraint) {
                return true
            }
            // A same-compilation class bound: its own interface list and
            // imported base chain answer this.
            let unwrappedClass = if parameter.ClassConstraint is {} cc &&
                cc.TryGetStatedNullableUnderlying(out var nullableClassUnderlying) {
                nullableClassUnderlying
            } else {
                parameter.ClassConstraint
            }
            if unwrappedClass is StructSymbol userClassBound &&
                ErasedSymbolSatisfiesInterfaceConstraint(
                    userClassBound,
                    constraint,
                    requireExactGenericCandidate: true
                ) {
                return true
            }
        }
        return false
    }

    private func TryInferMethodGroupArgument(
        delegateType Type,
        argumentIndex int32,
        bounds Dictionary[Type, Type],
        collectedBounds ClrInferenceBounds,
        methodGroupInference(int32, IReadOnlyList[Type]) -> (Parameters[]Type, Return Type)?
    ) bool {
        if !ClrLoadContext.TryGetDelegateSignature(delegateType, out var delegateParameters, out var delegateReturn) {
            return false
        }
        let closedInputs = [delegateParameters.Length]Type
        for var i = 0; i < delegateParameters.Length; i++ {
            if !TryCloseInferredType(delegateParameters[i], bounds, out var closedInput) || closedInput == nil {
                return false
            }
            closedInputs[i] = closedInput
        }
        let signature = methodGroupInference(argumentIndex, closedInputs) ??
            methodGroupInference(argumentIndex, delegateParameters)
        if !(signature != nil) || signature.Parameters.Length != delegateParameters.Length || signature.Return == nil {
            return false
        }
        // Issue #1531: void supplies no output bound for a value-returning
        // delegate. In particular, it cannot become a generic type argument.
        if string.Equals(signature.Return.FullName, "System.Void", StringComparison.Ordinal) &&
            !string.Equals(delegateReturn.FullName, "System.Void", StringComparison.Ordinal) &&
            delegateReturn.ContainsGenericParameters {
            return false
        }
        // Method-group input types select and validate the candidate; only its
        // return type contributes output-inference bounds.
        for var i = 0; i < closedInputs.Length; i++ {
            if ClassifyImplicit(signature.Parameters[i], closedInputs[i]) == ImplicitConversionKind.None {
                return false
            }
        }
        let inferred = Dictionary[Type, Type](bounds, GenericParameterIdentityComparer.Instance)
        let inferredCollectedBounds = collectedBounds.Clone()
        if !TryInferMethodGroupReturn(delegateReturn, signature.Return, inferred, inferredCollectedBounds) {
            return false
        }
        bounds.Clear()
        for pair in inferred {
            bounds.Add(pair.Key, pair.Value)
        }
        collectedBounds.CopyFrom(inferredCollectedBounds)
        return true
    }

    private func TryInferSingleCandidateMethodGroupArgument(
        delegateType Type,
        argumentIndex int32,
        bounds Dictionary[Type, Type],
        collectedBounds ClrInferenceBounds,
        methodGroupInference(int32, IReadOnlyList[Type]) -> (Parameters[]Type, Return Type)?
    ) bool {
        if !ClrLoadContext.TryGetDelegateSignature(delegateType, out var delegateParameters, out var delegateReturn) {
            return false
        }
        let closedInputs = [delegateParameters.Length]Type?
        var hasOpenInput = false
        for var i = 0; i < delegateParameters.Length; i++ {
            if !TryCloseInferredType(delegateParameters[i], bounds, &closedInputs[i]) || closedInputs[i] == nil {
                hasOpenInput = true
            }
        }
        if !hasOpenInput {
            return false
        }
        // Issue #3766: preserve single-candidate input inference only for
        // delegate inputs that could not be fixed from other arguments.
        let signature = methodGroupInference(argumentIndex, delegateParameters)
        if !(signature != nil) || signature.Parameters.Length != delegateParameters.Length || signature.Return == nil {
            return false
        }
        let inferred = Dictionary[Type, Type](bounds, GenericParameterIdentityComparer.Instance)
        let inferredCollectedBounds = collectedBounds.Clone()
        for var i = 0; i < delegateParameters.Length; i++ {
            if closedInputs[i] is {} closedInput {
                if ClassifyImplicit(signature.Parameters[i], closedInput) == ImplicitConversionKind.None {
                    return false
                }
                continue
            }
            if !UnifyForInference(
                delegateParameters[i],
                signature.Parameters[i],
                inferred,
                ClrInferenceBoundKind.Lower,
                inferredCollectedBounds
            ) {
                return false
            }
        }
        let outputBounds = Dictionary[Type, Type](inferred, GenericParameterIdentityComparer.Instance)
        let outputCollectedBounds = inferredCollectedBounds.Clone()
        if !TryInferMethodGroupReturn(delegateReturn, signature.Return, outputBounds, outputCollectedBounds) {
            return false
        }
        bounds.Clear()
        for pair in outputBounds {
            bounds.Add(pair.Key, pair.Value)
        }
        collectedBounds.CopyFrom(outputCollectedBounds)
        return true
    }

    private func TryInferMethodGroupReturn(
        delegateReturn Type,
        methodReturn Type,
        inferred Dictionary[Type, Type],
        collectedBounds ClrInferenceBounds
    ) bool {
        if string.Equals(methodReturn.FullName, "System.Void", StringComparison.Ordinal) &&
            !string.Equals(delegateReturn.FullName, "System.Void", StringComparison.Ordinal) &&
            delegateReturn.ContainsGenericParameters {
            return false
        }
        let returnBounds = Dictionary[Type, Type](inferred, GenericParameterIdentityComparer.Instance)
        let returnCollectedBounds = collectedBounds.Clone()
        if UnifyForInference(
            delegateReturn,
            methodReturn,
            returnBounds,
            ClrInferenceBoundKind.Lower,
            returnCollectedBounds
        ) {
            inferred.Clear()
            for pair in returnBounds {
                inferred.Add(pair.Key, pair.Value)
            }
            collectedBounds.CopyFrom(returnCollectedBounds)
            return true
        }
        return TryCloseInferredType(delegateReturn, inferred, out var closedReturn) &&
            closedReturn != nil &&
            IsVariantAssignable(target: closedReturn, source: methodReturn)
    }

    private func IsSafeArrayInterfaceVariance(target Type, source Type) bool {
        if !source.IsArray ||
            source.GetArrayRank() != 1 ||
            !target.IsInterface ||
            !target.IsGenericType ||
            target.IsGenericTypeDefinition {
            return false
        }
        var definition Type
        var targetArguments []Type
        try {
            definition = target.GetGenericTypeDefinition()
            targetArguments = target.GetGenericArguments()
        } catch (NotSupportedException) {
            return false
        }
        let parameters = definition.GetGenericArguments()
        if parameters.Length != 1 ||
            targetArguments.Length != 1 ||
            (
                parameters[0].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            ) != GenericParameterAttributes.Covariant {
            return false
        }
        var sourceArgument Type? = nil
        for implemented in ClrTypeUtilities.SafeGetInterfaces(source) {
            if implemented.IsGenericType &&
                string.Equals(
                    implemented.GetGenericTypeDefinition().FullName,
                    definition.FullName,
                    StringComparison.Ordinal
                ) {
                sourceArgument = implemented.GetGenericArguments()[0]
                break
            }
        }
        if sourceArgument == nil {
            let definitionName = definition.FullName
            if !string.Equals(definitionName, typeof(IEnumerable[_]).FullName, StringComparison.Ordinal) &&
                !string.Equals(definitionName, typeof(IReadOnlyList[_]).FullName, StringComparison.Ordinal) &&
                !string.Equals(definitionName, typeof(IReadOnlyCollection[_]).FullName, StringComparison.Ordinal) {
                return false
            }
            sourceArgument = source.GetElementType()
        }
        if !IsClrVarianceReferenceType(sourceArgument) || !IsClrVarianceReferenceType(targetArguments[0]) {
            return false
        }
        return Conversion.ClassifyNonStructural(
            TypeSymbol.FromClrTypeWithoutNullability(sourceArgument, NullabilityFreeReason.IdentityComparison),
            TypeSymbol.FromClrTypeWithoutNullability(targetArguments[0], NullabilityFreeReason.IdentityComparison)
        ) is {Exists: true, IsImplicit: true}
    }

    /// Issue #3501: declaration-site variance for a general (non-array)
    /// reference source against a constructed generic interface target.
    /// Succeeds when the source (or one of its implemented interfaces) closes
    /// the target's open definition with per-slot variance-compatible
    /// arguments: identity for invariant slots, an implicit reference
    /// conversion source→target for `out` slots, and target→source for `in`
    /// slots — the ECMA-335 II.9.7 rule `ImplementsInterfaceByName` cannot
    /// express because it requires exact closed-argument identity.
    private func IsVariantGenericInterfaceConversion(target Type, source Type) bool {
        // Issue #3501: a VALUE-TYPE source is allowed — struct→variant-interface
        // is C#'s boxing conversion composed with variance
        // (`ImmutableArray<IMethodSymbol>` → `IEnumerable<ISymbol>`); the
        // emitter's struct→interface arm boxes and the boxed reference is
        // runtime-assignment-compatible with the variant interface.
        if source.IsArray || source.IsGenericParameter || !target.IsGenericType || target.IsGenericTypeDefinition {
            return false
        }
        var definition Type
        var targetArguments []Type
        var parameters []Type
        try {
            definition = target.GetGenericTypeDefinition()
            targetArguments = target.GetGenericArguments()
            parameters = definition.GetGenericArguments()
        } catch (NotSupportedException) {
            return false
        }
        if parameters.Length != targetArguments.Length {
            return false
        }
        var hasVariantSlot = false
        for parameter in parameters {
            if (
                parameter.GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            ) != GenericParameterAttributes.None {
                hasVariantSlot = true
                break
            }
        }
        if !hasVariantSlot {
            return false
        }
        for candidate in ClrTypeUtilities.EnumerateSelfAndInterfaces(source, false) {
            var candidateDefinition Type
            var candidateArguments []Type
            try {
                if !candidate.IsGenericType || candidate.IsGenericTypeDefinition {
                    continue
                }
                candidateDefinition = candidate.GetGenericTypeDefinition()
                candidateArguments = candidate.GetGenericArguments()
            } catch (NotSupportedException) {
                continue
            }
            if !ClrTypeUtilities.AreSame(candidateDefinition, definition) ||
                candidateArguments.Length != targetArguments.Length {
                continue
            }
            if AreVarianceCompatibleArguments(parameters, candidateArguments, targetArguments) {
                return true
            }
        }
        return false
    }

    private func AreVarianceCompatibleArguments(
        parameters []Type,
        sourceArguments []Type,
        targetArguments []Type
    ) bool {
        for var i = 0; i < parameters.Length; i++ {
            let sourceArgument = sourceArguments[i]
            let targetArgument = targetArguments[i]
            if ClrTypeUtilities.AreSame(sourceArgument, targetArgument) {
                continue
            }
            let variance = parameters[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            var compatible bool
            switch variance {
                case GenericParameterAttributes.Covariant {
                    let sourceSymbol = TypeSymbol.FromClrTypeWithoutNullability(
                        sourceArgument,
                        NullabilityFreeReason.IdentityComparison
                    )
                    let targetSymbol = TypeSymbol.FromClrTypeWithoutNullability(
                        targetArgument,
                        NullabilityFreeReason.IdentityComparison
                    )
                    compatible = IsClrVarianceReferenceType(sourceArgument) &&
                        IsClrVarianceReferenceType(targetArgument) &&
                        (
                            Conversion.ClassifyNonStructural(sourceSymbol, targetSymbol) is {
                                Exists: true,
                                IsImplicit: true
                            } ||
                                Conversion.IsVarianceArgumentCompatible(
                                    sourceSymbol,
                                    targetSymbol,
                                    allowPlatformNilCheck: true
                                )
                        )
                }
                case GenericParameterAttributes.Contravariant {
                    let sourceSymbol = TypeSymbol.FromClrTypeWithoutNullability(
                        sourceArgument,
                        NullabilityFreeReason.IdentityComparison
                    )
                    let targetSymbol = TypeSymbol.FromClrTypeWithoutNullability(
                        targetArgument,
                        NullabilityFreeReason.IdentityComparison
                    )
                    compatible = IsClrVarianceReferenceType(sourceArgument) &&
                        IsClrVarianceReferenceType(targetArgument) &&
                        (
                            Conversion.ClassifyNonStructural(targetSymbol, sourceSymbol) is {
                                Exists: true,
                                IsImplicit: true
                            } ||
                                Conversion.IsVarianceArgumentCompatible(
                                    targetSymbol,
                                    sourceSymbol,
                                    allowPlatformNilCheck: true
                                )
                        )
                }
                default {
                    compatible = false
                }
            }
            if !compatible {
                return false
            }
        }
        return true
    }

    private func IsClrVarianceReferenceType(type Type?) bool ->
    ClrTypeUtilities.IsReferenceTypeForVariance(type)

    /// Substitutes inferred method-type-parameter [`bounds`](paramref) into
    /// [`type`](paramref), succeeding only when the result is fully closed
    /// (contains no remaining generic parameters). Used by
    /// (cref:TryInferDeferredLambdaParameterTypes) to close a delegate's
    /// parameter types while leaving an un-inferred return type unresolved.
    private func TryCloseInferredType(
        type Type?,
        bounds IReadOnlyDictionary[Type, Type],
        @NotNullWhen(true) out closed Type?
    ) bool {
        closed = nil
        if type == nil {
            return false
        }
        try {
            if type.IsGenericParameter {
                if !bounds.TryGetValue(type, out var bound) ||
                    bound == nil ||
                    bound.IsGenericParameter ||
                    bound.ContainsGenericParameters {
                    return false
                }
                closed = bound
                return true
            }
            if !type.ContainsGenericParameters {
                closed = type
                return true
            }
            if type.IsByRef {
                return TryCloseInferredType(type.GetElementType(), bounds, out closed)
            }
            if type.IsPointer {
                if !TryCloseInferredType(type.GetElementType(), bounds, out var elem) {
                    return false
                }
                closed = elem.MakePointerType()
                return true
            }
            if type.IsArray {
                if !TryCloseInferredType(type.GetElementType(), bounds, out var elem) {
                    return false
                }
                closed = elem.MakeArrayType()
                return true
            }
            if type.IsGenericType {
                let def = type.GetGenericTypeDefinition()
                let args = type.GetGenericArguments()
                let closedArgs = [args.Length]Type
                for var i = 0; i < args.Length; i++ {
                    if !TryCloseInferredType(args[i], bounds, out var closedArg) || closedArg == nil {
                        return false
                    }
                    closedArgs[i] = closedArg
                }
                closed = def.MakeGenericType(closedArgs)
                return true
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) ||
            ex is ArgumentException ||
            ex is InvalidOperationException {
            return false
        }
        return false
    }

    /// Determines whether an exception thrown while reflecting over a candidate's
    /// signature is a metadata/assembly load failure (issue #321, generalized in
    /// issue #338). Delegates to the single shared predicate in
    /// (cref:ClrTypeUtilities.IsMetadataLoadFailure(Exception)) so every
    /// CLR member enumeration site classifies load failures identically.
    /// @param ex The exception observed while evaluating a candidate.
    /// @returns Whether the exception represents a tolerable load failure.
    private func IsMetadataLoadFailure(ex Exception) bool -> ClrTypeUtilities.IsMetadataLoadFailure(ex)

    /// Issue #889: determines whether [`source`](paramref) is a delegate
    /// type that returns a value (e.g. `Func<...>`) whose parameter
    /// list matches a void-returning delegate [`target`](paramref) (e.g.
    /// `System.Action` / `Action<...>`). Parameter and return
    /// types are compared by name to remain safe across reflection contexts
    /// (the target may be loaded through a `MetadataLoadContext` while the
    /// literal's natural `Func<...>` is a live-runtime type), and
    /// both signatures are read through (cref:ClrLoadContext.TryGetDelegateSignature)
    /// so a constructed delegate whose `Invoke` is unreachable across
    /// those contexts still decomposes (issue #3681).
    /// @param target The candidate void-returning delegate parameter type.
    /// @param source The argument's natural delegate type.
    /// @returns `true` when the discard conversion applies.
    private func IsValueReturningDelegateToVoidDelegate(target Type, source Type) bool {
        if !ClrTypeUtilities.IsDelegateType(target) || !ClrTypeUtilities.IsDelegateType(source) {
            return false
        }
        // Issue #3681: read both signatures through TryGetDelegateSignature
        // rather than reflecting `Invoke` directly. A lambda's natural
        // `Func<...>` is built by closing the live `System.Func`n` over the
        // bound argument types; whenever any of those came from the reference
        // load context (every non-primitive imported type — `MemberInfo`,
        // `Type`, `List<int>`, …) the runtime materialises the closure as a
        // `TypeBuilderInstantiation`, whose `GetMethod("Invoke")` throws
        // `NotSupportedException` and whose `GetMethodSafe` wrapper therefore
        // answers null. This predicate then silently reported "not a discard
        // conversion" and `Assert.All(items, (x T) -> value)` failed overload
        // resolution with GS0159 for exactly those element types, while the
        // same call over `string`/`object`/`int32` (host runtime types)
        // resolved. `TryGetDelegateSignature` already carries the
        // cross-context fallback that decomposes `Func`n`/`Action`n`/any
        // closed generic delegate through its open definition, and the two
        // sibling delegate predicates (#908 covariance, #1150 return
        // widening) already go through it — this one was the outlier.
        if !ClrLoadContext.TryGetDelegateSignature(target, out var targetParams, out var targetReturn) ||
            !ClrLoadContext.TryGetDelegateSignature(source, out var sourceParams, out var sourceReturn) {
            return false
        }
        // Target must return void; source must return a value.
        if !string.Equals(targetReturn.FullName, "System.Void", StringComparison.Ordinal) {
            return false
        }
        if string.Equals(sourceReturn.FullName, "System.Void", StringComparison.Ordinal) {
            return false
        }
        if targetParams.Length != sourceParams.Length {
            return false
        }
        for var i = 0; i < targetParams.Length; i++ {
            if !ClrTypeUtilities.AreSame(targetParams[i], sourceParams[i]) {
                return false
            }
        }
        return true
    }

    /// Issue #908: determines whether [`source`](paramref) is a delegate
    /// type whose parameter signature is identical to delegate
    /// [`target`](paramref) but whose return type is a derived /
    /// implementing reference type of the target's return type — i.e. a
    /// reference-preserving delegate return-type covariance
    /// (`Func<MemoryStream>` → `Func<Stream>`,
    /// `() -> NullLoggerFactory` → `Func<ILoggerFactory>`).
    /// Parameter and return types are compared by name to remain safe across
    /// reflection contexts (the target parameter is typically loaded through a
    /// `MetadataLoadContext` while the literal's natural `Func<...>`
    /// may be a host-runtime constructed type). Only reference conversions are
    /// accepted (no value-type / boxing / numeric conversions), matching C#'s
    /// variance rules.
    /// @param target The candidate delegate parameter type.
    /// @param source The argument's natural delegate type.
    /// @returns `true` when the covariant conversion applies.
    private func IsDelegateReturnCovariant(target Type, source Type) bool {
        if !ClrTypeUtilities.IsDelegateType(target) || !ClrTypeUtilities.IsDelegateType(source) {
            return false
        }
        if !ClrLoadContext.TryGetDelegateSignature(target, out var targetParams, out var targetReturn) ||
            !ClrLoadContext.TryGetDelegateSignature(source, out var sourceParams, out var sourceReturn) {
            return false
        }
        if targetReturn == nil || sourceReturn == nil {
            return false
        }
        // Identity return types are handled by the normal delegate identity /
        // assignability paths; covariance only applies when they differ.
        if ClrTypeUtilities.AreSame(targetReturn, sourceReturn) {
            return false
        }
        // Reference-preserving only: both return types must be reference types
        // (no value-type covariance, no boxing).
        if ClrTypeUtilities.SafeIsValueType(targetReturn) ||
            ClrTypeUtilities.SafeIsValueType(sourceReturn) ||
            string.Equals(targetReturn.FullName, "System.Void", StringComparison.Ordinal) ||
            string.Equals(sourceReturn.FullName, "System.Void", StringComparison.Ordinal) {
            return false
        }
        if !ClrLoadContext.Satisfies(sourceReturn, targetReturn) {
            return false
        }
        // Parameter signatures must match exactly (by name, cross-context safe).
        if targetParams.Length != sourceParams.Length {
            return false
        }
        for var i = 0; i < targetParams.Length; i++ {
            if !ClrTypeUtilities.AreSame(targetParams[i], sourceParams[i]) {
                return false
            }
        }
        return true
    }

    /// Issue #1150: determines whether [`source`](paramref) is a delegate
    /// type whose parameter signature is identical to delegate
    /// [`target`](paramref) but whose numeric return type implicitly,
    /// losslessly widens to the target's numeric return type per the standard
    /// integer-widening lattice (e.g. `Func<Item,uint32>` →
    /// `Func<Item,int64>`). This mirrors C#'s implicit numeric
    /// conversion of a lambda body to an expected delegate return type, and lets
    /// a `uint32` selector flow into `Enumerable.Sum(Func<T,long>)`.
    /// Parameter and return types are compared by name to remain safe across
    /// reflection contexts (the literal's natural `Func<...>` may be a
    /// host-runtime constructed type closed over MetadataLoadContext arguments).
    /// Only the widening lattice in this file is consulted; narrowing and
    /// signed/unsigned same-width mismatches are rejected.
    /// @param target The candidate delegate parameter type.
    /// @param source The argument's natural delegate type.
    /// @returns `true` when the numeric-widening return conversion applies.
    internal func IsDelegateReturnNumericWidening(target Type, source Type) bool {
        if !ClrTypeUtilities.IsDelegateType(target) || !ClrTypeUtilities.IsDelegateType(source) {
            return false
        }
        if !ClrLoadContext.TryGetDelegateSignature(target, out var targetParams, out var targetReturn) ||
            !ClrLoadContext.TryGetDelegateSignature(source, out var sourceParams, out var sourceReturn) {
            return false
        }
        if targetReturn == nil || sourceReturn == nil {
            return false
        }
        // Identity return types are handled by the normal delegate identity /
        // assignability paths; numeric widening only applies when they differ.
        if ClrTypeUtilities.AreSame(targetReturn, sourceReturn) {
            return false
        }
        let sourceUnderlying = NullableLifting.GetValueTypeNullableUnderlyingClr(sourceReturn)
        let targetUnderlying = NullableLifting.GetValueTypeNullableUnderlyingClr(targetReturn)
        if sourceUnderlying != nil && targetUnderlying == nil {
            return false
        }
        let sourceNumeric = sourceUnderlying ?? sourceReturn
        let targetNumeric = targetUnderlying ?? targetReturn
        if !IsNumericWidening(sourceNumeric, targetNumeric) &&
            !(targetUnderlying != nil && ClrTypeUtilities.AreSame(sourceNumeric, targetNumeric)) {
            return false
        }
        // Parameter signatures must match exactly (by name, cross-context safe).
        if targetParams.Length != sourceParams.Length {
            return false
        }
        for var i = 0; i < targetParams.Length; i++ {
            if !ClrTypeUtilities.AreSame(targetParams[i], sourceParams[i]) {
                return false
            }
        }
        return true
    }

    /// Issue #932: determines whether [`source`](paramref) and
    /// [`target`](paramref) are two distinct delegate types with an
    /// identical `Invoke` shape — the same parameter types and the same
    /// return type. A `func`/arrow literal's natural delegate type is a
    /// `System.Func<...>` / `System.Action<...>`, but a
    /// CLR API may type the parameter as a structurally identical, differently
    /// named delegate (e.g. `System.Predicate<T>`,
    /// `System.Comparison<T>`). C# lets a lambda target any
    /// compatible delegate type, so G# must treat the literal as applicable to
    /// such a parameter. Parameter and return types are compared by name to
    /// remain safe across reflection contexts (the target parameter is
    /// typically loaded through a `MetadataLoadContext` while the literal's
    /// natural `Func<...>` is a live-runtime constructed type). The
    /// exact-return-type requirement keeps this distinct from
    /// (cref:IsDelegateReturnCovariant) (differing returns) and
    /// (cref:IsValueReturningDelegateToVoidDelegate) (void discard),
    /// which handle the non-identity return shapes.
    /// @param target The candidate delegate parameter type.
    /// @param source The argument's natural delegate type.
    /// @returns `true` when the structural delegate conversion applies.
    private func IsStructurallyCompatibleDelegate(target Type, source Type) bool {
        if !ClrTypeUtilities.IsDelegateType(target) || !ClrTypeUtilities.IsDelegateType(source) {
            return false
        }
        // Same delegate definition is already handled by the identity /
        // assignability paths; this conversion only bridges distinct kinds.
        if ClrTypeUtilities.AreSame(target, source) {
            return false
        }
        if !ClrLoadContext.TryGetDelegateSignature(target, out var targetParams, out var targetReturn) ||
            !ClrLoadContext.TryGetDelegateSignature(source, out var sourceParams, out var sourceReturn) {
            return false
        }
        if targetReturn == nil || sourceReturn == nil || !ClrTypeUtilities.AreSame(targetReturn, sourceReturn) {
            return false
        }
        if targetParams.Length != sourceParams.Length {
            return false
        }
        for var i = 0; i < targetParams.Length; i++ {
            if !ClrTypeUtilities.AreSame(targetParams[i], sourceParams[i]) {
                return false
            }
        }
        return true
    }

    /// Issue #2142: determines whether a source delegate (a lambda/arrow
    /// literal's natural `Func<...>`/`Action<...>` type, or
    /// any delegate value) converts to an expression-tree parameter
    /// `System.Linq.Expressions.Expression<TDelegate>`. Mirrors the
    /// symbolic-path helper `MemberLookup.TryGetExpressionTreeDelegateType`:
    /// the target must be a closed `Expression`1` whose single type argument
    /// (`TDelegate`) is a delegate type, and the source must be a delegate
    /// that is <em>compatible</em> with `TDelegate` — identity, a
    /// structural delegate match, or reference/covariant/numeric-widening return
    /// adaptation (the same conversions the resolver already accepts between two
    /// plain delegate types). A genuine signature mismatch (different arity or
    /// incompatible parameter/return types) yields `false` so the
    /// candidate is still dropped, preserving overload-resolution rejection of a
    /// truly non-matching lambda. The `TDelegate` must be fully closed (no
    /// open generic parameters); open candidates are closed by
    /// (cref:EvaluateCandidate) before applicability runs, so this holds at
    /// every real call site.
    /// @param target The candidate parameter type.
    /// @param source The argument's natural delegate type.
    /// @param supplementaryInterfaceCheck Optional user-class interface hook, threaded through the
    /// recursive inner-delegate classification.
    /// @param kind On success, the underlying delegate conversion kind (identity or a delegate adaptation)
    /// so the expression-tree conversion ranks identically to the plain-delegate conversion.
    /// @returns `true` when the lambda-to-expression-tree conversion applies.
    private func TryClassifyLambdaToExpressionTree(
        target Type?,
        source Type?,
        supplementaryInterfaceCheck((Type, Type) -> bool)?,
        out kind ImplicitConversionKind
    ) bool {
        kind = ImplicitConversionKind.None
        if source == nil || !ClrTypeUtilities.IsDelegateType(source) {
            return false
        }
        if target == nil || !target.IsGenericType || target.ContainsGenericParameters {
            return false
        }
        let openDefinition = target.GetGenericTypeDefinition()
        if !string.Equals(openDefinition.FullName, "System.Linq.Expressions.Expression`1", StringComparison.Ordinal) {
            return false
        }
        let typeArguments = target.GetGenericArguments()
        if typeArguments.Length != 1 {
            return false
        }
        let targetDelegate Type? = typeArguments[0]
        if targetDelegate == nil || !ClrTypeUtilities.IsDelegateType(targetDelegate) {
            return false
        }
        // A lambda converts to Expression<TDelegate> when its natural delegate
        // shape is compatible with TDelegate. Accept an exact/adaptable delegate
        // match (identity or one of the delegate adaptations the resolver already
        // recognises between two plain delegates), OR — mirroring C#'s lambda
        // conversion — a signature whose parameter types match and whose body
        // (source return) is implicitly convertible to TDelegate's return type,
        // including value-type→object boxing (e.g. `(e) -> e.Id` [int32] into
        // `Expression<Func<T, object?>>`). A genuine parameter/arity mismatch, or
        // a return that does not convert, yields false so the candidate is still
        // dropped.
        let inner = ClassifyImplicit(targetDelegate, source, supplementaryInterfaceCheck)
        switch inner {
            case ImplicitConversionKind.Identity,
            ImplicitConversionKind.DelegateStructuralMatch,
            ImplicitConversionKind.DelegateReturnCovariance,
            ImplicitConversionKind.DelegateReturnNumericWidening {
                kind = inner
                return true
            }
            default { }
        }
        if IsLambdaBodyConvertibleToDelegate(targetDelegate, source, supplementaryInterfaceCheck) {
            kind = ImplicitConversionKind.DelegateReturnCovariance
            return true
        }
        return false
    }

    /// Issue #2142: determines whether a source delegate's signature is
    /// compatible with a target delegate under a lambda conversion — the
    /// parameter types are pairwise identical and the source's return type is
    /// implicitly convertible (identity, reference, boxing, numeric widening,
    /// nullable-wrap, or user-defined) to the target's return type. This is the
    /// delegate-return counterpart of a lambda-body conversion and is used only
    /// when unwrapping an `Expression<TDelegate>` target, so a lambda
    /// whose body converts to `TDelegate`'s return (e.g. an `int32`
    /// body boxing into an `object?` return) still binds the expression
    /// tree. A `void` return on either side, a parameter mismatch, or a
    /// non-convertible return yields `false`.
    internal func HasOrdinaryLambdaConversion(target Type, source Type) bool ->
    ClassifyImplicit(target, source) != ImplicitConversionKind.None ||
        IsLambdaBodyConvertibleToDelegate(target, source, supplementaryInterfaceCheck: nil)

    private func IsLambdaBodyConvertibleToDelegate(
        targetDelegate Type,
        source Type,
        supplementaryInterfaceCheck((Type, Type) -> bool)?
    ) bool {
        if !ClrLoadContext.TryGetDelegateSignature(targetDelegate, out var targetParams, out var targetReturn) ||
            !ClrLoadContext.TryGetDelegateSignature(source, out var sourceParams, out var sourceReturn) ||
            targetReturn == nil ||
            sourceReturn == nil ||
            targetParams.Length != sourceParams.Length {
            return false
        }
        // A void return has no body value to convert; the identity / structural
        // delegate paths already handle exact void-return matches.
        if string.Equals(targetReturn.FullName, "System.Void", StringComparison.Ordinal) ||
            string.Equals(sourceReturn.FullName, "System.Void", StringComparison.Ordinal) {
            return false
        }
        for var i = 0; i < targetParams.Length; i++ {
            if !ClrTypeUtilities.AreSame(targetParams[i], sourceParams[i]) {
                return false
            }
        }
        let returnConversion = ClassifyImplicit(targetReturn, sourceReturn, supplementaryInterfaceCheck)
        return returnConversion != ImplicitConversionKind.None
    }

    private func NormalizeIgnoredTrailingParameterCount(
        candidate MethodBase,
        ignoredTrailingParameterCount int32
    ) int32 {
        let parameterCount = candidate.GetParameters().Length
        return Math.Clamp(ignoredTrailingParameterCount, 0, parameterCount)
    }

    /// Evaluates a single candidate for applicability against the supplied
    /// argument types, appending it to [`applicable`](paramref) when it
    /// applies. Factored out of (cref:Resolve{T})
    /// so the per-candidate work can be guarded against reflection load
    /// failures (issue #321) without disturbing the surrounding control flow.
    private func EvaluateCandidate[T MethodBase](
        rawCandidate T,
        argTypes IReadOnlyList[Type?],
        explicitTypeArgs IReadOnlyList[Type]?,
        projectTypeArgument((Type) -> Type)?,
        applicable List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ],
        out paramsCarrier Type?,
        interpolatedStringArgs IReadOnlyList[bool]? = nil,
        argumentNames IReadOnlyList[string?]? = nil,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])? = nil,
        supplementaryInterfaceCheck((Type, Type) -> bool)? = nil,
        constantNarrowingArgumentCheck((int32, Type) -> bool)? = nil,
        structuralProjectionArgumentCheck((int32, Type) -> bool)? = nil,
        delegateArgumentCheck((int32, Type) -> ImplicitConversionKind?)? = nil,
        methodGroupInference((int32, IReadOnlyList[Type]) -> (Parameters[]Type, Return Type)?)? = nil,
        methodGroupArgumentCheck((int32) -> bool)? = nil,
        deferredInferenceArgs IReadOnlyList[bool]? = nil,
        functionLiteralArgumentCheck((int32) -> bool)? = nil,
        erasedArgumentMismatchCheck((int32, Type) -> bool)? = nil,
        explicitTypeArgIsGenuine IReadOnlyList[bool]? = nil,
        explicitTypeArgumentMismatchCheck((int32, MethodBase) -> bool)? = nil,
        openLiteralArgumentCheck((int32, Type) -> bool)? = nil,
        symbolicArgTypes IReadOnlyList[TypeSymbol]? = nil,
        symbolicArgumentConversionClassifier(
            (int32, Type, ParameterInfo, ImmutableArray[TypeSymbol?]) -> ImplicitConversionKind?
        )? = nil,
        trailingParameterCountToIgnore((MethodBase) -> int32)? = nil,
        missingArgHierarchy MissingArgHierarchyBox? = nil
    ) {
        {
            // Stream F follow-up: when the candidate is an open generic method
            // definition, attempt to infer its type arguments from the supplied
            // arg types. A successful inference yields a closed MethodInfo that
            // then participates in the same applicability + ranking pass as a
            // non-generic candidate. Inference failures or constraint
            // violations drop the candidate silently (matches C# §7.5.2 "if
            // type inference fails, the method is not applicable").
            var candidate = rawCandidate
            let ignoredCount = trailingParameterCountToIgnore?(rawCandidate) ?? 0
            let rawParameters = rawCandidate.GetParameters()
            let ignoredTrailingParameters = Math.Clamp(ignoredCount, 0, rawParameters.Length)
            let paramsIndex = rawParameters.Length - ignoredTrailingParameters - 1
            paramsCarrier = if paramsIndex >= 0 && IsParamsArrayParameter(rawParameters[paramsIndex]) {
                rawParameters[paramsIndex].ParameterType
            } else {
                nil
            }
            // Issue #1325: when a candidate must be closed over a
            // same-compilation user value type — erased to a `System.Object`
            // placeholder — live-reflection `MakeGenericMethod` rejects the
            // `object` argument against a `where T : struct` parameter (unlike
            // the MetadataLoadContext overload, which never validates). The
            // fallback below closes the method over a value-type placeholder so
            // a valid closed `MethodInfo` is obtained, and rewrites the closed
            // parameter types back to the `object`-erased shape so applicability
            // still matches the `object`-erased argument types. Emit uses the
            // recovered symbolic type arguments, so the placeholder never leaks
            // into the produced IL.
            var paramTypeRewrite((Type) -> Type)? = nil
            var resolvedTypeArgSymbols = default(ImmutableArray[TypeSymbol?])
            if explicitTypeArgs != nil {
                // Issue #311: explicit type-argument path. Only open generic
                // method definitions of matching arity are applicable; close
                // them with the supplied type arguments verbatim.
                if rawCandidate is MethodInfo gmi &&
                    gmi.IsGenericMethodDefinition &&
                    gmi.GetGenericArguments().Length == explicitTypeArgs.Count {
                    var closed MethodInfo?
                    let explicitTypeArgsArray = explicitTypeArgs.ToArray()
                    try {
                        closed = gmi.MakeGenericMethod(explicitTypeArgsArray)
                        if rawParameters.Any(
                            (p ParameterInfo) -> p.ParameterType.ContainsGenericParameters &&
                                ClrTypeUtilities.IsDelegateType(
                                    Invariant.Required(
                                        UnwrapArrayElement(p.ParameterType),
                                        "an array parameter has an element type",
                                        expression: "UnwrapArrayElement(p.ParameterType)"
                                    )
                                )
                        ) {
                            let recoveredSymbols = recoverTypeArgSymbols?(gmi, false) ??
                                default(ImmutableArray[TypeSymbol?])
                            if TryCloseOverUserReferenceTypePlaceholders(
                                gmi,
                                explicitTypeArgsArray,
                                recoveredSymbols,
                                out var referenceClosed
                            ) {
                                closed = referenceClosed
                            }
                        }
                    } catch (ex ArgumentException) {
                        let recoveredSymbols = recoverTypeArgSymbols?(gmi, false) ??
                            default(ImmutableArray[TypeSymbol?])
                        // Issue #1325: live reflection rejects the `object`
                        // erasure of a user value type against a `struct`
                        // constraint. Retry over a value-type placeholder when
                        // the recovered symbols satisfy the real constraints.
                        if TryCloseOverUserValueTypePlaceholders(
                            gmi,
                            explicitTypeArgsArray,
                            recoveredSymbols,
                            out closed
                        ) {
                            paramTypeRewrite = RewriteUserValueTypePlaceholder
                        } else if !TryCloseOverUserReferenceTypePlaceholders(
                            gmi,
                            explicitTypeArgsArray,
                            recoveredSymbols,
                            out closed
                        ) {
                            RejectConstraintFailureOrThrowCompilerInvariant(
                                gmi,
                                explicitTypeArgsArray,
                                recoveredSymbols,
                                ex,
                                missingArgHierarchy
                            )
                            return
                        }
                    }
                    // Issue #750 / ADR-0088: same constraint check as the
                    // inference path. Required because MetadataLoadContext's
                    // MakeGenericMethod does not validate constraints.
                    //
                    // Issue #4016 follow-up (code-exploder gate): constraints
                    // are asked on the `object`-NORMALISED vector. #4016 closes
                    // an explicit type argument over the same erasure the
                    // ARGUMENTS present — a same-compilation class arrives as
                    // its imported base — so applicability compares like with
                    // like. A constraint is a different question, and one type
                    // parameter's surrogate leaks into ANOTHER's constraint
                    // when that constraint mentions it:
                    // `AddScheme[TOptions, THandler]
                    //  where THandler : AuthenticationHandler[TOptions]`
                    // substituted `TOptions` to `AuthenticationSchemeOptions`,
                    // so the constraint read
                    // `AuthenticationHandler<AuthenticationSchemeOptions>`
                    // while the handler's own base chain still erases to
                    // `AuthenticationHandler<object>` — invariant, so the check
                    // failed and the candidate was dropped with GS0159.
                    // Normalising the erased positions back to `object` asks
                    // exactly the question this check asked before #4016, and
                    // leaves the projected vector to do its own job in
                    // `closed`'s parameter types.
                    let constraintTypeArgSymbols = recoverTypeArgSymbols?(closed, false) ??
                        default(ImmutableArray[TypeSymbol?])
                    resolvedTypeArgSymbols = constraintTypeArgSymbols
                    if HasSymbolicInferenceConflict(resolvedTypeArgSymbols) {
                        return
                    }
                    let explicitMissingBox = SelectMissingConstraintBox(
                        gmi,
                        rawParameters,
                        ignoredTrailingParameters,
                        argTypes,
                        expanded: false,
                        missingArgHierarchy
                    )
                    if !SatisfiesGenericConstraints(
                        gmi,
                        NormaliseErasedTypeArgsForConstraintCheck(explicitTypeArgsArray, constraintTypeArgSymbols),
                        constraintTypeArgSymbols,
                        explicitMissingBox
                    ) {
                        return
                    }
                    candidate = cast[T](cast[MethodBase](closed))
                } else {
                    return
                }
            }
            let inferredMethod MethodInfo? = rawCandidate as MethodInfo
            if explicitTypeArgs == nil && inferredMethod != nil && inferredMethod.IsGenericMethodDefinition {
                let mi = inferredMethod
                // Issue #343: when named arguments are present, the per-source
                // argTypes are not necessarily in parameter order. Build an
                // ordered argTypes for inference by mapping each source index to
                // its target parameter position (positional first, then named by
                // name). Inference is purely on parameter-type vs argument-type
                // unification, so the mapping must already be known before
                // inference; we use this open candidate's parameters to compute it.
                var inferenceArgTypes = argTypes
                if deferredInferenceArgs != nil {
                    let deferred = argTypes.ToArray()
                    for var i = 0; i < deferred.Length && i < deferredInferenceArgs.Count; i++ {
                        if (deferredInferenceArgs[i]) {
                            deferred[i] = nil
                        }
                    }
                    inferenceArgTypes = deferred
                }
                // Issue #3501 A5: a method-group argument contributes only
                // OUTPUT-type inference (C# §12.6.3): its natural function
                // type must not hard-unify the delegate's parameter slots —
                // `paths.Select(Stringify)` with `Stringify(object?)` infers
                // TSource from the receiver (string) and TResult from the
                // group's return given those inputs, with the contravariant
                // parameter satisfied by conversion, not unification. Null
                // the slot so TryInferMethodGroupArgument handles it.
                if methodGroupInference != nil && methodGroupArgumentCheck != nil {
                    var groupCleared []?Type? = nil
                    for var i = 0; i < inferenceArgTypes.Count; i++ {
                        if inferenceArgTypes[i] != nil && methodGroupArgumentCheck(i) {
                            groupCleared ??= inferenceArgTypes.ToArray()
                            groupCleared[i] = nil
                        }
                    }
                    if groupCleared != nil {
                        inferenceArgTypes = groupCleared
                    }
                }
                var inferenceMethodGroup = methodGroupInference
                if argumentNames != nil && HasAnyNamedArgument(argumentNames) {
                    if !TryBuildOrderedArgTypesForInference(
                        mi,
                        inferenceArgTypes,
                        argumentNames,
                        out var orderedArgTypes
                    ) {
                        return
                    }
                    inferenceArgTypes = orderedArgTypes
                    if methodGroupInference != nil &&
                        TryBuildNamedArgumentMapping(
                            mi.GetParameters(),
                            argTypes.Count,
                            argumentNames,
                            out var sourceToParameter
                        ) {
                        let parameterToSource = Enumerable.Repeat(-1, mi.GetParameters().Length).ToArray()
                        for var sourceIndex = 0; sourceIndex < sourceToParameter.Length; sourceIndex++ {
                            parameterToSource[sourceToParameter[sourceIndex]] = sourceIndex
                        }
                        let MapNamedMethodGroup = func(parameterIndex int32, delegateParameters IReadOnlyList[Type])(
                            Parameters[]Type,
                            Return Type
                        )? {
                            return if parameterIndex >= 0 &&
                                parameterIndex < parameterToSource.Length &&
                                parameterToSource[parameterIndex] >= 0 {
                                methodGroupInference(parameterToSource[parameterIndex], delegateParameters)
                            } else {
                                nil
                            }
                        }
                        inferenceMethodGroup = MapNamedMethodGroup
                    }
                }
                let symbolicTypeArgs = recoverTypeArgSymbols?(mi, false) ?? default(ImmutableArray[TypeSymbol?])
                if HasSymbolicInferenceConflict(symbolicTypeArgs) {
                    return
                }
                var typeArgs []?Type = nil
                // CLR inference remains authoritative for ordinary arguments;
                // symbolic-first closure is only needed for withheld arguments.
                let useRecoveredInference = HasDeferredInferenceArgument(deferredInferenceArgs) &&
                    !HasDeferredMethodGroupArgument(argTypes.Count, methodGroupArgumentCheck) &&
                    TryRecoverErasedTypeArguments(mi, symbolicTypeArgs, projectTypeArgument, out typeArgs)
                if !useRecoveredInference &&
                    !TryInferTypeArguments(
                        mi,
                        inferenceArgTypes,
                        out typeArgs,
                        inferenceMethodGroup,
                        ignoredTrailingParameters
                    ) &&
                    !TryRecoverErasedTypeArguments(mi, symbolicTypeArgs, projectTypeArgument, out typeArgs) ||
                    typeArgs == nil {
                    RecordFailedInference(
                        mi,
                        ignoredTrailingParameters,
                        argTypes,
                        argumentNames,
                        expanded: false,
                        missingArgHierarchy
                    )
                    return
                }
                // Issue #321: inferred type arguments are live host-runtime types
                // pulled from the bound arguments. Project them onto the same load
                // context that loaded the open method so MakeGenericMethod accepts
                // them; otherwise it throws "was not loaded by the
                // MetadataLoadContext that loaded the generic type or method".
                if projectTypeArgument != nil {
                    for var t = 0; t < typeArgs.Length; t++ {
                        // Issue #2126: a resolution sentinel (the inline `out var`
                        // placeholder — issue #977/#1599/#1601 — or the untyped
                        // `default` literal — issue #1391) was bound to this type
                        // parameter because the corresponding argument's real type
                        // is a same-compilation value type with no reference-context
                        // CLR type (so it is erased to `object` everywhere else).
                        // The sentinel is a GSharp.Core marker with no name in the
                        // reference set: projecting it threw and surfaced as a fatal
                        // GS9998 ICE during emit. Normalise it to its erased `object`
                        // form (projected into the candidate's context) — the same
                        // erasure the argument types already carry — so the generic
                        // candidate closes via the issue #1325 value-type-placeholder
                        // path and emit uses the recovered symbolic type argument.
                        typeArgs[t] = if IsResolutionSentinel(typeArgs[t]) {
                            (projectTypeArgument(typeof(object)) ?? typeof(object))
                        } else {
                            (projectTypeArgument(typeArgs[t]) ?? typeArgs[t])
                        }
                    }
                }
                var closed MethodInfo?
                try {
                    closed = mi.MakeGenericMethod(typeArgs)
                } catch (ex ArgumentException) {
                    let recoveredSymbols = recoverTypeArgSymbols?(mi, false) ?? default(ImmutableArray[TypeSymbol?])
                    if HasSymbolicInferenceConflict(recoveredSymbols) {
                        return
                    }
                    // Issue #1325: live reflection rejects the `object` erasure
                    // of a user value type against a `struct` constraint. Retry
                    // over a value-type placeholder when the recovered symbols
                    // satisfy the real constraints.
                    if TryCloseOverUserValueTypePlaceholders(mi, typeArgs, recoveredSymbols, out closed) {
                        paramTypeRewrite = RewriteUserValueTypePlaceholder
                    } else if !TryCloseOverUserReferenceTypePlaceholders(mi, typeArgs, recoveredSymbols, out closed) {
                        RejectConstraintFailureOrThrowCompilerInvariant(
                            mi,
                            typeArgs,
                            recoveredSymbols,
                            ex,
                            missingArgHierarchy
                        )
                        return
                    }
                }
                // Issue #750 / ADR-0088: explicitly validate generic-parameter
                // constraints against the inferred type arguments. The runtime
                // overload of MakeGenericMethod throws on constraint violation,
                // but the MetadataLoadContext overload silently accepts any
                // closure — without this check, a `where T : class` candidate
                // bound with T = Nullable<int> survives applicability and the
                // resolver picks the wrong overload, emitting IL that fails
                // verification at runtime.
                resolvedTypeArgSymbols = recoverTypeArgSymbols?(closed, false) ?? default(ImmutableArray[TypeSymbol?])
                if HasSymbolicInferenceConflict(resolvedTypeArgSymbols) {
                    return
                }
                let inferredMissingBox = SelectMissingConstraintBox(
                    mi,
                    rawParameters,
                    ignoredTrailingParameters,
                    argTypes,
                    expanded: false,
                    missingArgHierarchy
                )
                if !SatisfiesGenericConstraints(mi, typeArgs, resolvedTypeArgSymbols, inferredMissingBox) {
                    return
                }
                candidate = cast[T](cast[MethodBase](closed))
            }
            // Closing a generic method changes its parameter types, not the raw declaration.
            var parameters = if object.ReferenceEquals(candidate, rawCandidate) {
                rawParameters
            } else {
                candidate.GetParameters()
            }
            if ignoredTrailingParameters > 0 {
                parameters = parameters[.. ^ignoredTrailingParameters]
            }
            // Issue #343: build a per-source-index → parameter-position mapping
            // when named arguments are present. Reject the candidate if any
            // named argument refers to a parameter that does not exist, is
            // already filled by a positional argument, or is named twice. Any
            // parameter slot that ends up unfilled must be optional.
            var mapping []?int32 = nil
            if argumentNames != nil && HasAnyNamedArgument(argumentNames) {
                if !TryBuildNamedArgumentMapping(parameters, argTypes.Count, argumentNames, out mapping) {
                    return
                }
            } else if argTypes.Count > parameters.Length || !TrailingParametersOptional(parameters, argTypes.Count) {
                // Issue #321: a candidate applies when it has at least as many
                // parameters as arguments and every parameter beyond the supplied
                // arguments is optional (has a compile-time default). Only the
                // supplied arguments participate in applicability and ranking; the
                // omitted trailing optionals are materialized to their defaults by
                // the binder before emit.
                return
            }
            let conversions = [argTypes.Count]ImplicitConversionKind
            let paramTypes = [argTypes.Count]Type
            var ok = true
            for var i = 0; i < argTypes.Count; i++ {
                let paramIndex = if mapping != nil { mapping[i] } else { i }
                paramTypes[i] = if paramTypeRewrite != nil {
                    paramTypeRewrite(parameters[paramIndex].ParameterType)
                } else {
                    parameters[paramIndex].ParameterType
                }
                if argTypes[i] == nil && methodGroupInference != nil && methodGroupArgumentCheck?(i) == true {
                    if !ClrLoadContext.TryGetDelegateSignature(
                        paramTypes[i],
                        out var delegateParameters,
                        out var delegateReturn
                    ) ||
                        !IsMethodGroupSignatureCompatible(
                            methodGroupInference(i, delegateParameters),
                            delegateParameters,
                            delegateReturn
                        ) {
                        ok = false
                        break
                    }
                    conversions[i] = if delegateArgumentCheck?(
                        i,
                        paramTypes[i]
                    ) == ImplicitConversionKind.DelegateRefKindMismatch {
                        ImplicitConversionKind.DelegateRefKindMismatch
                    } else {
                        ImplicitConversionKind.Identity
                    }
                    continue
                }
                var conv = ClassifyArgumentAtParameter(
                    parameters[paramIndex],
                    paramTypes[i],
                    argTypes[i],
                    supplementaryInterfaceCheck
                )
                conv = RefineErasedTypeParameterConversion(
                    conv,
                    if symbolicArgTypes != nil && i < symbolicArgTypes.Count {
                        symbolicArgTypes[i]
                    } else {
                        default(TypeSymbol?)
                    },
                    rawCandidate,
                    paramIndex,
                    isExpanded: false,
                    resolvedTypeArgSymbols: resolvedTypeArgSymbols
                )
                if conv == ImplicitConversionKind.None {
                    conv = ClassifyMissingResult(missingArgHierarchy, i, argTypes[i], paramTypes[i])
                }
                let symbolicOpinion = symbolicArgumentConversionClassifier?(
                    i,
                    paramTypes[i],
                    parameters[paramIndex],
                    resolvedTypeArgSymbols
                )
                let provenLambdaBody = symbolicOpinion == ImplicitConversionKind.ExplicitLambdaBodyApplicability
                if symbolicOpinion is {} symbolicConversion &&
                    !provenLambdaBody &&
                    symbolicConversion != ImplicitConversionKind.ContextualLambdaApplicability &&
                    symbolicConversion != ImplicitConversionKind.MixedNilLambdaApplicability {
                    if symbolicConversion == ImplicitConversionKind.None {
                        ok = false
                        break
                    }
                    if symbolicConversion == ImplicitConversionKind.DelegateRefKindMismatch {
                        if conv != ImplicitConversionKind.Identity {
                            ok = false
                            break
                        }
                        conv = ImplicitConversionKind.DelegateRefKindMismatch
                    } else if symbolicConversion == ImplicitConversionKind.ContainerNullabilityMismatch {
                        if conv == ImplicitConversionKind.None {
                            RecordMissingHierarchy(
                                missingArgHierarchy,
                                argTypes[i],
                                missingArgHierarchy?.SourceArgumentType?(i),
                                paramTypes[i]
                            )
                            ok = false
                            break
                        }
                        conv = MarkContainerNullabilityMismatch(conv)
                    } else if symbolicConversion == ImplicitConversionKind.UserDefinedConversionNullabilityMismatch {
                        conv = ImplicitConversionKind.UserDefinedConversionNullabilityMismatch
                    } else {
                        conv = symbolicConversion
                    }
                }
                // Issue #3989: the CLR comparison just above ranks the ERASED
                // argument, where an element with no CLR identity is
                // indistinguishable from a genuine `object` — so a `List[Pair]`
                // matches a parameter that really is `List<object>` by
                // identity, and the raw `List<Pair>` is then pushed at a slot
                // that cannot hold it (ILVerify StackUnexpected, and a hard
                // failure at run time). This is the SUBTRACTIVE counterpart of
                // `ChannelViewAppliesAtErasedGenericSlot` below: that one adds
                // applicability at a slot whose `object` CAME from erasure,
                // this one removes it at a slot whose `object` did not. Both
                // turn on the same question, so both ask
                // `IsErasedGenericParameterSlot` — an inferred generic slot
                // (`Count[TSource](IEnumerable[TSource])`, `M[T](List[T])`) is
                // exactly what the erasure exists to serve and is never
                // second-guessed here.
                // The callback is ordered BEFORE the slot predicate on purpose:
                // it short-circuits on cheap symbol tests (did this argument
                // have an erasure at all, and does this parameter even carry a
                // nested `object`?), while the slot predicate walks the open
                // declaring type's members by reflection. Reversing them would
                // pay that walk for every argument of every candidate on every
                // constructed generic class — `List[T].Add`, `Dictionary[K,
                // V].TryGetValue` — on the hot path.
                if !provenLambdaBody &&
                    conv is not(
                        ImplicitConversionKind.None or
                            ImplicitConversionKind.ArrayToSpan or
                            ImplicitConversionKind.ArrayToSpanBeforeSuspension
                    ) &&
                    erasedArgumentMismatchCheck != nil &&
                    erasedArgumentMismatchCheck(i, paramTypes[i]) &&
                    (
                        !IsErasedGenericParameterSlot(rawCandidate, paramIndex, explicitTypeArgIsGenuine) ||
                            explicitTypeArgumentMismatchCheck?(i, rawCandidate) == true
                    ) {
                    ok = false
                    break
                }
                if conv == ImplicitConversionKind.None {
                    // Issue #2640: handler conversion is contextual: only an
                    // actual interpolated-string expression can target an
                    // imported [InterpolatedStringHandler] parameter. Keeping
                    // this beside the FormattableString fallback lets every CLR
                    // Resolve caller share the rule, while a plain string no
                    // longer reaches handler lowering and fails later as a
                    // misleading by-ref argument error.
                    if interpolatedStringArgs != nil &&
                        i < interpolatedStringArgs.Count &&
                        interpolatedStringArgs[i] &&
                        InterpolatedStringHandlerInfo.IsHandlerType(paramTypes[i]) {
                        conv = ImplicitConversionKind.InterpolatedStringHandler
                    } else if interpolatedStringArgs != nil &&
                        i < interpolatedStringArgs.Count &&
                        interpolatedStringArgs[i] &&
                        IsFormattableStringTarget(paramTypes[i]) {
                        conv = ImplicitConversionKind.InterpolatedStringToFormattable
                    } else if constantNarrowingArgumentCheck != nil &&
                        (
                            !paramTypes[i].IsByRef ||
                                RefCapabilities.IsReadOnlyParameterKind(
                                    RefCapabilities.GetParameterRefKind(parameters[paramIndex])
                                )
                        ) &&
                        constantNarrowingArgumentCheck(i, paramTypes[i]) {
                        // Issue #1311: a constant integer argument that fits a
                        // narrower / cross-sign integer parameter is implicitly
                        // convertible there (C# §10.2.11), so it must not
                        // disqualify the imported/BCL candidate. Mirrors the
                        // user-method path (OverloadResolver). The binder's
                        // BindClrParameterConversions pass re-materialises the
                        // correctly-typed literal before emit.
                        conv = ImplicitConversionKind.ConstantNarrowing
                    } else if structuralProjectionArgumentCheck != nil &&
                        (
                            !paramTypes[i].IsByRef ||
                                RefCapabilities.IsReadOnlyParameterKind(
                                    RefCapabilities.GetParameterRefKind(parameters[paramIndex])
                                )
                        ) &&
                        structuralProjectionArgumentCheck(i, paramTypes[i]) {
                        // Issue #4006: the same question the #3989 gate above
                        // asks, asked again here because this arm can admit a
                        // candidate the CLR comparison had already declined.
                        // The ADR-0148 callback reaches
                        // `StructuralProjectionPlanner.CanProject` DIRECTLY,
                        // behind `Conversion`'s back, and the planner only asks
                        // whether the target can be built from the source's
                        // public member surface — which two constructed
                        // generics over the same definition trivially satisfy
                        // (`List[Derived]` and `List[ImportedBase]` both have a
                        // public parameterless constructor and a settable
                        // `Capacity`). So a `List[Derived]` was admitted with
                        // `StructuralProjection` while
                        // `ConversionClassifier.BindConversion` — whose verdict
                        // is `Conversion.Classify`, which refuses that pair at
                        // the #2735/#3962 identity gate — produced no node at
                        // all, and the raw `List<Derived>` was pushed at an
                        // INVARIANT slot: ILVerify StackUnexpected.
                        // Asking here rather than inside the callback is what
                        // keeps `IsErasedGenericParameterSlot` in the loop: a
                        // `List[Mode]` at a `System.Action[List[Mode]]`'s
                        // `Invoke`, whose parameter erases to `List<int>`, is a
                        // slot that DID come from erasure and must keep
                        // binding.
                        if erasedArgumentMismatchCheck != nil &&
                            erasedArgumentMismatchCheck(i, paramTypes[i]) &&
                            (
                                !IsErasedGenericParameterSlot(rawCandidate, paramIndex, explicitTypeArgIsGenuine) ||
                                    explicitTypeArgumentMismatchCheck?(i, rawCandidate) == true
                            ) {
                            ok = false
                            break
                        }
                        conv = ImplicitConversionKind.StructuralProjection
                    } else if openLiteralArgumentCheck?(i, paramTypes[i]) == true &&
                        IsErasedGenericParameterSlot(rawCandidate, paramIndex, explicitTypeArgIsGenuine) {
                        conv = ImplicitConversionKind.StructuralProjection
                    } else if ChannelViewAppliesAtErasedGenericSlot(
                        rawCandidate,
                        paramIndex,
                        paramTypes[i],
                        argTypes[i]
                    ) {
                        conv = ImplicitConversionKind.StructuralProjection
                    } else if functionLiteralArgumentCheck?(i) == true &&
                        argTypes[i] != nil &&
                        IsLambdaBodyConvertibleToDelegate(paramTypes[i], argTypes[i]!!, supplementaryInterfaceCheck) {
                        conv = ImplicitConversionKind.DelegateReturnCovariance
                    } else if (
                        symbolicOpinion == ImplicitConversionKind.ContextualLambdaApplicability ||
                            symbolicOpinion == ImplicitConversionKind.MixedNilLambdaApplicability
                    ) &&
                        IsErasedGenericParameterSlot(rawCandidate, paramIndex, explicitTypeArgIsGenuine) {
                        conv = ImplicitConversionKind.DelegateReturnCovariance
                    } else if provenLambdaBody {
                        conv = ImplicitConversionKind.DelegateReturnCovariance
                    } else if symbolicOpinion == ImplicitConversionKind.MixedNilLambdaApplicability {
                        conv = ImplicitConversionKind.MixedNilLambdaApplicability
                    } else {
                        RecordMissingHierarchy(
                            missingArgHierarchy,
                            argTypes[i],
                            missingArgHierarchy?.SourceArgumentType?(i),
                            paramTypes[i]
                        )
                        ok = false
                        break
                    }
                }
                if conv != ImplicitConversionKind.None {
                    let delegateFit = delegateArgumentCheck?(i, paramTypes[i])
                    if !provenLambdaBody &&
                        delegateFit == ImplicitConversionKind.None &&
                        (
                            argTypes[i] is {} sourceDelegate &&
                                IsDelegateReturnNumericWidening(paramTypes[i], sourceDelegate) ||
                                !IsErasedGenericParameterSlot(rawCandidate, paramIndex, explicitTypeArgIsGenuine)
                        ) {
                        ok = false
                        break
                    }
                    if delegateFit == ImplicitConversionKind.DelegateRefKindMismatch {
                        conv = ImplicitConversionKind.DelegateRefKindMismatch
                    }
                }
                conversions[i] = conv
                missingArgHierarchy?.AcceptArgument()
            }
            if ok {
                applicable.Add((candidate, conversions, paramTypes, mapping, false))
            }
        }
    }

    /// Issue #4086: an in-scope type parameter is represented by
    /// (cref:object) during CLR overload resolution. Preserve the
    /// identity conversion only when that exact symbol supplied the inferred
    /// method type argument. A genuine (cref:object) parameter or a
    /// second genuine-object inference bound instead uses the real reference
    /// conversion or boxing conversion.
    private func RefineErasedTypeParameterConversion(
        conversion ImplicitConversionKind,
        sourceSymbol TypeSymbol?,
        rawCandidate MethodBase?,
        parameterIndex int32,
        isExpanded bool,
        resolvedTypeArgSymbols ImmutableArray[TypeSymbol?]
    ) ImplicitConversionKind {
        if conversion != ImplicitConversionKind.Identity ||
            sourceSymbol is not TypeParameterSymbol sourceTypeParameter ||
            rawCandidate == nil {
            return conversion
        }
        let openCandidate = if rawCandidate is MethodInfo{IsGenericMethod: true} generic {
            cast[MethodBase](generic.GetGenericMethodDefinition())
        } else {
            rawCandidate
        }
        let parameters = openCandidate.GetParameters()
        if uint32(parameterIndex) >= uint32(parameters.Length) {
            return conversion
        }
        var declaredParameter = parameters[parameterIndex].ParameterType
        if isExpanded &&
            IsParamsArrayParameter(parameters[parameterIndex]) &&
            GetParamsElementClrType(declaredParameter) is {} elementType {
            declaredParameter = elementType
        }
        declaredParameter = PeelByRef(declaredParameter) ?? declaredParameter
        if declaredParameter != nil &&
            declaredParameter.IsGenericParameter == true &&
            declaredParameter.DeclaringMethod != nil {
            let position = declaredParameter.GenericParameterPosition
            if !resolvedTypeArgSymbols.IsDefaultOrEmpty &&
                uint32(position) < uint32(resolvedTypeArgSymbols.Length) &&
                resolvedTypeArgSymbols[position] is {} recovered &&
                DeclarationBinder.TypeSignaturesEquivalent(recovered, sourceTypeParameter) {
                return conversion
            }
            return if sourceTypeParameter.HasReferenceTypeConstraint || sourceTypeParameter.ClassConstraint != nil {
                ImplicitConversionKind.Reference
            } else {
                ImplicitConversionKind.Boxing
            }
        }
        if !IsSystemObject(declaredParameter) {
            return conversion
        }
        return if sourceTypeParameter.HasReferenceTypeConstraint || sourceTypeParameter.ClassConstraint != nil {
            ImplicitConversionKind.Reference
        } else {
            ImplicitConversionKind.Boxing
        }
    }

    private func HasSymbolicInferenceConflict(
        typeArguments ImmutableArray[TypeSymbol?]
    ) bool -> !typeArguments.IsDefaultOrEmpty &&
        typeArguments.Any(MemberLookup.IsSymbolicInferenceConflict)

    private func HasDeferredMethodGroupArgument(argumentCount int32, methodGroupArgumentCheck((int32) -> bool)?) bool {
        if methodGroupArgumentCheck == nil {
            return false
        }
        for var i = 0; i < argumentCount; i++ {
            if methodGroupArgumentCheck(i) {
                return true
            }
        }
        return false
    }

    private func HasDeferredInferenceArgument(deferredInferenceArgs IReadOnlyList[bool]?) bool {
        if deferredInferenceArgs == nil {
            return false
        }
        for var i = 0; i < deferredInferenceArgs.Count; i++ {
            if (deferredInferenceArgs[i]) {
                return true
            }
        }
        return false
    }

    private func IsMethodGroupSignatureCompatible(
        signature(Parameters[]Type, Return Type)?,
        delegateParameters IReadOnlyList[Type],
        delegateReturn Type
    ) bool {
        if !(signature != nil) || signature.Parameters.Length != delegateParameters.Count || signature.Return == nil {
            return false
        }
        for var i = 0; i < delegateParameters.Count; i++ {
            if ClassifyImplicit(signature.Parameters[i], delegateParameters[i]) == ImplicitConversionKind.None {
                return false
            }
        }
        let methodVoid = string.Equals(signature.Return.FullName, "System.Void", StringComparison.Ordinal)
        let delegateVoid = string.Equals(delegateReturn?.FullName, "System.Void", StringComparison.Ordinal)
        return if methodVoid || delegateVoid {
            methodVoid && delegateVoid
        } else {
            ClassifyImplicit(delegateReturn, signature.Return) != ImplicitConversionKind.None
        }
    }

    /// Issue #506: evaluates a candidate in <em>expanded</em> form — the trailing
    /// `params T[]` parameter accepts zero or more positional arguments, each
    /// assignable to the element type `T`. Closes open generic candidates
    /// (e.g. `Bar<T>(params T[] items)`) by inferring `T` from
    /// the trailing arguments via the same unification used by
    /// (cref:TryInferTypeArguments). Honours named arguments that bind to
    /// a fixed parameter in its natural source position; later positional
    /// surplus is packed into the synthesised params array. Mirrors the
    /// applicability check in (cref:EvaluateCandidate) but rewrites the
    /// trailing parameter type to the element type for ranking purposes.
    private func EvaluateExpandedParamsCandidate[T MethodBase](
        rawCandidate T,
        argTypes IReadOnlyList[Type?],
        explicitTypeArgs IReadOnlyList[Type]?,
        projectTypeArgument((Type) -> Type)?,
        applicable List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ],
        out paramsCarrier Type?,
        interpolatedStringArgs IReadOnlyList[bool]? = nil,
        argumentNames IReadOnlyList[string?]? = nil,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])? = nil,
        supplementaryInterfaceCheck((Type, Type) -> bool)? = nil,
        constantNarrowingArgumentCheck((int32, Type) -> bool)? = nil,
        structuralProjectionArgumentCheck((int32, Type) -> bool)? = nil,
        delegateArgumentCheck((int32, Type) -> ImplicitConversionKind?)? = nil,
        methodGroupInference((int32, IReadOnlyList[Type]) -> (Parameters[]Type, Return Type)?)? = nil,
        methodGroupArgumentCheck((int32) -> bool)? = nil,
        erasedArgumentMismatchCheck((int32, Type) -> bool)? = nil,
        explicitTypeArgIsGenuine IReadOnlyList[bool]? = nil,
        explicitTypeArgumentMismatchCheck((int32, MethodBase) -> bool)? = nil,
        deferredInferenceArgs IReadOnlyList[bool]? = nil,
        openLiteralArgumentCheck((int32, Type) -> bool)? = nil,
        symbolicArgTypes IReadOnlyList[TypeSymbol]? = nil,
        symbolicArgumentConversionClassifier(
            (int32, Type, ParameterInfo, ImmutableArray[TypeSymbol?]) -> ImplicitConversionKind?
        )? = nil,
        trailingParameterCountToIgnore((MethodBase) -> int32)? = nil,
        missingArgHierarchy MissingArgHierarchyBox? = nil
    ) {
        paramsCarrier = nil
        let rawParameters = rawCandidate.GetParameters()
        let rawIgnored = Math.Clamp(trailingParameterCountToIgnore?(rawCandidate) ?? 0, 0, rawParameters.Length)
        let rawParamsIndex = rawParameters.Length - rawIgnored - 1
        if rawParamsIndex < 0 || !IsParamsArrayParameter(rawParameters[rawParamsIndex]) {
            return
        }
        paramsCarrier = rawParameters[rawParamsIndex].ParameterType
        var candidate = rawCandidate
        var paramTypeRewrite((Type) -> Type)? = nil
        var resolvedTypeArgSymbols = default(ImmutableArray[TypeSymbol?])
        // Issue #506 follow-up: close open generic candidates before applicability
        // classification. Explicit type arguments win; otherwise infer from the
        // supplied positional/named args (trailing positionals beyond the params
        // index unify against T).
        if explicitTypeArgs != nil {
            if rawCandidate is MethodInfo gmi &&
                gmi.IsGenericMethodDefinition &&
                gmi.GetGenericArguments().Length == explicitTypeArgs.Count {
                var closed MethodInfo?
                var recoveredSymbols = default(ImmutableArray[TypeSymbol?])
                try {
                    closed = gmi.MakeGenericMethod(explicitTypeArgs.ToArray())
                } catch (ex ArgumentException) {
                    recoveredSymbols = recoverTypeArgSymbols?(gmi, true) ?? default(ImmutableArray[TypeSymbol?])
                    let explicitTypeArgsArray = explicitTypeArgs.ToArray()
                    if TryCloseOverUserValueTypePlaceholders(gmi, explicitTypeArgsArray, recoveredSymbols, out closed) {
                        paramTypeRewrite = RewriteUserValueTypePlaceholder
                    } else if !TryCloseOverUserReferenceTypePlaceholders(
                        gmi,
                        explicitTypeArgsArray,
                        recoveredSymbols,
                        out closed
                    ) {
                        RejectConstraintFailureOrThrowCompilerInvariant(
                            gmi,
                            explicitTypeArgsArray,
                            recoveredSymbols,
                            ex,
                            missingArgHierarchy
                        )
                        return
                    }
                }
                resolvedTypeArgSymbols = if recoveredSymbols.IsDefault {
                    recoverTypeArgSymbols?(closed, true) ?? default(ImmutableArray[TypeSymbol?])
                } else {
                    recoveredSymbols
                }
                if HasSymbolicInferenceConflict(resolvedTypeArgSymbols) {
                    return
                }
                let rawExpandedParams = rawCandidate.GetParameters()
                let rawExpandedIgnored = Math.Clamp(
                    trailingParameterCountToIgnore?(rawCandidate) ?? 0,
                    0,
                    rawExpandedParams.Length
                )
                let expandedExplicitBox = SelectMissingConstraintBox(
                    gmi,
                    rawExpandedParams,
                    rawExpandedIgnored,
                    argTypes,
                    expanded: true,
                    missingArgHierarchy
                )
                if !SatisfiesGenericConstraints(
                    gmi,
                    explicitTypeArgs.ToArray(),
                    resolvedTypeArgSymbols,
                    expandedExplicitBox
                ) {
                    return
                }
                candidate = cast[T](cast[MethodBase](closed))
            } else {
                return
            }
        }
        let inferredMethod MethodInfo? = rawCandidate as MethodInfo
        if explicitTypeArgs == nil && inferredMethod != nil && inferredMethod.IsGenericMethodDefinition {
            let mi = inferredMethod
            let symbolicTypeArgs = recoverTypeArgSymbols?(mi, true) ?? default(ImmutableArray[TypeSymbol?])
            if HasSymbolicInferenceConflict(symbolicTypeArgs) {
                return
            }
            var typeArgs []?Type = nil
            // CLR inference owns ordinary and method-group evidence. Only
            // withheld non-method-group arguments require symbolic-first closure.
            let useRecoveredInference = HasDeferredInferenceArgument(deferredInferenceArgs) &&
                !HasDeferredMethodGroupArgument(argTypes.Count, methodGroupArgumentCheck) &&
                TryRecoverErasedTypeArguments(mi, symbolicTypeArgs, projectTypeArgument, out typeArgs)
            if !useRecoveredInference &&
                !TryInferTypeArgumentsForExpandedParams(
                    mi,
                    argTypes,
                    argumentNames,
                    deferredInferenceArgs,
                    methodGroupInference,
                    methodGroupArgumentCheck,
                    out typeArgs,
                    trailingParameterCountToIgnore: trailingParameterCountToIgnore?(mi) ?? 0
                ) &&
                !TryRecoverErasedTypeArguments(mi, symbolicTypeArgs, projectTypeArgument, out typeArgs) ||
                typeArgs == nil {
                RecordFailedInference(mi, rawIgnored, argTypes, argumentNames, expanded: true, missingArgHierarchy)
                return
            }
            if projectTypeArgument != nil {
                for var t = 0; t < typeArgs.Length; t++ {
                    // Issue #2126: see the primary projection loop above — a
                    // resolution sentinel must be normalised to its erased
                    // `object` form rather than projected, or it throws a fatal
                    // GS9998 ICE when projected into a MetadataLoadContext.
                    typeArgs[t] = if IsResolutionSentinel(typeArgs[t]) {
                        (projectTypeArgument(typeof(object)) ?? typeof(object))
                    } else {
                        (projectTypeArgument(typeArgs[t]) ?? typeArgs[t])
                    }
                }
            }
            var closed MethodInfo?
            var recoveredSymbols = default(ImmutableArray[TypeSymbol?])
            try {
                closed = mi.MakeGenericMethod(typeArgs)
            } catch (ex ArgumentException) {
                recoveredSymbols = recoverTypeArgSymbols?(mi, true) ?? default(ImmutableArray[TypeSymbol?])
                if HasSymbolicInferenceConflict(recoveredSymbols) {
                    return
                }
                if TryCloseOverUserValueTypePlaceholders(mi, typeArgs, recoveredSymbols, out closed) {
                    paramTypeRewrite = RewriteUserValueTypePlaceholder
                } else if !TryCloseOverUserReferenceTypePlaceholders(mi, typeArgs, recoveredSymbols, out closed) {
                    RejectConstraintFailureOrThrowCompilerInvariant(
                        mi,
                        typeArgs,
                        recoveredSymbols,
                        ex,
                        missingArgHierarchy
                    )
                    return
                }
            }
            resolvedTypeArgSymbols = if recoveredSymbols.IsDefault {
                recoverTypeArgSymbols?(closed, true) ?? default(ImmutableArray[TypeSymbol?])
            } else {
                recoveredSymbols
            }
            if HasSymbolicInferenceConflict(resolvedTypeArgSymbols) {
                return
            }
            let rawExpandedInferredParams = rawCandidate.GetParameters()
            let rawExpandedInferredIgnored = Math.Clamp(
                trailingParameterCountToIgnore?(rawCandidate) ?? 0,
                0,
                rawExpandedInferredParams.Length
            )
            let expandedInferredBox = SelectMissingConstraintBox(
                mi,
                rawExpandedInferredParams,
                rawExpandedInferredIgnored,
                argTypes,
                expanded: true,
                missingArgHierarchy
            )
            if !SatisfiesGenericConstraints(mi, typeArgs, resolvedTypeArgSymbols, expandedInferredBox) {
                return
            }
            candidate = cast[T](cast[MethodBase](closed))
        }
        let unchangedCandidate = object.ReferenceEquals(candidate, rawCandidate)
        var parameters = if unchangedCandidate { rawParameters } else { candidate.GetParameters() }
        let ignoredTrailingParameters = if unchangedCandidate {
            rawIgnored
        } else {
            Math.Clamp(trailingParameterCountToIgnore?(candidate) ?? 0, 0, parameters.Length)
        }
        if ignoredTrailingParameters > 0 {
            parameters = parameters[.. ^ignoredTrailingParameters]
        }
        if parameters.Length == 0 {
            return
        }
        let paramsIndex = parameters.Length - 1
        if !IsParamsArrayParameter(parameters[paramsIndex]) {
            return
        }
        let elementType Type? = GetParamsElementClrType(parameters[paramsIndex].ParameterType)
        if elementType == nil {
            return
        }
        let names = argumentNames ?? Array.Empty[string?]()
        let hasNamed = HasAnyNamedArgument(names)
        var mapping = [argTypes.Count]int32
        if hasNamed {
            if !TryBuildNamedArgumentMapping(
                parameters,
                argTypes.Count,
                names,
                isExpanded: true,
                out var namedMapping
            ) {
                return
            }
            mapping = namedMapping
        } else {
            for var i = 0; i < argTypes.Count; i++ {
                mapping[i] = if i < paramsIndex { i } else { paramsIndex }
            }
        }
        if !hasNamed {
            for var i = argTypes.Count; i < paramsIndex; i++ {
                if !IsOptionalParameter(parameters[i]) {
                    return
                }
            }
        }
        let conversions = [argTypes.Count]ImplicitConversionKind
        let paramTypes = [argTypes.Count]Type
        for var i = 0; i < argTypes.Count; i++ {
            let slot = mapping[i]
            var target Type
            if slot == paramsIndex {
                target = elementType
            } else {
                target = parameters[slot].ParameterType
            }
            target = paramTypeRewrite?(target) ?? target
            paramTypes[i] = target
            if argTypes[i] == nil && methodGroupInference != nil && methodGroupArgumentCheck?(i) == true {
                if !ClrLoadContext.TryGetDelegateSignature(
                    target,
                    out var delegateParameters,
                    out var delegateReturn
                ) ||
                    !IsMethodGroupSignatureCompatible(
                        methodGroupInference(i, delegateParameters),
                        delegateParameters,
                        delegateReturn
                    ) {
                    return
                }
                conversions[i] = if delegateArgumentCheck?(
                    i,
                    target
                ) == ImplicitConversionKind.DelegateRefKindMismatch {
                    ImplicitConversionKind.DelegateRefKindMismatch
                } else {
                    ImplicitConversionKind.Identity
                }
                continue
            }
            var conv = if slot == paramsIndex {
                ClassifyImplicit(target, argTypes[i], supplementaryInterfaceCheck)
            } else {
                ClassifyArgumentAtParameter(parameters[slot], target, argTypes[i], supplementaryInterfaceCheck)
            }
            if (
                conv == ImplicitConversionKind.None &&
                    interpolatedStringArgs != nil &&
                    i < interpolatedStringArgs.Count &&
                    interpolatedStringArgs[i]
            ) {
                if InterpolatedStringHandlerInfo.IsHandlerType(target) {
                    conv = ImplicitConversionKind.InterpolatedStringHandler
                } else if IsFormattableStringTarget(target) {
                    conv = ImplicitConversionKind.InterpolatedStringToFormattable
                }
            }
            conv = RefineErasedTypeParameterConversion(
                conv,
                if symbolicArgTypes != nil && i < symbolicArgTypes.Count {
                    symbolicArgTypes[i]
                } else {
                    default(TypeSymbol?)
                },
                rawCandidate,
                slot,
                isExpanded: true,
                resolvedTypeArgSymbols: resolvedTypeArgSymbols
            )
            if conv == ImplicitConversionKind.None {
                conv = ClassifyMissingResult(missingArgHierarchy, i, argTypes[i], target)
            }
            let symbolicOpinion = symbolicArgumentConversionClassifier?(
                i,
                target,
                parameters[slot],
                resolvedTypeArgSymbols
            )
            let provenLambdaBody = symbolicOpinion == ImplicitConversionKind.ExplicitLambdaBodyApplicability
            if symbolicOpinion is {} symbolicConversion &&
                !provenLambdaBody &&
                symbolicConversion != ImplicitConversionKind.ContextualLambdaApplicability &&
                symbolicConversion != ImplicitConversionKind.MixedNilLambdaApplicability {
                if symbolicConversion == ImplicitConversionKind.None {
                    return
                }
                if symbolicConversion == ImplicitConversionKind.DelegateRefKindMismatch {
                    if conv != ImplicitConversionKind.Identity {
                        return
                    }
                    conv = ImplicitConversionKind.DelegateRefKindMismatch
                } else if symbolicConversion == ImplicitConversionKind.ContainerNullabilityMismatch {
                    if conv == ImplicitConversionKind.None {
                        RecordMissingHierarchy(
                            missingArgHierarchy,
                            argTypes[i],
                            missingArgHierarchy?.SourceArgumentType?(i),
                            target
                        )
                        return
                    }
                    conv = MarkContainerNullabilityMismatch(conv)
                } else if symbolicConversion == ImplicitConversionKind.UserDefinedConversionNullabilityMismatch {
                    conv = ImplicitConversionKind.UserDefinedConversionNullabilityMismatch
                } else {
                    conv = symbolicConversion
                }
            }
            // Issue #3989: the same second opinion the normal-form loop takes.
            // A `params object[]` slot is the common shape here, and it is a
            // genuine `object` element rather than an erased one, so the top-
            // level-`object` narrowing inside the callback keeps it applicable.
            if !provenLambdaBody &&
                conv is not(
                    ImplicitConversionKind.None or
                        ImplicitConversionKind.ArrayToSpan or
                        ImplicitConversionKind.ArrayToSpanBeforeSuspension
                ) &&
                erasedArgumentMismatchCheck != nil &&
                erasedArgumentMismatchCheck(i, target) &&
                !IsErasedGenericParameterSlot(rawCandidate, slot, explicitTypeArgIsGenuine) {
                return
            }
            if conv == ImplicitConversionKind.None {
                if structuralProjectionArgumentCheck != nil && structuralProjectionArgumentCheck(i, target) {
                    // Issue #4006: the same second opinion the normal-form
                    // loop now takes on this arm. The ADR-0148 callback asks
                    // the projection planner directly, which says yes for two
                    // constructed generics over one definition even where
                    // `Conversion` refuses the pair outright and would emit
                    // nothing.
                    if erasedArgumentMismatchCheck != nil &&
                        erasedArgumentMismatchCheck(i, target) &&
                        !IsErasedGenericParameterSlot(rawCandidate, slot, explicitTypeArgIsGenuine) {
                        return
                    }
                    conv = ImplicitConversionKind.StructuralProjection
                } else if openLiteralArgumentCheck?(i, target) == true &&
                    IsErasedGenericParameterSlot(rawCandidate, slot, explicitTypeArgIsGenuine) {
                    conv = ImplicitConversionKind.StructuralProjection
                } else if (
                    symbolicOpinion == ImplicitConversionKind.ContextualLambdaApplicability ||
                        symbolicOpinion == ImplicitConversionKind.MixedNilLambdaApplicability
                ) &&
                    IsErasedGenericParameterSlot(rawCandidate, slot, explicitTypeArgIsGenuine) {
                    conv = ImplicitConversionKind.DelegateReturnCovariance
                } else if provenLambdaBody {
                    conv = ImplicitConversionKind.DelegateReturnCovariance
                } else if symbolicOpinion == ImplicitConversionKind.MixedNilLambdaApplicability {
                    conv = ImplicitConversionKind.MixedNilLambdaApplicability
                } else {
                    RecordMissingHierarchy(
                        missingArgHierarchy,
                        argTypes[i],
                        missingArgHierarchy?.SourceArgumentType?(i),
                        target
                    )
                    return
                }
            }
            if conv != ImplicitConversionKind.None {
                let delegateFit = delegateArgumentCheck?(i, target)
                if !provenLambdaBody &&
                    delegateFit == ImplicitConversionKind.None &&
                    (
                        argTypes[i] is {} sourceDelegate &&
                            IsDelegateReturnNumericWidening(target, sourceDelegate) ||
                            !IsErasedGenericParameterSlot(rawCandidate, slot, explicitTypeArgIsGenuine)
                    ) {
                    return
                }
                if delegateFit == ImplicitConversionKind.DelegateRefKindMismatch {
                    conv = ImplicitConversionKind.DelegateRefKindMismatch
                }
            }
            conversions[i] = conv
            missingArgHierarchy?.AcceptArgument()
        }
        // When all arguments are purely positional, drop the mapping so the
        // existing ExpandParamsArguments fast path remains the canonical
        // post-resolution lowering (matches the prior signature).
        let storedMapping = if hasNamed { mapping } else { default([]?int32) }
        applicable.Add((candidate, conversions, paramTypes, storedMapping, true))
    }

    /// Issue #506 follow-up: infers method type arguments for an open generic
    /// candidate in `params T[]` expanded form. Each fixed leading
    /// parameter unifies against its positional/named argument; trailing
    /// positionals beyond the params index unify against the params element
    /// type. Returns `false` when any type parameter cannot
    /// be bound.
    private func TryInferTypeArgumentsForExpandedParams(
        openMethod MethodInfo,
        argTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        deferredInferenceArgs IReadOnlyList[bool]?,
        methodGroupInference((int32, IReadOnlyList[Type]) -> (Parameters[]Type, Return Type)?)?,
        methodGroupArgumentCheck((int32) -> bool)?,
        @NotNullWhen(true) out typeArgs []?Type,
        trailingParameterCountToIgnore int32 = 0
    ) bool {
        typeArgs = nil
        var parameters = openMethod.GetParameters()
        if trailingParameterCountToIgnore > 0 {
            parameters = parameters[.. ^Math.Min(trailingParameterCountToIgnore, parameters.Length)]
        }
        if parameters.Length == 0 {
            return false
        }
        let paramsIndex = parameters.Length - 1
        if !IsParamsArrayParameter(parameters[paramsIndex]) {
            return false
        }
        let elementType Type? = GetParamsElementClrType(parameters[paramsIndex].ParameterType)
        if elementType == nil {
            return false
        }
        let names = argumentNames ?? Array.Empty[string?]()
        let hasNamed = HasAnyNamedArgument(names)
        let typeParams = openMethod.GetGenericArguments()
        let bounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
        let collectedBounds = ClrInferenceBounds()
        var mapping []?int32 = nil
        if hasNamed && !TryBuildNamedArgumentMapping(parameters, argTypes.Count, names, isExpanded: true, out mapping) {
            return false
        }
        let TryGetTargetType = func(argumentIndex int32, @NotNullWhen(true) out targetType Type?) bool {
            let parameterIndex = mapping?[argumentIndex] ??
                (if argumentIndex < paramsIndex { argumentIndex } else { paramsIndex })
            targetType = if parameterIndex == paramsIndex {
                elementType
            } else {
                parameters[parameterIndex].ParameterType
            }
            return true
        }
        for var i = 0; i < argTypes.Count; i++ {
            if argTypes[i] == nil ||
                methodGroupArgumentCheck?(i) == true ||
                (deferredInferenceArgs != nil && i < deferredInferenceArgs.Count && deferredInferenceArgs[i]) {
                continue
            }
            if !TryGetTargetType(i, out var targetType) {
                return false
            }
            if !UnifyForInference(targetType, argTypes[i], bounds, ClrInferenceBoundKind.Lower, collectedBounds) {
                return false
            }
        }
        if methodGroupInference != nil && methodGroupArgumentCheck != nil {
            for var i = 0; i < argTypes.Count; i++ {
                if methodGroupArgumentCheck(i) {
                    if !TryGetTargetType(i, out var targetType) || targetType is not{} resolvedTarget {
                        return false
                    }
                    if !TryInferSingleCandidateMethodGroupArgument(
                        resolvedTarget,
                        i,
                        bounds,
                        collectedBounds,
                        methodGroupInference
                    ) {
                        TryInferMethodGroupArgument(resolvedTarget, i, bounds, collectedBounds, methodGroupInference)
                    }
                }
            }
        }
        let result = [typeParams.Length]Type
        for var i = 0; i < typeParams.Length; i++ {
            if !bounds.TryGetValue(typeParams[i], out var bound) {
                return false
            }
            result[i] = bound
        }
        typeArgs = result
        return true
    }

    /// Issue #343: returns `true` when any entry in
    /// [`argumentNames`](paramref) is non-null (i.e. the call site has at
    /// least one named argument).
    private func HasAnyNamedArgument(argumentNames IReadOnlyList[string?]?) bool {
        if argumentNames == nil {
            return false
        }
        for var i = 0; i < argumentNames.Count; i++ {
            if argumentNames[i] != nil {
                return true
            }
        }
        return false
    }

    /// Issue #343: matches positional and named arguments to a candidate's
    /// parameters, producing a per-source-index → parameter-position mapping.
    /// Returns `false` when the candidate is not applicable
    /// (unknown name, duplicate slot, or required slot left unfilled).
    internal func TryMapSourceArgumentsToParameters(
        parameters []ParameterInfo,
        call CallExpressionSyntax,
        offset int32,
        @NotNullWhen(true) out mapping []?int32
    ) bool {
        let argCount = call.Arguments.Count
        let effectiveParameters = if offset == 0 {
            parameters
        } else if parameters.Length >= offset {
            parameters[offset ..]
        } else {
            Array.Empty[ParameterInfo]()
        }
        let argumentNames = [argCount]string?
        for var i = 0; i < argCount; i++ {
            if call.Arguments[i] is NamedArgumentExpressionSyntax named {
                argumentNames[i] = named.NameToken.ValueText
            }
        }
        if !TryBuildNamedArgumentMapping(
            effectiveParameters,
            argCount,
            argumentNames,
            isExpanded: false,
            out var localMapping
        ) &&
            !TryBuildNamedArgumentMapping(
                effectiveParameters,
                argCount,
                argumentNames,
                isExpanded: true,
                out localMapping
            ) {
            mapping = nil
            return false
        }
        let mapped = localMapping
        if offset > 0 {
            for var i = 0; i < mapped.Length; i++ {
                mapped[i] += offset
            }
        }
        mapping = mapped
        return true
    }

    private func TryBuildNamedArgumentMapping(
        parameters []ParameterInfo,
        argCount int32,
        argumentNames IReadOnlyList[string?],
        @NotNullWhen(true) out mapping []?int32
    ) bool -> TryBuildNamedArgumentMapping(parameters, argCount, argumentNames, isExpanded: false, out mapping)

    private func TryBuildNamedArgumentMapping(
        parameters []ParameterInfo,
        argCount int32,
        argumentNames IReadOnlyList[string?],
        isExpanded bool,
        @NotNullWhen(true) out mapping []?int32
    ) bool {
        mapping = nil
        let paramsIndex = if isExpanded && parameters.Length > 0 && IsParamsArrayParameter(parameters[^1]) {
            parameters.Length - 1
        } else {
            -1
        }
        if argumentNames.Count < argCount || (argCount > parameters.Length && paramsIndex < 0) {
            return false
        }
        let result = [argCount]int32
        let filled = [parameters.Length]bool
        var paramsFilledByName = false
        // Positional arguments bind to their source index. Named arguments bind
        // by parameter name; a later positional is legal only when that natural
        // slot remains unfilled (C# 7.2 named-then-positional rule).
        for var i = 0; i < argCount; i++ {
            let name string? = argumentNames[i]
            let paramIndex = if name == nil {
                (if paramsIndex >= 0 && i >= paramsIndex { paramsIndex } else { i })
            } else {
                FindParameterIndex(parameters, name)
            }
            let repeatedExpandedArgument = paramsIndex >= 0 &&
                paramIndex == paramsIndex &&
                name == nil &&
                i >= paramsIndex &&
                !paramsFilledByName
            if paramIndex < 0 || paramIndex >= parameters.Length || (filled[paramIndex] && !repeatedExpandedArgument) {
                return false
            }
            result[i] = paramIndex
            filled[paramIndex] = true
            paramsFilledByName |= paramIndex == paramsIndex && name != nil
        }
        // Every unfilled parameter must be optional.
        for var i = 0; i < parameters.Length; i++ {
            if !filled[i] && i != paramsIndex && !IsOptionalParameter(parameters[i]) {
                return false
            }
        }
        mapping = result
        return true
    }

    private func ParameterNameMatches(
        parameterName string?,
        argumentName string,
        parameters []ParameterInfo
    ) bool -> parameterName != nil &&
        OverloadResolver.ClrParameterNameMatches(
            parameterName,
            argumentName,
            parameters.Select((parameter ParameterInfo) -> parameter.Name ?? string.Empty)
        )

    /// Issue #343: returns the index of the parameter whose name matches
    /// [`name`](paramref) (ordinal comparison), or -1 when no parameter
    /// has that name.
    private func FindParameterIndex(parameters []ParameterInfo, name string) int32 {
        for var i = 0; i < parameters.Length; i++ {
            if ParameterNameMatches(parameters[i].Name, name, parameters) {
                return i
            }
        }
        return -1
    }

    /// Issue #343: builds the parameter-order arg-type vector required by
    /// (cref:TryInferTypeArguments) when named arguments are present.
    /// Returns `false` when names cannot be matched to
    /// [`openMethod`](paramref)'s parameters.
    private func TryBuildOrderedArgTypesForInference(
        openMethod MethodInfo,
        argTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?],
        @NotNullWhen(true) out orderedArgTypes []?Type?
    ) bool {
        orderedArgTypes = nil
        let parameters = openMethod.GetParameters()
        if !TryBuildNamedArgumentMapping(parameters, argTypes.Count, argumentNames, out var mapping) {
            return false
        }
        // The inference helper only consumes the leading parameters whose count
        // equals argTypes.Count, in parameter order. Reorder argTypes so each
        // source argument's type lands at its target parameter position. Any
        // omitted optional slots in the middle break the leading-prefix
        // invariant; in that case fall back to the per-parameter-position
        // mapping and trim trailing nulls — TryInferTypeArguments expects
        // exactly argTypes.Count leading types.
        let perParam = [parameters.Length]Type?
        let filled = [parameters.Length]bool
        for var i = 0; i < argTypes.Count; i++ {
            perParam[mapping[i]] = argTypes[i]
            filled[mapping[i]] = true
        }
        // Inference only needs types for parameters that have an argument; the
        // helper accepts argTypes shorter than parameters.Length (with the
        // trailing parameters required to be optional). We compress filled
        // parameter positions into a leading prefix while preserving order.
        // When non-contiguous slots are filled (e.g. positional[0] + named at
        // slot 3 with slots 1,2 omitted), inference would have to skip the gaps
        // — but TryInferTypeArguments aligns position-by-position. To handle
        // gaps cleanly, build a contiguous leading-prefix view that uses each
        // filled parameter's type so per-position unification still aligns
        // correctly with the open candidate's parameter list, then close any
        // open type parameters that appeared only in gap positions.
        var leadingCount = 0
        for var i = 0; i < parameters.Length; i++ {
            if (filled[i]) {
                leadingCount = i + 1
            }
        }
        // Pad gap positions with the parameter's declared type so unification
        // is a no-op there (parameter unified against itself adds no new bound).
        let ordered = [leadingCount]Type?
        for var i = 0; i < leadingCount; i++ {
            ordered[i] = if filled[i] { perParam[i] } else { parameters[i].ParameterType }
        }
        orderedArgTypes = ordered
        return true
    }

    /// Issue #343: packages a per-source-index → parameter-position mapping
    /// into an (cref:ImmutableArray{Int32}) for the resolution result.
    /// Returns the default array when no named arguments were supplied.
    private func BuildMappingArray(mapping []?int32, argumentNames IReadOnlyList[string?]?) ImmutableArray[int32] {
        if mapping == nil || !HasAnyNamedArgument(argumentNames) {
            return default(ImmutableArray[int32])
        }
        return ImmutableArray.Create(mapping)
    }

    /// Determines whether every parameter from [`suppliedCount`](paramref)
    /// onward is optional (issue #321). Used to decide whether an overload with
    /// more parameters than supplied arguments can still apply by relying on the
    /// trailing parameters' compile-time default values.
    /// @param parameters The candidate's parameter list.
    /// @param suppliedCount The number of arguments supplied at the call site.
    /// @returns Whether all parameters past the supplied arguments are optional.
    private func TrailingParametersOptional(parameters []ParameterInfo, suppliedCount int32) bool {
        for var i = suppliedCount; i < parameters.Length; i++ {
            if !IsOptionalParameter(parameters[i]) {
                return false
            }
        }
        return true
    }

    internal func IsOptionalParameter(parameter ParameterInfo) bool {
        if parameter.IsOptional || parameter.HasDefaultValue {
            return true
        }
        for attribute in parameter.GetCustomAttributesData() {
            if (
                attribute.AttributeType.FullName is "System.Runtime.CompilerServices.DecimalConstantAttribute" or
                    "System.Runtime.CompilerServices.DateTimeConstantAttribute" or
                    "System.Runtime.InteropServices.OptionalAttribute"
            ) {
                return true
            }
        }
        return false
    }

    /// Applies the C# "better function member" ranking pass to the applicable
    /// candidate set, returning the unique best, an ambiguity, or "none".
    /// Always called with at least two applicable candidates.
    /// @remarks Issue #505 reworked this pass to match C# §7.5.3.2 semantics more
    /// faithfully:
    /// 1. Pairwise <em>domination</em> removes candidates for which some other candidate is strictly
    /// better. A candidate that is not strictly worse than any other survives. (The previous implementation
    /// required strict dominance over <em>every</em> other candidate, which incorrectly rejected
    /// non-generic vs generic ties where neither dominates by pure conversion-kind ranking.)
    /// 2. Among survivors, the standard tie-breakers run in C# order: fewer-parameters (fewer omitted
    /// optionals), more-specific parameter types, then non-generic-over-generic.
    /// Issue #506: the tuple carries an `IsExpanded` flag so the winning
    /// candidate's `params T[]`-expanded form is propagated to the
    /// caller through (cref:Result{T}.IsExpanded).
    private func RankApplicable[T MethodBase](
        applicable List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ],
        argTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        trailingParameterCountToIgnore((MethodBase) -> int32)?,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?,
        symbolicArgTypes IReadOnlyList[TypeSymbol]?,
        anonymousFunctionArgumentCheck((int32) -> bool)?,
        alreadyFilteredDeclaringTypes bool,
        hasParamsCollection bool,
        releasedContextualTie bool,
        releasedShapeProbe bool
    ) Result[T] {
        let ignoredTrailingParameterCounts = Dictionary[MethodBase, int32]()
        let IgnoredTrailingParameterCount = func(method T) int32 {
            if !ignoredTrailingParameterCounts.TryGetValue(method, out var count) {
                count = NormalizeIgnoredTrailingParameterCount(method, trailingParameterCountToIgnore?(method) ?? 0)
                ignoredTrailingParameterCounts.Add(method, count)
            }
            return count
        }
        let recoveredTypeArgsCache = Dictionary[(MethodInfo, bool), ImmutableArray[TypeSymbol?]]()
        let rankRecoverTypeArgSymbols(
            (MethodInfo, bool) -> ImmutableArray[TypeSymbol?]
        )? = if recoverTypeArgSymbols != nil {
            (method MethodInfo, isExpanded bool) -> {
                let key = (method, isExpanded)
                if !recoveredTypeArgsCache.TryGetValue(key, out var recovered) {
                    recovered = recoverTypeArgSymbols(method, isExpanded)
                    recoveredTypeArgsCache.Add(key, recovered)
                }
                return recovered
            }
        } else {
            nil
        }
        let parameterSymbolCache = Dictionary[(MethodBase, int32, bool), TypeSymbol]()
        let rankSymbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)? = if symbolicParameterType != nil {
            (method MethodBase, index int32, isExpanded bool) -> {
                let key = (method, index, isExpanded)
                if !parameterSymbolCache.TryGetValue(key, out var symbol) {
                    symbol = symbolicParameterType(method, index, isExpanded)
                    parameterSymbolCache.Add(key, symbol)
                }
                return symbol
            }
        } else {
            nil
        }
        let argumentTargetCache = Dictionary[(MethodBase, bool), ImmutableArray[TypeSymbol]]()
        let ArgumentTargets = func(method T, mapping []?int32, isExpanded bool, argumentCount int32) ImmutableArray[
            TypeSymbol
        ] {
            let key = (cast[MethodBase](method), isExpanded)
            if !argumentTargetCache.TryGetValue(key, out var targets) {
                targets = BuildArgumentSymbolicTargets(
                    method,
                    mapping,
                    isExpanded,
                    IgnoredTrailingParameterCount(method),
                    argumentCount,
                    rankSymbolicParameterType,
                    rankRecoverTypeArgSymbols,
                    argTypes
                )
                argumentTargetCache.Add(key, targets)
            }
            return targets
        }
        let expandedTargetCache = Dictionary[(MethodBase, bool), ImmutableArray[TypeSymbol]]()
        // Phase 1 — drop candidates that are strictly dominated by another.
        // C# §7.5.3.2: a candidate c is the best iff no other candidate is
        // strictly better than c. Equivalently, c survives iff for every other
        // candidate `other`, !IsStrictlyBetter(other, c).
        let nonDominated = List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]()
        for c in applicable {
            var dominated = false
            for other in applicable {
                if object.ReferenceEquals(c.Method, other.Method) {
                    continue
                }
                if IsAtLeastAsGoodAs(
                    other.Conversions,
                    other.ParamTypes,
                    c.Conversions,
                    c.ParamTypes,
                    argTypes,
                    ArgumentTargets(other.Method, other.Mapping, other.IsExpanded, other.ParamTypes.Length),
                    ArgumentTargets(c.Method, c.Mapping, c.IsExpanded, c.ParamTypes.Length),
                    symbolicArgTypes,
                    anonymousFunctionArgumentCheck,
                    hasParamsCollection
                ) {
                    dominated = true
                    break
                }
            }
            if !dominated {
                nonDominated.Add(c)
            }
        }
        if nonDominated.Count == 1 {
            return Result[T].Single(
                nonDominated[0].Method,
                BuildMappingArray(nonDominated[0].Mapping, argumentNames),
                nonDominated[0].IsExpanded
            )
        }
        var pool = if nonDominated.Count > 0 { nonDominated } else { applicable }
        // When argument target types are identical, the C# tie-breaks run in
        // Roslyn's order (CompareTiedFunctionForms); none can override better
        // conversions.
        if hasParamsCollection && pool.Count > 1 {
            let tiedPreferred = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]()
            for candidate in pool {
                var dominated = false
                for other in pool {
                    if object.ReferenceEquals(candidate.Method, other.Method) ||
                        !HaveIdenticalSymbolicTargets(
                            ArgumentTargets(
                                candidate.Method,
                                candidate.Mapping,
                                candidate.IsExpanded,
                                candidate.ParamTypes.Length
                            ),
                            ArgumentTargets(other.Method, other.Mapping, other.IsExpanded, other.ParamTypes.Length)
                        ) {
                        continue
                    }
                    let candidateDefaults = DefaultedParameterCount(
                        candidate.Method,
                        candidate.Mapping,
                        candidate.IsExpanded,
                        argTypes.Count
                    )
                    let otherDefaults = DefaultedParameterCount(
                        other.Method,
                        other.Mapping,
                        other.IsExpanded,
                        argTypes.Count
                    )
                    if CompareTiedFunctionForms(
                        IsGenericMethod(other.Method),
                        other.IsExpanded,
                        otherDefaults > 0,
                        IsGenericMethod(candidate.Method),
                        candidate.IsExpanded,
                        candidateDefaults > 0
                    ) > 0 {
                        dominated = true
                        break
                    }
                }
                if !dominated {
                    tiedPreferred.Add(candidate)
                }
            }
            // The tied-form rules aren't transitive across different parameter
            // counts (M<T>(T) > M<T>(T, int = 0) > M(int, ...int) > M<T>(T)).
            // When every candidate is beaten, C# reports CS0121; never let a
            // later phase pick one of them (#6852).
            if tiedPreferred.Count == 0 {
                return Result[T].AmbiguousResult(
                    pool
                        .Select(
                            (
                                item(
                                    Method T,
                                    Conversions[]ImplicitConversionKind,
                                    ParamTypes[]Type,
                                    Mapping[]?int32,
                                    IsExpanded bool
                                )
                            ) -> item.Method
                        )
                        .ToImmutableArray()
                )
            }
            if tiedPreferred.Count < pool.Count {
                pool = tiedPreferred
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // The legacy tie-break phases below assume equivalent argument targets.
        // A pair involving an expanded form with incomparable conversions must
        // not reach those phases: a smaller parameter count or a non-generic
        // method cannot win them (#6676).
        for candidate in pool {
            for other in pool {
                if hasParamsCollection &&
                    (candidate.IsExpanded || other.IsExpanded) &&
                    !HaveIdenticalSymbolicTargets(
                        ArgumentTargets(
                            candidate.Method,
                            candidate.Mapping,
                            candidate.IsExpanded,
                            candidate.ParamTypes.Length
                        ),
                        ArgumentTargets(other.Method, other.Mapping, other.IsExpanded, other.ParamTypes.Length)
                    ) {
                    return Result[T].AmbiguousResult(
                        pool
                            .Select(
                                (
                                    item(
                                        Method T,
                                        Conversions[]ImplicitConversionKind,
                                        ParamTypes[]Type,
                                        Mapping[]?int32,
                                        IsExpanded bool
                                    )
                                ) -> item.Method
                            )
                            .ToImmutableArray()
                    )
                }
            }
        }
        // For equally converted expanded forms, prefer the declaration with
        // more parameters when neither candidate omitted a fixed parameter.
        if hasParamsCollection && pool.Count > 1 {
            let preferred = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]()
            for candidate in pool {
                var dominated = false
                for other in pool {
                    if !candidate.IsExpanded ||
                        !other.IsExpanded ||
                        object.ReferenceEquals(candidate.Method, other.Method) ||
                        !HaveIdenticalSymbolicTargets(
                            ArgumentTargets(candidate.Method, candidate.Mapping, true, candidate.ParamTypes.Length),
                            ArgumentTargets(other.Method, other.Mapping, true, other.ParamTypes.Length)
                        ) {
                        continue
                    }
                    let candidateCount = candidate
                        .Method
                        .GetParameters()
                        .Length - IgnoredTrailingParameterCount(candidate.Method)
                    let otherCount = other.Method.GetParameters().Length - IgnoredTrailingParameterCount(other.Method)
                    if CountOmittedFixedParameters(candidateCount, candidate.Mapping, argTypes.Count) == 0 &&
                        CountOmittedFixedParameters(otherCount, other.Mapping, argTypes.Count) == 0 &&
                        otherCount > candidateCount {
                        dominated = true
                        break
                    }
                }
                if !dominated {
                    preferred.Add(candidate)
                }
            }
            if preferred.Count > 0 && preferred.Count < pool.Count {
                pool = preferred
            }
            if pool.Count == 1 {
                return Result[T].Single(pool[0].Method, BuildMappingArray(pool[0].Mapping, argumentNames), true)
            }
        }
        // Phase 2a — issue #327: prefer the candidate that does not rely on
        // omitted optional/default parameters (the smallest parameter count).
        // Matches C# §7.5.3.2's preference for the member with no extra
        // defaulted parameters.
        if pool.Count > 1 {
            var minParamCount = int32.MaxValue
            for candidate in pool {
                let parameterCount = candidate
                    .Method
                    .GetParameters()
                    .Length - IgnoredTrailingParameterCount(candidate.Method)
                minParamCount = Math.Min(minParamCount, parameterCount)
            }
            let fewestParams = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]()
            for candidate in pool {
                if candidate
                    .Method
                    .GetParameters()
                    .Length - IgnoredTrailingParameterCount(candidate.Method) == minParamCount {
                    fewestParams.Add(candidate)
                }
            }
            if fewestParams.Count >= 1 && fewestParams.Count < pool.Count {
                pool = fewestParams
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // Phase 2b — prefer the candidate whose parameter types are
        // "more specific" (parameter-by-parameter assignability — a less
        // derived type is implicitly assignable from a more derived one).
        if pool.Count > 1 && argTypes.Count > 0 {
            let mostSpecific = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]()
            for candidate in pool {
                var atLeastAsSpecific = true
                for other in pool {
                    if !object.ReferenceEquals(candidate.Method, other.Method) &&
                        !IsAtLeastAsSpecific(
                            candidate.Method,
                            other.Method,
                            IgnoredTrailingParameterCount(candidate.Method),
                            IgnoredTrailingParameterCount(other.Method),
                            candidate.IsExpanded,
                            other.IsExpanded,
                            candidate.Mapping,
                            other.Mapping,
                            argTypes.Count,
                            rankSymbolicParameterType,
                            rankRecoverTypeArgSymbols,
                            hasParamsCollection,
                            !hasParamsCollection &&
                                (
                                    releasedContextualTie ||
                                        HaveMatchingStorageTargets(candidate.ParamTypes, other.ParamTypes, argTypes)
                                )
                        ) {
                        atLeastAsSpecific = false
                        break
                    }
                }
                if atLeastAsSpecific {
                    mostSpecific.Add(candidate)
                }
            }
            if mostSpecific.Count >= 1 && mostSpecific.Count < pool.Count {
                pool = mostSpecific
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // Phase 2c — issue #505: prefer a non-generic candidate over a generic
        // one when the candidates are otherwise tied. Matches C# §7.5.3.2:
        // "If MP is a non-generic method and MQ is a generic method, then MP
        // is better than MQ." Without this tie-break, xUnit-style helpers like
        // `Assert.Equal<T>(T, T)` collide with the non-generic
        // `Assert.Equal(string, string)` overload for two string arguments. As in C#, the rule only separates
        // candidates with the same argument targets: a generic candidate that converts the arguments to other
        // types is not worse for being generic (#6805).
        if pool.Count > 1 {
            let kept = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]()
            for candidate in pool {
                if !IsGenericMethod(candidate.Method) {
                    kept.Add(candidate)
                }
            }
            let nonGenericCount = kept.Count
            for candidate in pool {
                if IsGenericMethod(candidate.Method) &&
                    (
                        nonGenericCount == 0 ||
                            !kept
                                .Take(nonGenericCount)
                                .Any(
                                    (
                                        other(
                                            Method T,
                                            Conversions[]ImplicitConversionKind,
                                            ParamTypes[]Type,
                                            Mapping[]?int32,
                                            IsExpanded bool
                                        )
                                    ) -> (
                                        !hasParamsCollection &&
                                            (
                                                releasedContextualTie ||
                                                    releasedShapeProbe &&
                                                    HaveDifferentLambdaInputs(
                                                        candidate.ParamTypes,
                                                        other.ParamTypes,
                                                        anonymousFunctionArgumentCheck
                                                    ) ||
                                                    HaveMatchingStorageTargets(
                                                        candidate.ParamTypes,
                                                        other.ParamTypes,
                                                        argTypes
                                                    )
                                            )
                                    ) ||
                                        HaveIdenticalSymbolicTargets(
                                            ArgumentTargets(
                                                candidate.Method,
                                                candidate.Mapping,
                                                candidate.IsExpanded,
                                                candidate.ParamTypes.Length
                                            ),
                                            ArgumentTargets(
                                                other.Method,
                                                other.Mapping,
                                                other.IsExpanded,
                                                other.ParamTypes.Length
                                            )
                                        )
                                )
                    ) {
                    kept.Add(candidate)
                }
            }
            if kept.Count >= 1 && kept.Count < pool.Count {
                pool = kept
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // Phase 2d — issue #530: when multiple candidates survive with identical
        // parameter types but different declaring types (e.g. Task<T>.GetAwaiter()
        // vs. inherited Task.GetAwaiter()), prefer the most-derived declaring type.
        // This mirrors C#'s "method hiding" rule: a derived-class method hides any
        // base-class method with the same signature.
        if pool.Count > 1 && !alreadyFilteredDeclaringTypes {
            let mostDerived = FilterToMostDerivedDeclaringType(pool)
            if mostDerived.Count >= 1 && mostDerived.Count < pool.Count {
                pool = mostDerived
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // Phase 2e — issue #750 / ADR-0088: when two open generic candidates
        // have already been closed and both apply, prefer the one whose
        // generic-parameter constraints are strictly more specific
        // (struct > class > no constraint, per ADR-0088 §2). This is the
        // pure-overload tie-break that lets `Map<T>(T?, …) where T : class`
        // and `Map<T>(T?, …) where T : struct` co-exist on the same name —
        // mirroring C# §11.6.4.6 which uses constraints as the final ranking
        // axis after parameter shape and arity.
        // Issue #6854: constraints rank only candidates with the same open
        // signature in the modern pass. The released pass also retains the old
        // constraint tie-break after matching by-ref storage has been established.
        if pool.Count > 1 {
            let mostConstrained = pool
                .Where(
                    (
                        w(
                            Method T,
                            Conversions[]ImplicitConversionKind,
                            ParamTypes[]Type,
                            Mapping[]?int32,
                            IsExpanded bool
                        )
                    ) -> pool
                        .All(
                            (
                                o(
                                    Method T,
                                    Conversions[]ImplicitConversionKind,
                                    ParamTypes[]Type,
                                    Mapping[]?int32,
                                    IsExpanded bool
                                )
                            ) -> object.ReferenceEquals(w.Method, o.Method) ||
                                CompareConstraintSpecificity(w.Method, o.Method) >= 0 ||
                                !HaveSameOpenSignature(w.Method, o.Method) &&
                                (
                                    hasParamsCollection ||
                                        !HaveMatchingStorageTargets(w.ParamTypes, o.ParamTypes, argTypes)
                                )
                        )
                )
                .ToList()
            if mostConstrained.Count >= 1 && mostConstrained.Count < pool.Count {
                pool = mostConstrained
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // Phase 2f — issue #2172: when an argument is a task-returning lambda
        // (its natural delegate type returns Task/Task<T>), prefer the candidate
        // whose OPEN delegate parameter is shaped Func<Task<TResult>> (binding
        // the whole task to a Task-typed delegate result) over one shaped
        // Func<TResult> (binding the whole task to a bare method type parameter).
        // Both close to the same Func<Task<X>> after inference — e.g.
        // Task.Run<TResult>(Func<TResult>) with TResult = Task<X> versus
        // Task.Run<TResult>(Func<Task<TResult>>) with TResult = X — so neither
        // dominates on conversion kind and the earlier tie-breaks cannot choose.
        // This mirrors C#'s preference for the task-returning delegate overload
        // for an async/task-returning lambda argument. Generalised: it fires for
        // ANY overload set differing by Func<X> vs Func<Task<X>> at a slot whose
        // argument is a task-returning delegate, not just Task.Run.
        if pool.Count > 1 {
            let preferred = PreferTaskShapedDelegateForTaskLambda(pool, argTypes)
            if preferred.Count >= 1 && preferred.Count < pool.Count {
                pool = preferred
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // Issue #4421: when candidates remain tied and an argument omits `in`
        // (its source type is not ByRef), prefer a by-value parameter over a
        // by-reference parameter, matching C# §12.6.4.3.
        if pool.Count > 1 && argTypes.Count > 0 {
            let preferredByValue = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ](pool.Count)
            for candidate in pool {
                var dominated = false
                for other in pool {
                    if object.ReferenceEquals(candidate.Method, other.Method) {
                        continue
                    }
                    if IsBetterOmittedByRefPassingMode(
                        other.Method,
                        other.Conversions,
                        other.ParamTypes,
                        other.Mapping,
                        candidate.Method,
                        candidate.Conversions,
                        candidate.ParamTypes,
                        candidate.Mapping,
                        argTypes
                    ) {
                        dominated = true
                        break
                    }
                }
                if !dominated {
                    preferredByValue.Add(candidate)
                }
            }
            if preferredByValue.Count >= 1 && preferredByValue.Count < pool.Count {
                pool = preferredByValue
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // C# 13 compares the collection carriers only after the other tie-breaks.
        if pool.Count > 1 {
            let preferred = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]()
            for candidate in pool {
                var dominated = false
                if candidate.IsExpanded {
                    for other in pool {
                        if other.IsExpanded &&
                            !object.ReferenceEquals(candidate.Method, other.Method) &&
                            BetterExpandedSpanCollection(
                                other.Method,
                                other.ParamTypes,
                                other.Mapping,
                                IgnoredTrailingParameterCount(other.Method),
                                candidate.Method,
                                candidate.ParamTypes,
                                candidate.Mapping,
                                IgnoredTrailingParameterCount(candidate.Method),
                                rankSymbolicParameterType,
                                rankRecoverTypeArgSymbols,
                                expandedTargetCache
                            ) {
                            dominated = true
                            break
                        }
                    }
                }
                if !dominated {
                    preferred.Add(candidate)
                }
            }
            if preferred.Count > 0 && preferred.Count < pool.Count {
                pool = preferred
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // Phase 2g — the full NuGet transitive closure can surface the exact
        // same method more than once: e.g. `MemoryExtensions.AsSpan` reachable
        // via both `System.Memory` and a type-forwarding facade, or
        // `ConfigureAwait`/`WithCancellation`/`GetValueOrDefault` reachable via
        // multiple reference assemblies. Those duplicates are genuinely
        // interchangeable (identical declaring type, name, generic arity, and
        // parameter types), so collapse them to a single representative rather
        // than reporting a spurious ambiguity. Distinct real overloads (e.g.
        // `Ceiling(Decimal)` vs `Ceiling(Double)`) differ in parameter types
        // and are never collapsed.
        if pool.Count > 1 {
            let deduped = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ](pool.Count)
            for candidate in pool {
                var isDuplicate = false
                for kept in deduped {
                    if AreInterchangeableDuplicates(
                        kept.Method,
                        kept.ParamTypes,
                        candidate.Method,
                        candidate.ParamTypes,
                        kept.IsExpanded,
                        candidate.IsExpanded,
                        rankSymbolicParameterType,
                        rankRecoverTypeArgSymbols
                    ) {
                        isDuplicate = true
                        break
                    }
                }
                if !isDuplicate {
                    deduped.Add(candidate)
                }
            }
            if deduped.Count < pool.Count {
                pool = deduped
            }
            if pool.Count == 1 {
                return Result[T].Single(
                    pool[0].Method,
                    BuildMappingArray(pool[0].Mapping, argumentNames),
                    pool[0].IsExpanded
                )
            }
        }
        // If nothing dominated above, report the surviving pool as ambiguous.
        let ambiguous = pool
            .Select(
                (
                    c(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
                ) -> c.Method
            )
            .ToImmutableArray()
        return Result[T].AmbiguousResult(ambiguous)
    }

    private func BetterExpandedSpanCollection(
        better MethodBase,
        betterTypes []Type,
        betterMapping []?int32,
        betterIgnored int32,
        worse MethodBase,
        worseTypes []Type,
        worseMapping []?int32,
        worseIgnored int32,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?,
        expandedTargetCache Dictionary[(MethodBase, bool), ImmutableArray[TypeSymbol]]
    ) bool {
        let betterParams = better.GetParameters()
        let worseParams = worse.GetParameters()
        let betterIndex = betterParams.Length - betterIgnored - 1
        let worseIndex = worseParams.Length - worseIgnored - 1
        if betterIndex < 0 ||
            worseIndex < 0 ||
            betterTypes.Length != worseTypes.Length ||
            !IsParamsArrayParameter(betterParams[betterIndex]) ||
            !IsParamsArrayParameter(worseParams[worseIndex]) {
            return false
        }
        if betterIndex != worseIndex {
            return false
        }
        for var i = 0; i < betterTypes.Length; i++ {
            if ((betterMapping?[i] ?? i) >= betterIndex) != ((worseMapping?[i] ?? i) >= worseIndex) {
                return false
            }
        }
        let ExpandedTargets = func(method MethodBase, index int32, mapping []?int32, count int32) ImmutableArray[
            TypeSymbol
        ] {
            let key = (method, true)
            if !expandedTargetCache.TryGetValue(key, out var targets) {
                targets = BuildExpandedSymbolicTargets(
                    method,
                    index,
                    mapping,
                    count,
                    symbolicParameterType,
                    recoverTypeArgSymbols
                )
                expandedTargetCache.Add(key, targets)
            }
            return targets
        }
        return PreferExpandedCarrier(
            betterParams[betterIndex].ParameterType,
            worseParams[worseIndex].ParameterType,
            ExpandedTargets(better, betterIndex, betterMapping, betterTypes.Length),
            ExpandedTargets(worse, worseIndex, worseMapping, worseTypes.Length)
        )
    }

    private func CountOmittedFixedParameters(parameterCount int32, mapping []?int32, argumentCount int32) int32 {
        let fixedCount = Math.Max(0, parameterCount - 1)
        let used = [fixedCount]bool
        for var i = 0; i < argumentCount; i++ {
            let slot = mapping?[i] ?? i
            if slot < fixedCount {
                used[slot] = true
            }
        }
        var omitted = 0
        for value in used {
            if !value {
                omitted++
            }
        }
        return omitted
    }

    private func BuildArgumentSymbolicTargets(
        method MethodBase,
        mapping []?int32,
        isExpanded bool,
        ignored int32,
        argumentCount int32,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?,
        argTypes IReadOnlyList[Type?]
    ) ImmutableArray[TypeSymbol] {
        let result = ImmutableArray.CreateBuilder[TypeSymbol](argumentCount)
        let parameters = method.GetParameters()
        let paramsIndex = parameters.Length - ignored - 1
        var expandedElement TypeSymbol? = nil
        for var i = 0; i < argumentCount; i++ {
            if object.ReferenceEquals(argTypes[i], InlineOutVarArgumentType) {
                // The selected parameter supplies this storage type; it does not rank the overloads.
                result.Add(TypeSymbol.Void)
                continue
            }
            let slot = MapArgumentToParameter(mapping, i, paramsIndex, isExpanded)
            if isExpanded && slot == paramsIndex {
                expandedElement ??= VariadicCarriers.GetElementType(
                    GetExpandedCarrierSymbol(method, slot, symbolicParameterType, recoverTypeArgSymbols, true)
                )
                result.Add(expandedElement)
            } else {
                let target = GetExpandedCarrierSymbol(
                    method,
                    slot,
                    symbolicParameterType,
                    recoverTypeArgSymbols,
                    isExpanded
                )
                if parameters[slot].ParameterType.IsByRef && target is ByRefTypeSymbol byRef {
                    // Storage applicability and ref-kind have already been checked.
                    // Closed and symbolically substituted parameters must rank the same pointee.
                    result.Add(byRef.PointeeType)
                } else {
                    result.Add(target)
                }
            }
        }
        return result.MoveToImmutable()
    }

    private func BuildExpandedSymbolicTargets(
        method MethodBase,
        paramsIndex int32,
        mapping []?int32,
        argumentCount int32,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?
    ) ImmutableArray[TypeSymbol] {
        let result = ImmutableArray.CreateBuilder[TypeSymbol]()
        let used = [paramsIndex]bool
        let carrier = GetExpandedCarrierSymbol(method, paramsIndex, symbolicParameterType, recoverTypeArgSymbols)
        let element = VariadicCarriers.GetElementType(carrier)
        for var i = 0; i < argumentCount; i++ {
            let slot = MapArgumentToParameter(mapping, i, paramsIndex, true)
            if slot == paramsIndex {
                result.Add(element)
            } else {
                used[slot] = true
                result.Add(GetExpandedCarrierSymbol(method, slot, symbolicParameterType, recoverTypeArgSymbols))
            }
        }
        for var i = 0; i < paramsIndex; i++ {
            if !used[i] {
                result.Add(GetExpandedCarrierSymbol(method, i, symbolicParameterType, recoverTypeArgSymbols))
            }
        }
        result.Add(carrier)
        return result.ToImmutable()
    }

    private func GetExpandedCarrierSymbol(
        method MethodBase,
        index int32,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?,
        isExpanded bool = true
    ) TypeSymbol -> GetExpandedCarrierSymbolCore(
        method,
        index,
        symbolicParameterType,
        recoverTypeArgSymbols,
        isExpanded
    ).StripReferenceNullability(deep: true)

    // Betterness ignores reference nullability (C# §12.6.4.3), so ranking reads
    // these symbols through GetExpandedCarrierSymbol, which strips it.
    private func GetExpandedCarrierSymbolCore(
        method MethodBase,
        index int32,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?,
        isExpanded bool
    ) TypeSymbol {
        if symbolicParameterType != nil {
            return symbolicParameterType(method, index, isExpanded)
        }
        if method is MethodInfo{IsGenericMethod: true} genericMethod && recoverTypeArgSymbols != nil {
            let symbols = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(
                genericMethod,
                recoverTypeArgSymbols(genericMethod, isExpanded)
            )
            if !symbols.IsDefaultOrEmpty {
                let openMethod = genericMethod.GetGenericMethodDefinition()
                return MemberLookup.GetClrOpenParameterTypeSymbol(
                    openMethod.GetParameters()[index],
                    nil,
                    ImmutableArray[TypeSymbol].Empty,
                    openMethod,
                    symbols
                )
            }
        }
        return ClrNullability.GetParameterTypeSymbol(method.GetParameters()[index])
    }

    internal func HaveIdenticalSymbolicTargets(
        first ImmutableArray[TypeSymbol],
        second ImmutableArray[TypeSymbol]
    ) bool {
        if first.IsDefault || second.IsDefault || first.Length != second.Length {
            return false
        }
        for var i = 0; i < first.Length; i++ {
            if first[i] == TypeSymbol.Error ||
                second[i] == TypeSymbol.Error ||
                !ConversionMetadataHelpers.AreSameTypeIdentity(first[i], second[i]) {
                return false
            }
        }
        return true
    }

    private func HaveMatchingStorageTargets(left []Type, right []Type, sources IReadOnlyList[Type?]) bool {
        var storage = false
        for var i = 0; i < left.Length; i++ {
            if !left[i].IsByRef && !right[i].IsByRef {
                continue
            }
            if !left[i].IsByRef ||
                !right[i].IsByRef ||
                (
                    !object.ReferenceEquals(sources[i], InlineOutVarArgumentType) &&
                        !ClrTypeUtilities.AreSame(left[i], right[i])
                ) {
                return false
            }
            storage = true
        }
        return storage
    }

    private func HaveDifferentLambdaInputs(left []Type, right []Type, contextual((int32) -> bool)?) bool {
        for var i = 0; i < left.Length; i++ {
            if contextual?(i) != true ||
                !ClrLoadContext.TryGetDelegateSignature(left[i], out var leftInputs, out _) ||
                !ClrLoadContext.TryGetDelegateSignature(right[i], out var rightInputs, out _) ||
                leftInputs.Length != rightInputs.Length {
                continue
            }
            for var p = 0; p < leftInputs.Length; p++ {
                if !ClrTypeUtilities.AreSame(leftInputs[p], rightInputs[p]) {
                    return true
                }
            }
        }
        return false
    }

    private func IsReferenceElementArray(carrier Type) bool {
        if !carrier.IsSZArray {
            return false
        }
        let element = carrier.GetElementType()
        return element != nil &&
            !element.IsValueType &&
            !element.IsGenericParameter &&
            !element.IsPointer &&
            !element.IsByRef
    }

    internal func PreferExpandedCarrier(
        betterCarrier Type,
        worseCarrier Type,
        betterTargets ImmutableArray[TypeSymbol],
        worseTargets ImmutableArray[TypeSymbol]
    ) bool {
        // The targets end with the carrier; every preceding target must match.
        if betterTargets.IsDefaultOrEmpty ||
            worseTargets.IsDefaultOrEmpty ||
            !HaveIdenticalSymbolicTargets(
                betterTargets.RemoveAt(betterTargets.Length - 1),
                worseTargets.RemoveAt(worseTargets.Length - 1)
            ) {
            return false
        }
        let betterSymbol = betterTargets[^1]
        let worseSymbol = worseTargets[^1]
        if betterSymbol == TypeSymbol.Error ||
            worseSymbol == TypeSymbol.Error ||
            ConversionMetadataHelpers.AreSameTypeIdentity(betterSymbol, worseSymbol) {
            return false
        }
        let betterName = if betterCarrier.IsGenericType {
            betterCarrier.GetGenericTypeDefinition().FullName
        } else {
            nil
        }
        let worseName = if worseCarrier.IsGenericType { worseCarrier.GetGenericTypeDefinition().FullName } else { nil }
        let betterIsSpan = betterName is "System.ReadOnlySpan`1" or "System.Span`1"
        let worseIsSpan = worseName is "System.ReadOnlySpan`1" or "System.Span`1"
        if !betterIsSpan && !worseIsSpan {
            // C# ranks reference-element array carriers by CLR array covariance
            // (`List<T>[]` over `IEnumerable<T>[]`, `string[][]` over `object[][]`).
            // Only a nominal reference relation between the elements counts, never a
            // projection or user-defined conversion.
            if IsReferenceElementArray(betterCarrier) && IsReferenceElementArray(worseCarrier) {
                let betterElement = VariadicCarriers.GetElementType(betterSymbol)
                let worseElement = VariadicCarriers.GetElementType(worseSymbol)
                return Conversion.IsVarianceArgumentCompatible(
                    betterElement,
                    worseElement,
                    allowPlatformNilCheck: true
                ) &&
                    !Conversion.IsVarianceArgumentCompatible(worseElement, betterElement, allowPlatformNilCheck: true)
            }
            return Conversion.ClassifyNonStructural(betterSymbol, worseSymbol).IsImplicit &&
                !Conversion.ClassifyNonStructural(worseSymbol, betterSymbol).IsImplicit
        }
        if !ConversionMetadataHelpers.AreSameTypeIdentity(
            VariadicCarriers.GetElementType(betterSymbol),
            VariadicCarriers.GetElementType(worseSymbol)
        ) {
            return false
        }
        return betterName == "System.ReadOnlySpan`1" &&
            worseName == "System.Span`1" ||
            (betterName is "System.ReadOnlySpan`1" or "System.Span`1") &&
            (
                worseCarrier.IsArray ||
                    worseName is "System.Collections.Generic.IEnumerable`1" or
                    "System.Collections.Generic.IReadOnlyCollection`1" or
                    "System.Collections.Generic.IReadOnlyList`1" or
                    "System.Collections.Generic.ICollection`1" or
                    "System.Collections.Generic.IList`1"
            )
    }

    /// Determines whether two applicable candidates are the same logical method
    /// surfaced twice through the reference closure (identical declaring type,
    /// name, generic arity, and resolved parameter types). Such duplicates arise
    /// from type-forwarding facades / duplicated reference assemblies and are
    /// interchangeable, so overload resolution collapses them instead of
    /// reporting a spurious ambiguity. Cross-reflection-context type identity is
    /// compared with (cref:ClrTypeUtilities.AreSame(Type, Type)), which
    /// matches by assembly-agnostic full name.
    private func AreInterchangeableDuplicates(
        a MethodBase?,
        aParamTypes []?Type,
        b MethodBase?,
        bParamTypes []?Type,
        aExpanded bool,
        bExpanded bool,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?
    ) bool {
        if a == nil || b == nil || aParamTypes == nil || bParamTypes == nil {
            return false
        }
        if !string.Equals(a.Name, b.Name, StringComparison.Ordinal) {
            return false
        }
        if !ClrTypeUtilities.AreSame(a.DeclaringType, b.DeclaringType) {
            return false
        }
        if GetGenericArity(a) != GetGenericArity(b) {
            return false
        }
        var sameModule = false
        try {
            let mvid = a.Module.ModuleVersionId
            sameModule = mvid != Guid.Empty && mvid == b.Module.ModuleVersionId
            if sameModule && a.MetadataToken != b.MetadataToken {
                return false
            }
            if !sameModule && !AreFrameworkContractAndImplementation(a.Module.Assembly, b.Module.Assembly) {
                return false
            }
        } catch (ex Exception) when ex is InvalidOperationException ||
            ex is NotSupportedException ||
            IsMetadataLoadFailure(ex) {
            return false
        }
        try {
            if !sameModule && !HaveSameOpenSignature(a, b) {
                return false
            }
        } catch (ex Exception) when ex is InvalidOperationException ||
            ex is NotSupportedException ||
            IsMetadataLoadFailure(ex) {
            return false
        }
        let aParameters = a.GetParameters()
        let bParameters = b.GetParameters()
        if aParameters.Length != bParameters.Length {
            return false
        }
        let aTargets = ImmutableArray.CreateBuilder[TypeSymbol](aParameters.Length)
        let bTargets = ImmutableArray.CreateBuilder[TypeSymbol](bParameters.Length)
        for var i = 0; i < aParameters.Length; i++ {
            if !ClrTypeUtilities.IsSameAsCore(aParameters[i].ParameterType, bParameters[i].ParameterType, a, b) {
                return false
            }
            aTargets.Add(GetExpandedCarrierSymbol(a, i, symbolicParameterType, recoverTypeArgSymbols, aExpanded))
            bTargets.Add(GetExpandedCarrierSymbol(b, i, symbolicParameterType, recoverTypeArgSymbols, bExpanded))
        }
        return HaveIdenticalSymbolicTargets(aTargets.MoveToImmutable(), bTargets.MoveToImmutable())
    }

    // A framework type can surface from a reference contract and from the
    // runtime assembly that implements it (`System.Xml.XDocument` and
    // `System.Private.Xml.Linq`, or a contract and CoreLib). Both copies are
    // the same definition when both assemblies are framework assemblies.
    private func AreFrameworkContractAndImplementation(a Assembly, b Assembly) bool ->
    IsFrameworkAssembly(a.GetName()) && IsFrameworkAssembly(b.GetName())

    private func IsFrameworkAssembly(name AssemblyName) bool {
        let token = name.GetPublicKeyToken()
        if token == nil || name.Name?.StartsWith("System.", StringComparison.Ordinal) != true {
            return false
        }
        let hex = Convert.ToHexString(token)
        return hex == "7CEC85D7BEA7798E" || hex == "B03F5F7F11D50A3A" || hex == "CC7B13FFCD2DDD51"
    }

    private func HaveSameOpenSignature(a MethodBase, b MethodBase) bool {
        let openA = GetOpenMethodDefinition(a)
        let openB = GetOpenMethodDefinition(b)
        if openA == nil || openB == nil || openA.IsStatic != openB.IsStatic {
            return false
        }
        let parametersA = openA.GetParameters()
        let parametersB = openB.GetParameters()
        if parametersA.Length != parametersB.Length {
            return false
        }
        for var i = 0; i < parametersA.Length; i++ {
            if !ClrTypeUtilities.IsSameAsCore(
                parametersA[i].ParameterType,
                parametersB[i].ParameterType,
                openA,
                openB
            ) {
                return false
            }
        }
        if openA is MethodInfo methodA && openB is MethodInfo methodB {
            return ClrTypeUtilities.IsSameAsCore(methodA.ReturnType, methodB.ReturnType, openA, openB)
        }
        return openA is ConstructorInfo && openB is ConstructorInfo
    }

    private func GetOpenMethodDefinition(method MethodBase) MethodBase? {
        var result = method
        if result is MethodInfo mapped && ClrTypeUtilities.TryGetMappedOpenMethod(mapped, out var openMethod) {
            result = openMethod
        }
        if result.DeclaringType is {} declaring && declaring.IsConstructedGenericType {
            let flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Instance
            if ClrTypeUtilities.FindMetadataDefinition(
                declaring.GetGenericTypeDefinition(),
                result,
                flags
            ) is MethodBase definition {
                result = definition
            } else {
                return nil
            }
        }
        if result is MethodInfo info && info.IsGenericMethod && !info.IsGenericMethodDefinition {
            return info.GetGenericMethodDefinition()
        }
        return result
    }

    /// Returns the generic arity of a method (the number of its generic type
    /// parameters), or `0` for a non-generic method.
    private func GetGenericArity(method MethodBase?) int32 {
        if method == nil || !method.IsGenericMethod {
            return 0
        }
        try {
            return method.GetGenericArguments().Length
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return 0
        }
    }

    /// Issue #2172: narrows [`pool`](paramref) to prefer, for each argument
    /// slot whose argument is a task-returning delegate (a lambda whose natural
    /// return type is `Task`/`Task<T>`), the candidates whose
    /// OPEN delegate parameter at that slot is shaped `Func<Task<TResult>>`
    /// over those shaped `Func<TResult>`. Only narrows when the pool
    /// genuinely splits into both shapes at such a slot, so non-task-lambda calls
    /// and single-shape overload sets are unaffected. Returns the (possibly
    /// unchanged) surviving list.
    private func PreferTaskShapedDelegateForTaskLambda[T MethodBase](
        pool List[(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)],
        argTypes IReadOnlyList[Type?]?
    ) List[(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)] {
        if argTypes == nil || argTypes.Count == 0 {
            return pool
        }
        var current = pool
        for var argIndex = 0; argIndex < argTypes.Count; argIndex++ {
            if current.Count <= 1 {
                break
            }
            // The argument must itself be a task-returning delegate value
            // (an async / task-returning lambda's natural Func<...> type).
            if !IsTaskReturningDelegate(argTypes[argIndex]) {
                continue
            }
            let taskShaped = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ](current.Count)
            var bareTypeParam = false
            for c in current {
                switch ClassifyOpenDelegateReturnShape(c.Method, c.Mapping, argIndex) {
                    case TaskLambdaDelegateShape.TaskShaped {
                        taskShaped.Add(c)
                    }
                    case TaskLambdaDelegateShape.BareTypeParameter {
                        bareTypeParam = true
                    }
                    default {
                        // Neither shape — keep it eligible so an unrelated
                        // sibling overload is never silently dropped.
                        taskShaped.Add(c)
                    }
                }
            }
            // Only narrow when the split is a genuine Func<Task<X>> vs Func<X>
            // discrimination (at least one of each) — otherwise leave the pool
            // untouched.
            if bareTypeParam && taskShaped.Count >= 1 && taskShaped.Count < current.Count {
                current = taskShaped
            }
        }
        return current
    }

    /// Issue #2172: classifies the OPEN (generic-definition) delegate parameter
    /// bound to argument [`argIndex`](paramref) as either
    /// (cref:TaskLambdaDelegateShape.TaskShaped) (its delegate return type
    /// is `Task`/`Task<...>`, i.e. `Func<Task<TResult>>`),
    /// (cref:TaskLambdaDelegateShape.BareTypeParameter) (its delegate
    /// return type is a bare method type parameter, i.e. `Func<TResult>`),
    /// or (cref:TaskLambdaDelegateShape.Other).
    private func ClassifyOpenDelegateReturnShape[T MethodBase](
        method T,
        mapping []?int32,
        argIndex int32
    ) TaskLambdaDelegateShape {
        let paramIndex = if mapping != nil && argIndex < mapping.Length { mapping[argIndex] } else { argIndex }
        if paramIndex < 0 {
            return TaskLambdaDelegateShape.Other
        }
        var openMethod MethodBase = method
        if method is MethodInfo mi && mi.IsGenericMethod && !mi.IsGenericMethodDefinition {
            try {
                openMethod = mi.GetGenericMethodDefinition()
            } catch (Exception) {
                return TaskLambdaDelegateShape.Other
            }
        }
        var parameters []ParameterInfo
        try {
            parameters = openMethod.GetParameters()
        } catch (Exception) {
            return TaskLambdaDelegateShape.Other
        }
        if paramIndex >= parameters.Length {
            return TaskLambdaDelegateShape.Other
        }
        let openParamType Type? = parameters[paramIndex].ParameterType
        if openParamType == nil || openParamType.IsByRef {
            return TaskLambdaDelegateShape.Other
        }
        if !ClrLoadContext.TryGetDelegateSignature(openParamType, out _, out var openReturn) || openReturn == nil {
            return TaskLambdaDelegateShape.Other
        }
        if IsTaskType(openReturn) {
            return TaskLambdaDelegateShape.TaskShaped
        }
        if openReturn.IsGenericParameter {
            return TaskLambdaDelegateShape.BareTypeParameter
        }
        return TaskLambdaDelegateShape.Other
    }

    /// Issue #2172: whether [`type`](paramref) is a delegate type whose
    /// return type is `Task`/`Task<T>` (the natural type of an
    /// async / task-returning lambda argument).
    private func IsTaskReturningDelegate(type Type?) bool {
        if type == nil || !ClrTypeUtilities.IsDelegateType(type) {
            return false
        }
        return ClrLoadContext.TryGetDelegateSignature(type, out _, out var returnType) && IsTaskType(returnType)
    }

    /// Issue #2172: whether [`type`](paramref) is `System.Threading.Tasks.Task`
    /// or `Task<T>` (or the `ValueTask` equivalents), compared by
    /// name so it works across reflection contexts and for constructed types
    /// closed over open generic parameters (whose (cref:Type.FullName) is
    /// `null`).
    private func IsTaskType(type Type?) bool {
        if type == nil {
            return false
        }
        if !string.Equals(type.Namespace, "System.Threading.Tasks", StringComparison.Ordinal) {
            return false
        }
        let name = type.Name
        return string.Equals(name, "Task", StringComparison.Ordinal) ||
            string.Equals(name, "Task`1", StringComparison.Ordinal) ||
            string.Equals(name, "ValueTask", StringComparison.Ordinal) ||
            string.Equals(name, "ValueTask`1", StringComparison.Ordinal)
    }

    /// C# §12.6.4.3 tie-breaks, in Roslyn's order, for two candidates whose
    /// argument targets are identical. Shared by imported and source overload
    /// resolution (#6852).
    /// - A candidate that needs no default argument beats one that does. A
    ///   normal form still beats an expanded form first.
    /// - A non-generic candidate beats a generic one.
    /// - A normal form beats an expanded form.
    /// @returns Positive when [`aGeneric`](paramref)'s candidate is better,
    /// negative when the other is, zero when neither rule decides.
    internal func CompareTiedFunctionForms(
        aGeneric bool,
        aExpanded bool,
        aUsesDefaults bool,
        bGeneric bool,
        bExpanded bool,
        bUsesDefaults bool
    ) int32 {
        if aUsesDefaults != bUsesDefaults {
            if aExpanded != bExpanded {
                return if !aExpanded { 1 } else { -1 }
            }
            return if !aUsesDefaults { 1 } else { -1 }
        }
        if aGeneric != bGeneric {
            return if !aGeneric { 1 } else { -1 }
        }
        if aExpanded != bExpanded {
            return if !aExpanded { 1 } else { -1 }
        }
        return 0
    }

    /// The number of fixed parameters that no argument supplies: the
    /// parameters a call fills with default values.
    private func DefaultedParameterCount(
        method MethodBase,
        mapping []?int32,
        isExpanded bool,
        argumentCount int32
    ) int32 {
        let parameters = method.GetParameters()
        let fixedCount = if isExpanded { parameters.Length - 1 } else { parameters.Length }
        if fixedCount <= 0 {
            return 0
        }
        let supplied = [fixedCount]bool
        var count = fixedCount
        for var i = 0; i < argumentCount; i++ {
            let slot = if mapping != nil && i < mapping.Length { mapping[i] } else { i }
            if slot >= 0 && slot < fixedCount && !supplied[slot] {
                supplied[slot] = true
                count--
            }
        }
        return count
    }

    private func IsGenericMethod(method MethodBase) bool -> method is MethodInfo mi && mi.IsGenericMethod

    /// Issue #530: when multiple surviving candidates have the same parameter
    /// types but different declaring types (e.g. `Task<T>.GetAwaiter()`
    /// hiding `Task.GetAwaiter()`), keep only those declared on the
    /// most-derived type. This mirrors C#'s method-hiding semantics: a derived
    /// class method with the same signature as a base class method hides it.
    private func FilterToMostDerivedDeclaringType[T MethodBase](
        pool List[(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)],
        useBaseSlotOwners bool = false
    ) List[(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)] {
        let result = List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ](pool.Count)
        let owners = if useBaseSlotOwners {
            pool.Select(candidate -> GetOverloadSlotOwner(candidate.Method)).ToArray()
        } else {
            default([]?Type?)
        }
        for var i = 0; i < pool.Count; i++ {
            let candidate = pool[i]
            let declaringType Type? = if owners != nil { owners[i] } else { candidate.Method.DeclaringType }
            if declaringType == nil {
                result.Add(candidate)
                continue
            }
            // Check if any other candidate in the pool is declared on a
            // more-derived type (i.e., a type that inherits from this one).
            var isHidden = false
            for var j = 0; j < pool.Count; j++ {
                let other = pool[j]
                if object.ReferenceEquals(candidate.Method as MethodBase, other.Method as MethodBase) {
                    continue
                }
                let otherDeclaring Type? = if owners != nil { owners[j] } else { other.Method.DeclaringType }
                if otherDeclaring != nil &&
                    otherDeclaring != declaringType &&
                    IsSubclassOf(otherDeclaring, declaringType) {
                    isHidden = true
                    break
                }
            }
            if !isHidden {
                result.Add(candidate)
            }
        }
        return result
    }

    private func GetOverloadSlotOwner(method MethodBase) Type? {
        let owner = method.DeclaringType
        if method is not MethodInfo virtualMethod || !ClrTypeUtilities.SafeIsOverride(virtualMethod) {
            return owner
        }
        let slotOwner = ClrSignatureMetadata.GetBaseSlotDefinition(virtualMethod).DeclaringType
        // Slot metadata names the open type. Use its construction on this receiver.
        for var current = owner; current != nil; current = ClrTypeUtilities.SafeGetBaseType(current) {
            let definition = if current.IsGenericType { current.GetGenericTypeDefinition() } else { current }
            if ClrTypeUtilities.AreSame(definition, slotOwner) {
                return current
            }
        }
        return owner
    }

    private func IsMaterializableSpanAlternative(
        method MethodBase,
        conversions []ImplicitConversionKind,
        staticRecoveryContext bool
    ) bool ->
    (!staticRecoveryContext || method.IsStatic) &&
        !conversions.Contains(ImplicitConversionKind.ArrayToSpanBeforeSuspension)

    private func GetOverloadMethodDefinition(method MethodBase) MethodBase ->
    if method is MethodInfo info && info.IsGenericMethod && !info.IsGenericMethodDefinition {
        info.GetGenericMethodDefinition()
    } else {
        method
    }

    internal func OverloadSlotHides(derived MethodInfo, ancestor MethodInfo) bool ->
    OverloadOwnerHides(GetOverloadSlotOwner(derived), GetOverloadSlotOwner(ancestor))

    private func OverloadOwnerHides(derived Type?, ancestor Type?) bool {
        if derived == nil || ancestor == nil || ClrTypeUtilities.AreSame(derived, ancestor) {
            return false
        }
        if ancestor.IsInterface {
            return if derived.IsInterface {
                ClrTypeUtilities
                    .SafeGetInterfaces(derived)
                    .Any((baseInterface Type) -> ClrTypeUtilities.AreSame(baseInterface, ancestor))
            } else {
                derived.IsClass && !ClrTypeUtilities.AreSame(derived, typeof(object))
            }
        }
        return IsSubclassOf(derived, ancestor)
    }

    /// Checks whether [`derived`](paramref) is a subclass of
    /// [`baseType`](paramref), using FullName comparison for cross-context
    /// type compatibility (MetadataLoadContext vs. runtime types).
    private func IsSubclassOf(derived Type?, baseType Type?) bool {
        if derived == nil || baseType == nil {
            return false
        }
        let baseFullName = baseType.FullName
        for var current Type? = ClrTypeUtilities.SafeGetBaseType(derived);
            current != nil;
            current = ClrTypeUtilities.SafeGetBaseType(current) {
            if current == baseType || current.FullName == baseFullName {
                return true
            }
        }
        return false
    }

    private func IsAtLeastAsGoodAs(
        a []ImplicitConversionKind,
        paramsA []Type,
        b []ImplicitConversionKind,
        paramsB []Type,
        sources IReadOnlyList[Type?],
        symbolsA ImmutableArray[TypeSymbol],
        symbolsB ImmutableArray[TypeSymbol],
        symbolicSources IReadOnlyList[TypeSymbol]?,
        anonymousFunctionArgumentCheck((int32) -> bool)?,
        hasParamsCollection bool
    ) bool {
        var comparesSpanTargets = false
        if hasParamsCollection {
            for var i = 0; i < a.Length; i++ {
                if UnwrapDiagnosticConversion(a[i]) == ImplicitConversionKind.ArrayToSpan &&
                    UnwrapDiagnosticConversion(b[i]) == ImplicitConversionKind.ArrayToSpan {
                    comparesSpanTargets = true
                    break
                }
            }
        }
        let omittedInStorage = !hasParamsCollection && HasOmittedInStorage(paramsA, paramsB, sources)
        var hasStrictlyBetter = false
        for var i = 0; i < a.Length; i++ {
            // A null source is an argument with no CLR type -- `nil` is the
            // common one. It carries no preference between two candidates, and
            // CompareNumericTargets already returns 0 for it, so the comparison
            // must CONTINUE to the remaining arguments rather than bail out.
            // Returning false here (as a nullable-warning guard once did) made
            // every overload set containing a `nil` argument ambiguous:
            // `Timer(cb, nil, 0, 1000)` stopped preferring .ctor(_, _, int, int)
            // over the Int64/UInt32 overloads and failed to bind at all.
            let treeArrayA = a[i] == ImplicitConversionKind.ExpressionTreeArrayReference
            let treeArrayB = b[i] == ImplicitConversionKind.ExpressionTreeArrayReference
            let kindA = if treeArrayA { ImplicitConversionKind.Reference } else { UnwrapDiagnosticConversion(a[i]) }
            let kindB = if treeArrayB { ImplicitConversionKind.Reference } else { UnwrapDiagnosticConversion(b[i]) }
            let symbolicSource = if symbolicSources != nil && i < symbolicSources.Count {
                symbolicSources[i]
            } else {
                nil
            }
            let isAnonymousFunction = anonymousFunctionArgumentCheck?(i) == true
            var cmp = CompareConversions(
                kindA,
                paramsA[i],
                kindB,
                paramsB[i],
                sources[i],
                isAnonymousFunction && hasParamsCollection,
                symbolicSource
            )
            if !hasParamsCollection &&
                cmp == 0 &&
                kindA == ImplicitConversionKind.DelegateReturnNumericWidening &&
                kindB == kindA {
                cmp = CompareReleasedDelegateReturnTargets(paramsA[i], paramsB[i], sources[i])
            }
            // C# gives the untyped `default` and `nil` literals no exact match, so
            // they rank by better conversion target, never by conversion mechanism:
            // `int?` beats `object`, and `int?` against `string` stays ambiguous
            // (#6799).
            if hasParamsCollection &&
                IsUntypedNullOrDefaultLiteral(sources[i], isAnonymousFunction, kindA) &&
                IsUntypedNullOrDefaultLiteral(sources[i], isAnonymousFunction, kindB) {
                cmp = CompareReferenceTargets(paramsA[i], paramsB[i])
            }
            // C# ranks these conversions by better conversion target, not by
            // mechanism: when neither target converts to the other, neither
            // conversion is better (#6676). Array-to-span conversions rank below.
            // A G# structural projection has no C#
            // counterpart and keeps its mechanism order against a user-defined
            // conversion.
            let compareSymbolicTargets = hasParamsCollection ||
                TypeSymbol.ContainsSameCompilationUserType(symbolsA[i]) ||
                TypeSymbol.ContainsSameCompilationUserType(symbolsB[i])
            // A better span target does not settle a call whose other argument
            // prefers the nullable target over boxing.
            if (
                compareSymbolicTargets ||
                    kindA == ImplicitConversionKind.UserDefinedImplicit ||
                    kindB == ImplicitConversionKind.UserDefinedImplicit
            ) &&
                (
                    IsTargetRankedConversion(kindA) ||
                        comparesSpanTargets &&
                        kindA == ImplicitConversionKind.NullableWrap &&
                        kindB == ImplicitConversionKind.Boxing
                ) &&
                (
                    IsTargetRankedConversion(kindB) ||
                        comparesSpanTargets &&
                        kindB == ImplicitConversionKind.NullableWrap &&
                        kindA == ImplicitConversionKind.Boxing
                ) &&
                (
                    kindA == kindB ||
                        !IsSpanTarget(paramsA[i]) &&
                        !IsSpanTarget(paramsB[i]) &&
                        kindA != ImplicitConversionKind.StructuralProjection &&
                        kindB != ImplicitConversionKind.StructuralProjection ||
                        kindA != ImplicitConversionKind.UserDefinedImplicit &&
                        kindB != ImplicitConversionKind.UserDefinedImplicit
                ) &&
                symbolsA[i] != TypeSymbol.Error &&
                symbolsB[i] != TypeSymbol.Error &&
                // Issue #6705: a function argument is already ranked by its return type.
            CompareFunctionArgumentTargets(sources[i], isAnonymousFunction, symbolicSource, paramsA[i], paramsB[i]) ==
            nil {
                let aToB = Conversion.ClassifyNonStructural(symbolsA[i], symbolsB[i]).IsImplicit ||
                    ConversionClassifier.HasUserDefinedImplicitConversionForTypes(symbolsA[i], symbolsB[i])
                let bToA = Conversion.ClassifyNonStructural(symbolsB[i], symbolsA[i]).IsImplicit ||
                    ConversionClassifier.HasUserDefinedImplicitConversionForTypes(symbolsB[i], symbolsA[i])
                if aToB != bToA {
                    cmp = if aToB { -1 } else { 1 }
                } else if compareSymbolicTargets &&
                    (
                        kindA == kindB ||
                            !aToB &&
                            kindA != ImplicitConversionKind.StructuralProjection &&
                            kindB != ImplicitConversionKind.StructuralProjection
                    ) {
                    cmp = 0
                }
            }
            let aIsSpan = kindA == ImplicitConversionKind.ArrayToSpan
            let bIsSpan = kindB == ImplicitConversionKind.ArrayToSpan
            if aIsSpan || bIsSpan {
                let aIsIdentity = !aIsSpan &&
                    symbolicSource != nil &&
                    VariadicCarriers.IsExactArraySpanAlternative(symbolicSource, symbolsA[i])
                let bIsIdentity = !bIsSpan &&
                    symbolicSource != nil &&
                    VariadicCarriers.IsExactArraySpanAlternative(symbolicSource, symbolsB[i])
                cmp = if aIsIdentity != bIsIdentity {
                    if aIsIdentity {
                        -1
                    } else {
                        1
                    }
                } else if aIsSpan != bIsSpan {
                    if aIsSpan {
                        -1
                    } else {
                        1
                    }
                } else {
                    VariadicCarriers.CompareImplicitArraySpanTargets(symbolsA[i], symbolsB[i])
                }
            } else if symbolicSources != nil &&
                i < symbolicSources.Count &&
                symbolicSources[i] is not FunctionTypeSymbol &&
                symbolsA[i] != TypeSymbol.Error &&
                symbolsB[i] != TypeSymbol.Error &&
                !ConversionMetadataHelpers.AreSameTypeIdentity(symbolsA[i], symbolsB[i]) {
                let aIsIdentity = ConversionMetadataHelpers.AreSameTypeIdentity(symbolicSources[i], symbolsA[i])
                let bIsIdentity = ConversionMetadataHelpers.AreSameTypeIdentity(symbolicSources[i], symbolsB[i])
                if aIsIdentity != bIsIdentity {
                    cmp = if aIsIdentity { -1 } else { 1 }
                }
            }
            if !aIsSpan &&
                !bIsSpan &&
                symbolicSource != nil &&
                Conversion.NeedsSymbolicNominalProof(symbolicSource) &&
                Conversion.OneDimensionalArrayElement(symbolicSource) is {} element {
                if PreferSymbolicExactArray(element, symbolsA[i], symbolsB[i], kindA, kindB) {
                    cmp = -1
                } else if PreferSymbolicExactArray(element, symbolsB[i], symbolsA[i], kindB, kindA) {
                    cmp = 1
                }
            }
            // Expression trees cannot encode a span. Keep the array view before the enumeration fallback.
            if treeArrayA && kindB == ImplicitConversionKind.Reference && IsGenericEnumerable(paramsB[i]) {
                cmp = -1
            } else if treeArrayB && kindA == ImplicitConversionKind.Reference && IsGenericEnumerable(paramsA[i]) {
                cmp = 1
            }
            if omittedInStorage &&
                sources[i]?.IsArray == true &&
                (
                    (
                        kindA == ImplicitConversionKind.UserDefinedImplicit &&
                            IsSpanTarget(paramsA[i]) &&
                            kindB == ImplicitConversionKind.Reference &&
                            paramsB[i].IsInterface
                    ) ||
                        (
                            kindB == ImplicitConversionKind.UserDefinedImplicit &&
                                IsSpanTarget(paramsB[i]) &&
                                kindA == ImplicitConversionKind.Reference &&
                                paramsA[i].IsInterface
                        )
                ) {
                cmp = 0
            }
            if cmp > 0 {
                return false
            }
            if cmp < 0 {
                hasStrictlyBetter = true
            }
        }
        return hasStrictlyBetter
    }

    private func HasOmittedInStorage(a []Type, b []Type, sources IReadOnlyList[Type?]) bool {
        for var i = 0; i < a.Length; i++ {
            if sources[i] is {IsByRef: false} source &&
                !IsResolutionSentinel(source) &&
                (
                    a[i].IsByRef &&
                        ClassifyImplicit(PeelByRef(a[i]) ?? a[i], source) != ImplicitConversionKind.None ||
                        b[i].IsByRef &&
                        ClassifyImplicit(PeelByRef(b[i]) ?? b[i], source) != ImplicitConversionKind.None
                ) {
                return true
            }
        }
        return false
    }

    private func CompareReleasedDelegateReturnTargets(a Type, b Type, source Type?) int32 {
        if source != nil &&
            ClrLoadContext.TryGetDelegateSignature(a, out _, out var aReturn) &&
            ClrLoadContext.TryGetDelegateSignature(b, out _, out var bReturn) &&
            ClrLoadContext.TryGetDelegateSignature(source, out _, out var sourceReturn) &&
            aReturn != nil &&
            bReturn != nil &&
            sourceReturn != nil {
            return CompareNumericTargets(aReturn, bReturn, sourceReturn)
        }
        return 0
    }

    // An exact array carrier beats a covariant array carrier.
    private func PreferSymbolicExactArray(
        sourceElement TypeSymbol,
        better TypeSymbol,
        worse TypeSymbol,
        betterKind ImplicitConversionKind,
        worseKind ImplicitConversionKind
    ) bool {
        if worseKind != ImplicitConversionKind.Reference ||
            Conversion.OneDimensionalArrayElement(worse) is not{} wider ||
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceElement, wider) ||
            !Conversion.ProvesNominalReference(sourceElement, wider) {
            return false
        }
        if (betterKind == ImplicitConversionKind.Identity || betterKind == ImplicitConversionKind.Reference) &&
            Conversion.OneDimensionalArrayElement(better) is {} exact {
            return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceElement, exact)
        }
        return false
    }

    private func IsTargetRankedConversion(
        kind ImplicitConversionKind
    ) bool -> kind is ImplicitConversionKind.Reference or
        ImplicitConversionKind.Boxing or
        ImplicitConversionKind.StructuralProjection or
        ImplicitConversionKind.UserDefinedImplicit

    private func IsSpanTarget(type Type) bool -> PeelByRef(type) is {IsGenericType: true} generic &&
        generic.GetGenericTypeDefinition().FullName is "System.ReadOnlySpan`1" or
        "System.Span`1"

    private func IsGenericEnumerable(type Type) bool -> type.IsGenericType &&
        type.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IEnumerable`1"

    /// A `default` argument (identity to every non-by-ref target) or a `nil`
    /// argument (no CLR type; a reference or `Nullable<T>` target).
    private func IsUntypedNullOrDefaultLiteral(
        source Type?,
        isAnonymousFunction bool,
        kind ImplicitConversionKind
    ) bool -> if object.ReferenceEquals(source, DefaultLiteralArgumentType) {
        kind == ImplicitConversionKind.Identity
    } else {
        source == nil &&
            !isAnonymousFunction &&
            kind is ImplicitConversionKind.Reference or
            ImplicitConversionKind.NullableWrap
    }

    private func IsBetterOmittedByRefPassingMode(
        candidateMethod MethodBase,
        candidateConversions []ImplicitConversionKind,
        candidateParams []Type,
        candidateMapping []?int32,
        otherMethod MethodBase,
        otherConversions []ImplicitConversionKind,
        otherParams []Type,
        otherMapping []?int32,
        sources IReadOnlyList[Type?]
    ) bool {
        let candidateParameters = candidateMethod.GetParameters()
        let otherParameters = otherMethod.GetParameters()
        let count = Math.Min(
            sources.Count,
            Math.Min(
                Math.Min(candidateConversions.Length, otherConversions.Length),
                Math.Min(candidateParams.Length, otherParams.Length)
            )
        )
        var hasBetter = false
        for var i = 0; i < count; i++ {
            let source = sources[i]
            if (source != nil && source.IsByRef) ||
                object.ReferenceEquals(source, SymbolicByRefArgumentType) ||
                object.ReferenceEquals(source, InlineOutVarArgumentType) {
                continue
            }
            let candidateSlot = if candidateMapping != nil && i < candidateMapping.Length {
                candidateMapping[i]
            } else {
                i
            }
            let otherSlot = if otherMapping != nil && i < otherMapping.Length { otherMapping[i] } else { i }
            if candidateSlot < 0 ||
                otherSlot < 0 ||
                candidateSlot >= candidateParameters.Length ||
                otherSlot >= otherParameters.Length {
                continue
            }
            let candidateRank = GetOmittedByRefPassingModeRank(candidateParameters[candidateSlot])
            let otherRank = GetOmittedByRefPassingModeRank(otherParameters[otherSlot])
            if candidateRank != otherRank {
                if candidateRank > otherRank {
                    return false
                }
                hasBetter = true
            }
        }
        return hasBetter
    }

    private func GetOmittedByRefPassingModeRank(parameter ParameterInfo) int32 {
        // Roslyn ranks an omitted modifier the same for `in` and `ref readonly`.
        let kind = RefCapabilities.GetParameterRefKind(parameter)
        return if kind == RefKind.None { 0 } else if RefCapabilities.IsReadOnlyParameterKind(kind) { 1 } else { 2 }
    }

    internal func CompareConversions(
        ka ImplicitConversionKind,
        paramA Type,
        kb ImplicitConversionKind,
        paramB Type,
        source Type?,
        sourceIsAnonymousFunction bool = false,
        symbolicSource TypeSymbol? = nil
    ) int32 {
        if ka == ImplicitConversionKind.DelegateRefKindMismatch ||
            kb == ImplicitConversionKind.DelegateRefKindMismatch ||
            IsContainerNullabilityMismatch(ka) ||
            IsContainerNullabilityMismatch(kb) ||
            ka == ImplicitConversionKind.UserDefinedConversionNullabilityMismatch ||
            kb == ImplicitConversionKind.UserDefinedConversionNullabilityMismatch ||
            ka == ImplicitConversionKind.SymbolicConversionMismatch ||
            kb == ImplicitConversionKind.SymbolicConversionMismatch {
            return (int32(ka)).CompareTo(int32(kb))
        }
        // Issue #6705: a function argument ranks by its return type, and a tie stays a tie.
        if CompareFunctionArgumentTargets(
            source,
            sourceIsAnonymousFunction,
            symbolicSource,
            paramA,
            paramB
        ) is {} functionTarget {
            return functionTarget
        }
        // Issue #377 sub-item 4: when one candidate offers a Tier-4
        // interpolated-string→FormattableString/IFormattable conversion and
        // the other offers a plain reference upcast to System.Object, prefer
        // the formattable conversion. This matches C# §11.18.1's "more
        // specific target" rule for interpolated-string arguments where
        // string > FormattableString > IFormattable > object. Without this
        // tiebreak the lower-ranked ImplicitConversionKind.Reference (3)
        // would beat InterpolatedStringToFormattable (8) and silently route
        // the interpolation through M(object).
        if ka == ImplicitConversionKind.InterpolatedStringToFormattable &&
            kb == ImplicitConversionKind.Reference &&
            IsSystemObject(paramB) {
            return -1
        }
        if kb == ImplicitConversionKind.InterpolatedStringToFormattable &&
            ka == ImplicitConversionKind.Reference &&
            IsSystemObject(paramA) {
            return 1
        }
        // Issue #3866: a user-defined implicit conversion to a SPECIFIC target
        // beats boxing/reference-converting the same argument to
        // `System.Object`. C# §12.6.4.5 ranks two applicable candidates by
        // "better conversion target", not by the mechanism of the conversion:
        // `EntityHandle` converts implicitly to `object` and `object` does not
        // convert back, so `EntityHandle` is the better target. Without this
        // rule the ordinal comparison below let Boxing (4) beat
        // UserDefinedImplicit (6), so
        // `List[EntityHandle].Add(StandaloneSignatureHandle)` bound to the
        // non-generic `IList.Add(object)` face instead of `Add(T)` via
        // `StandaloneSignatureHandle`'s `op_Implicit` — a silent runtime
        // divergence (`List<T>` throws ArgumentException from
        // `IList.Add`), not a compile error.
        //
        // `System.Object` is the least specific possible target, so this can
        // never demote a genuinely better candidate; unrelated non-object
        // targets keep falling through to the ordinal comparison.
        if ka == ImplicitConversionKind.UserDefinedImplicit &&
            (kb == ImplicitConversionKind.Reference || kb == ImplicitConversionKind.Boxing) &&
            IsSystemObject(paramB) &&
            !IsSystemObject(paramA) {
            return -1
        }
        if kb == ImplicitConversionKind.UserDefinedImplicit &&
            (ka == ImplicitConversionKind.Reference || ka == ImplicitConversionKind.Boxing) &&
            IsSystemObject(paramA) &&
            !IsSystemObject(paramB) {
            return 1
        }
        let numericTarget = CompareNumericConversionTargets(paramA, paramB, source)
        if numericTarget != 0 {
            return numericTarget
        }
        if ka != kb {
            return (int32(ka)).CompareTo(int32(kb))
        }
        // Same conversion kind: tie-break by "better conversion target" for
        // numeric widenings (C# §7.5.3.4). Other kinds fall back to "equal";
        // upstream IsAtLeastAsSpecific then breaks pure reference ties.
        if ka == ImplicitConversionKind.NumericWidening {
            return CompareNumericTargets(paramA, paramB, source)
        }
        // Issue #1311 follow-up: when the SAME constant literal adapts to two
        // candidates via constant-narrowing (e.g. `UIntPtr(16)` matching both
        // `.ctor(UInt32)` and `.ctor(UInt64)`), apply the same "better
        // conversion target" rule so the narrowest applicable integral target
        // wins (UInt32 over UInt64) instead of producing a spurious GS0160.
        // A genuinely non-orderable pair (CompareNumericTargets returns 0)
        // still surfaces as ambiguous.
        if ka == ImplicitConversionKind.ConstantNarrowing {
            return CompareNumericTargets(paramA, paramB, source)
        }
        // Issue #2146: reference "better conversion target" tie-break
        // (C# §7.5.3.4). When both candidates convert the SAME argument by a
        // non-identity implicit reference/boxing conversion to related targets
        // (e.g. Dog->object vs Dog->Animal, or Type->object vs Type->Type?),
        // prefer the MORE DERIVED target instead of tying and relying solely on
        // IsAtLeastAsSpecific: target T1 is better than T2 when an implicit
        // conversion exists from T1 to T2 but not from T2 to T1. Unrelated
        // targets stay tied (0), preserving genuine ambiguity.
        if ka == ImplicitConversionKind.Reference || ka == ImplicitConversionKind.Boxing {
            return CompareReferenceTargets(paramA, paramB)
        }
        if ka == ImplicitConversionKind.UserDefinedImplicit {
            return CompareReferenceTargets(paramA, paramB)
        }
        // Issue #377 sub-item 4: FormattableString is more specific than
        // IFormattable for an interpolated-string argument.
        if ka == ImplicitConversionKind.InterpolatedStringToFormattable {
            let aIsFs = string.Equals(PeelByRef(paramA)?.FullName, "System.FormattableString", StringComparison.Ordinal)
            let bIsFs = string.Equals(PeelByRef(paramB)?.FullName, "System.FormattableString", StringComparison.Ordinal)
            if aIsFs && !bIsFs {
                return -1
            }
            if bIsFs && !aIsFs {
                return 1
            }
        }
        return 0
    }

    private func IsBetterStoredDelegateOverload(
        source FunctionTypeSymbol,
        delegateMethod MethodInfo,
        objectMethod MethodInfo,
        symbolicParameterType(MethodBase, int32, bool) -> TypeSymbol
    ) bool {
        if object.ReferenceEquals(delegateMethod, objectMethod) ||
            delegateMethod.IsGenericMethod ||
            objectMethod.IsGenericMethod ||
            delegateMethod.IsStatic != objectMethod.IsStatic ||
            !ClrTypeUtilities.AreSame(delegateMethod.DeclaringType, objectMethod.DeclaringType) ||
            MemberLookup.HasExtensionAttribute(delegateMethod) ||
            MemberLookup.HasExtensionAttribute(objectMethod) {
            return false
        }
        let objectParameters = objectMethod.GetParameters()
        let delegateParameters = delegateMethod.GetParameters()
        if objectParameters.Length != 1 ||
            delegateParameters.Length != 1 ||
            objectParameters[0].ParameterType.IsByRef ||
            !IsSystemObject(ClrNullability.GetOpenParameterDefinition(objectParameters[0]).ParameterType) ||
            !MetadataTypeSymbolQueries.IsObjectType(symbolicParameterType(objectMethod, 0, false)) ||
            !ClrTypeUtilities.IsDelegateType(delegateParameters[0].ParameterType) {
            return false
        }
        let target = symbolicParameterType(delegateMethod, 0, false).StripToBareShape()
        // The stored value must already be a valid reference of the same
        // natural Action/Func family, not a G# adapter to another delegate.
        return !source.HasVariadic &&
            MemberLookupHandleQueries.IsNaturalStructuralDelegateTarget(source, target) &&
            MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target, out var slot) &&
            Conversion.ReusesFunctionValueDelegate(source, slot)
    }

    private func IsSystemObject(type Type) bool {
        let peeled Type? = PeelByRef(type)
        return peeled != nil && string.Equals(peeled.FullName, "System.Object", StringComparison.Ordinal)
    }

    private func PeelByRef(type Type?) Type? {
        return if type != nil && type.IsByRef == true { type.GetElementType() } else { type }
    }

    private func IsAtLeastAsSpecific(
        a MethodBase,
        b MethodBase,
        trailingParametersToIgnoreFromA int32,
        trailingParametersToIgnoreFromB int32,
        aExpanded bool,
        bExpanded bool,
        aMapping []?int32,
        bMapping []?int32,
        argumentCount int32,
        symbolicParameterType((MethodBase, int32, bool) -> TypeSymbol)?,
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?,
        hasParamsCollection bool,
        releasedShapeSpecificity bool
    ) bool {
        let closedA = a
        let closedB = b
        var a = a
        var b = b
        // Compare generic definitions rather than their inferred closed forms.
        // Closing can erase the distinction that makes one overload more
        // specific, e.g. Enumerable.Min<T>(..., Func<T, int>) versus
        // Min<T, TResult>(..., Func<T, TResult>) after TResult infers as int.
        try {
            a = GetOpenMethodDefinition(a) ?? a
            b = GetOpenMethodDefinition(b) ?? b
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            /* Compare the original methods if their open definitions are unavailable. */
        }
        var pa = a.GetParameters()
        var pb = b.GetParameters()
        if trailingParametersToIgnoreFromA > 0 {
            pa = pa[.. ^trailingParametersToIgnoreFromA]
        }
        if trailingParametersToIgnoreFromB > 0 {
            pb = pb[.. ^trailingParametersToIgnoreFromB]
        }
        if !hasParamsCollection &&
            (
                releasedShapeSpecificity ||
                    !IsGenericMethod(closedA) &&
                    !IsGenericMethod(closedB) &&
                    closedA.DeclaringType?.IsGenericType != true &&
                    closedB.DeclaringType?.IsGenericType != true
            ) {
            let shared = Math.Min(pa.Length, pb.Length)
            for var i = 0; i < shared; i++ {
                if !IsParameterTypeAtLeastAsSpecific(pa[i].ParameterType, pb[i].ParameterType) {
                    return false
                }
            }
            return true
        }
        // Issue #327/#321: like C#, compare the parameters that receive the same
        // argument; omitted optionals and empty params tails do not affect
        // specificity, and expanded tails compare their element types.
        let aParamsIndex = pa.Length - 1
        let bParamsIndex = pb.Length - 1
        for pair in ArgumentParameterPairs(
            aMapping,
            aParamsIndex,
            aExpanded,
            bMapping,
            bParamsIndex,
            bExpanded,
            argumentCount
        ) {
            if pair.A < 0 || pair.A >= pa.Length || pair.B < 0 || pair.B >= pb.Length {
                continue
            }
            let aTail = aExpanded && pair.A == aParamsIndex
            let bTail = bExpanded && pair.B == bParamsIndex
            // a is "at least as specific" parameter-wise when each of its
            // parameter types is assignable to b's (i.e. a's parameter is
            // more derived or equal).
            var aSymbol = GetExpandedCarrierSymbol(
                closedA,
                pair.A,
                symbolicParameterType,
                recoverTypeArgSymbols,
                aExpanded
            )
            var bSymbol = GetExpandedCarrierSymbol(
                closedB,
                pair.B,
                symbolicParameterType,
                recoverTypeArgSymbols,
                bExpanded
            )
            if aTail && aSymbol != TypeSymbol.Error {
                aSymbol = VariadicCarriers.GetElementType(aSymbol)
            }
            if bTail && bSymbol != TypeSymbol.Error {
                bSymbol = VariadicCarriers.GetElementType(bSymbol)
            }
            if aSymbol != TypeSymbol.Error &&
                bSymbol != TypeSymbol.Error &&
                !ConversionMetadataHelpers.AreSameTypeIdentity(aSymbol, bSymbol) {
                if !Conversion.ClassifyNonStructural(aSymbol, bSymbol).IsImplicit {
                    return false
                }
                // Substituted types that convert both ways (a G# function type
                // and its `Func` delegate) are the same parameter type here, so
                // the original declarations decide, as in C# §12.6.4.3:
                // `Func<IServiceProvider, T>` is more specific than `T`.
                if !Conversion.ClassifyNonStructural(bSymbol, aSymbol).IsImplicit {
                    continue
                }
            }
            let aOpen = GetOpenSpecificityParameterSymbol(a, pair.A, aTail)
            let bOpen = GetOpenSpecificityParameterSymbol(b, pair.B, bTail)
            if aOpen != nil && bOpen != nil && CompareOpenTypeSpecificity(aOpen, bOpen) < 0 {
                return false
            }
        }
        return true
    }

    private func IsParameterTypeAtLeastAsSpecific(candidate Type, other Type) bool {
        let candidate = PeelByRef(candidate) ?? candidate
        let other = PeelByRef(other) ?? other
        if candidate.IsGenericParameter || other.IsGenericParameter {
            return other.IsGenericParameter
        }
        if ClrTypeUtilities.AreSame(candidate, other) {
            return true
        }
        if candidate.IsArray && other.IsArray && candidate.GetArrayRank() == other.GetArrayRank() {
            let candidateElement = candidate.GetElementType()
            let otherElement = other.GetElementType()
            return candidateElement != nil &&
                otherElement != nil &&
                IsParameterTypeAtLeastAsSpecific(candidateElement, otherElement)
        }
        if candidate.IsGenericType &&
            other.IsGenericType &&
            ClrTypeUtilities.AreSame(candidate.GetGenericTypeDefinition(), other.GetGenericTypeDefinition()) {
            let candidateArguments = candidate.GetGenericArguments()
            let otherArguments = other.GetGenericArguments()
            if candidateArguments.Length != otherArguments.Length {
                return false
            }
            for var i = 0; i < candidateArguments.Length; i++ {
                if !IsParameterTypeAtLeastAsSpecific(candidateArguments[i], otherArguments[i]) {
                    return false
                }
            }
            return true
        }
        return ClrTypeUtilities.IsAssignableByName(other, candidate)
    }

    /// Maps a source argument to the parameter that receives it; arguments in
    /// an expanded params tail map to the params parameter.
    private func MapArgumentToParameter(
        mapping []?int32,
        argumentIndex int32,
        paramsIndex int32,
        isExpanded bool
    ) int32 {
        let slot = mapping?[argumentIndex] ?? argumentIndex
        return if isExpanded { Math.Min(slot, paramsIndex) } else { slot }
    }

    /// Pairs the parameters of two candidates that receive the same source
    /// argument, in source-argument order.
    private func ArgumentParameterPairs(
        aMapping []?int32,
        aParamsIndex int32,
        aExpanded bool,
        bMapping []?int32,
        bParamsIndex int32,
        bExpanded bool,
        argumentCount int32
    ) ImmutableArray[(Argument int32, A int32, B int32)] {
        let pairs = ImmutableArray.CreateBuilder[(Argument int32, A int32, B int32)](argumentCount)
        for var i = 0; i < argumentCount; i++ {
            pairs.Add(
                (
                    i,
                    MapArgumentToParameter(aMapping, i, aParamsIndex, aExpanded),
                    MapArgumentToParameter(bMapping, i, bParamsIndex, bExpanded)
                )
            )
        }
        return pairs.MoveToImmutable()
    }

    /// Reads an open imported parameter as a symbolic type whose method and
    /// declaring-type generic parameters are (cref:TypeParameterSymbol)s, so
    /// (cref:CompareOpenTypeSpecificity) compares declarations, not erased CLR shapes.
    private func GetOpenSpecificityParameterSymbol(method MethodBase, index int32, isTail bool) TypeSymbol? {
        try {
            let openMethod = method as MethodInfo
            var methodArguments = default(ImmutableArray[TypeSymbol?])
            if openMethod != nil && openMethod.IsGenericMethodDefinition {
                let generics = openMethod.GetGenericArguments()
                let builder = ImmutableArray.CreateBuilder[TypeSymbol?](generics.Length)
                for generic in generics {
                    builder.Add(CreateSpecificityTypeParameter(generic))
                }
                methodArguments = builder.MoveToImmutable()
            }
            var openDefinition Type? = nil
            var typeArguments = ImmutableArray[TypeSymbol].Empty
            if method.DeclaringType is {IsGenericTypeDefinition: true} declaring {
                openDefinition = declaring
                let generics = declaring.GetGenericArguments()
                let builder = ImmutableArray.CreateBuilder[TypeSymbol](generics.Length)
                for generic in generics {
                    builder.Add(CreateSpecificityTypeParameter(generic))
                }
                typeArguments = builder.MoveToImmutable()
            }
            let symbol = MemberLookup.GetClrOpenParameterTypeSymbol(
                method.GetParameters()[index],
                openDefinition,
                typeArguments,
                openMethod,
                methodArguments
            )
            return if isTail {
                let element = VariadicCarriers.GetElementType(StripSpecificityWrappers(symbol))
                if element == TypeSymbol.Error {
                    nil
                } else {
                    element
                }
            } else {
                symbol
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return nil
        }
    }

    // Placeholders keep their metadata constraints, so a `where T: struct`
    // parameter's `Nullable<T>` stays a value nullable rather than an annotation.
    private func CreateSpecificityTypeParameter(generic Type) TypeParameterSymbol -> MetadataTypeParameters.Create(
        generic.Name,
        generic.GenericParameterPosition,
        generic.GenericParameterAttributes
    )

    internal enum SpecificityKind {
        TypeParameter,
        Leaf,
        ValueNullable,
        Array,
        Tuple,
        Pointer,
        Generic
    }

    /// C# §12.6.4.7 "more specific" over symbolic type structure, shared by the
    /// source and imported tie-breaks (Roslyn's `MoreSpecificType`): a type
    /// parameter is less specific than any other type, and a composite type is
    /// more specific when one component is more specific and none is less.
    /// Both sides go through (cref:GetSpecificityShape) first, so one type has
    /// one shape whatever symbol represents it. It fails closed: a leaf, a
    /// kind or key mismatch, or components that disagree compare as neither,
    /// so they never produce a winner on their own.
    /// @returns `1` when [`candidate`](paramref) is more specific, `-1` when
    /// [`other`](paramref) is, and `0` when neither is.
    internal func CompareOpenTypeSpecificity(candidate TypeSymbol, other TypeSymbol) int32 {
        let candidateKind = GetSpecificityShape(candidate, out var candidateKey, out var candidateComponents)
        let otherKind = GetSpecificityShape(other, out var otherKey, out var otherComponents)
        let candidateIsParameter = candidateKind == SpecificityKind.TypeParameter
        let otherIsParameter = otherKind == SpecificityKind.TypeParameter
        if candidateIsParameter || otherIsParameter {
            return if candidateIsParameter == otherIsParameter { 0 } else if otherIsParameter { 1 } else { -1 }
        }
        if candidateKind != otherKind || candidateKind == SpecificityKind.Leaf {
            return 0
        }
        if candidateKind == SpecificityKind.Tuple {
            return CompareTupleSpecificity(
                candidateComponents,
                candidateKey != nil,
                otherComponents,
                otherKey != nil,
                0
            )
        }
        if !object.Equals(candidateKey, otherKey) {
            return 0
        }
        return CompareAllOpenTypeSpecificity(candidateComponents, otherComponents)
    }

    /// Compares flat tuple elements in Roslyn's `ValueTuple` nesting: seven
    /// direct elements, then the `Rest` tuple as ONE component, so a Rest
    /// whose elements disagree is neither rather than a vote either way.
    /// An opaque side (see (cref:TryGetOpaqueRestTupleShape)) ends in a
    /// non-tuple `Rest` that stands for the whole Rest component.
    private func CompareTupleSpecificity(
        candidate ImmutableArray[TypeSymbol],
        candidateOpaque bool,
        other ImmutableArray[TypeSymbol],
        otherOpaque bool,
        start int32
    ) int32 {
        let candidateCount = candidate.Length - start
        let otherCount = other.Length - start
        let hasRest = candidateCount > 7
        if hasRest != (otherCount > 7) || !hasRest && candidateCount != otherCount {
            return 0
        }
        let direct = if hasRest { 7 } else { candidateCount }
        var result = 0
        for var i = 0; i <= direct; i++ {
            let comparison = if i < direct {
                CompareOpenTypeSpecificity(candidate[start + i], other[start + i])
            } else if hasRest {
                CompareTupleRestSpecificity(candidate, candidateOpaque, other, otherOpaque, start + 7)
            } else {
                0
            }
            if comparison == 0 {
                continue
            }
            if result == 0 {
                result = comparison
            } else if result != comparison {
                return 0
            }
        }
        return result
    }

    private func CompareTupleRestSpecificity(
        candidate ImmutableArray[TypeSymbol],
        candidateOpaque bool,
        other ImmutableArray[TypeSymbol],
        otherOpaque bool,
        start int32
    ) int32 {
        let candidateRest = candidateOpaque && start == candidate.Length - 1
        let otherRest = otherOpaque && start == other.Length - 1
        if candidateRest && otherRest {
            return CompareOpenTypeSpecificity(candidate[start], other[start])
        }
        // A concrete Rest tuple is more specific than an open `TRest`; any
        // other opaque Rest has no modelled order (fail closed).
        if candidateRest {
            return if IsSpecificityTypeParameter(candidate[start]) { -1 } else { 0 }
        }
        if otherRest {
            return if IsSpecificityTypeParameter(other[start]) { 1 } else { 0 }
        }
        return CompareTupleSpecificity(candidate, candidateOpaque, other, otherOpaque, start)
    }

    private func IsSpecificityTypeParameter(type TypeSymbol) bool -> GetSpecificityShape(
        type,
        out _,
        out _
    ) == SpecificityKind.TypeParameter

    /// A long `ValueTuple` whose `Rest` chain ends in a non-tuple (an open
    /// `TRest`) cannot flatten; its shape is the direct elements followed by
    /// that `Rest`, which (cref:CompareTupleRestSpecificity) compares as
    /// Roslyn's single Rest component.
    private func TryGetOpaqueRestTupleShape(type TypeSymbol, out elements ImmutableArray[TypeSymbol]) bool {
        elements = ImmutableArray[TypeSymbol].Empty
        let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
        var current = type
        while (current is ImportedTypeSymbol || current is ConstructedMetadataTypeSymbol) &&
            MetadataTypeSymbolQueries.TryGetConstructedGenericShape(current, out var name, out var arguments) &&
            name == "System.ValueTuple`8" &&
            arguments.Length == 8 {
            for var i = 0; i < 7; i++ {
                builder.Add(arguments[i])
            }
            current = StripSpecificityWrappers(arguments[7])
            if TupleTypeSymbol.TryGetTupleShape(current, out _) {
                return false
            }
        }
        if builder.Count == 0 {
            return false
        }
        builder.Add(current)
        elements = builder.ToImmutable()
        return true
    }

    /// Aggregates component comparisons as Roslyn does: one direction wins only
    /// when no component favours the other.
    internal func CompareAllOpenTypeSpecificity(
        candidate ImmutableArray[TypeSymbol],
        other ImmutableArray[TypeSymbol]
    ) int32 {
        if candidate.IsDefault || other.IsDefault || candidate.Length != other.Length {
            return 0
        }
        var result = 0
        for var i = 0; i < candidate.Length; i++ {
            let comparison = CompareOpenTypeSpecificity(candidate[i], other[i])
            if comparison == 0 {
                continue
            }
            if result == 0 {
                result = comparison
            } else if result != comparison {
                return 0
            }
        }
        return result
    }

    /// The one canonicalization step for (cref:CompareOpenTypeSpecificity):
    /// type → structural shape (kind, key, ordered components). Every
    /// spelling of a type reaches the same shape, so the comparison never
    /// sees two representations of one type:
    /// - reference-nullable, platform, annotation and by-ref wrappers are
    ///   stripped (betterness ignores nullability);
    /// - arrays and slices go through
    ///   (cref:StatementBinderHandleQueries.TryGetArrayShape), keyed by
    ///   vector or rank;
    /// - source tuples and `ValueTuple`s, including the nested `TRest`
    ///   chain of long tuples, go through (cref:TupleTypeSymbol.TryGetTupleShape)
    ///   and become one flat element list, which (cref:CompareTupleSpecificity)
    ///   regroups into Roslyn's 7 + `Rest` nesting; a chain ending in an open
    ///   `TRest` keeps that `Rest` as its last component
    ///   ((cref:TryGetOpaqueRestTupleShape));
    /// - metadata generics are keyed by definition full name
    ///   ((cref:MetadataTypeSymbolQueries.TryGetConstructedGenericShape)),
    ///   and G#'s structural aliases (`func`, `map`, `seq`, `chan`) by the
    ///   full name of the generic definition backing them
    ///   ((cref:Binder.TryGetImportedGenericDefinitionAndArguments)), so
    ///   `func(T) T` and `Func[T, int32]` share one key while unrelated
    ///   delegates keep their own;
    /// - source generics are keyed by their definition symbol.
    /// Anything else is a `Leaf`, which never orders.
    internal func GetSpecificityShape(
        type TypeSymbol,
        out key object?,
        out components ImmutableArray[TypeSymbol]
    ) SpecificityKind {
        let type = StripSpecificityWrappers(type)
        key = nil
        components = ImmutableArray[TypeSymbol].Empty
        if type is TypeParameterSymbol {
            return SpecificityKind.TypeParameter
        }
        if type.TryGetValueNullableUnderlying(out var valueUnderlying) {
            components = ImmutableArray.Create(valueUnderlying)
            return SpecificityKind.ValueNullable
        }
        if StatementBinderHandleQueries.TryGetArrayShape(type, out var element, out var isVector, out var rank) {
            key = SpecificityArrayKey(isVector, rank)
            components = ImmutableArray.Create(element)
            return SpecificityKind.Array
        }
        if TupleTypeSymbol.TryGetTupleShape(type, out var tupleElements) {
            components = tupleElements
            return SpecificityKind.Tuple
        }
        if TryGetOpaqueRestTupleShape(type, out var opaqueElements) {
            key = OpaqueTupleRestKey
            components = opaqueElements
            return SpecificityKind.Tuple
        }
        if type is PointerTypeSymbol pointer {
            components = ImmutableArray.Create(pointer.PointeeType)
            return SpecificityKind.Pointer
        }
        if (type is ImportedTypeSymbol || type is ConstructedMetadataTypeSymbol) &&
            MetadataTypeSymbolQueries.TryGetConstructedGenericShape(type, out var definitionName, out var arguments) {
            if definitionName == "System.Nullable`1" {
                components = arguments
                return SpecificityKind.ValueNullable
            }
            key = definitionName
            components = arguments
            return SpecificityKind.Generic
        }
        if GSharp
            .Core
            .CodeAnalysis
            .Binding
            .Binder
            .TryGetUserGenericArguments(type, out var userDefinition, out var userArguments) {
            key = userDefinition
            components = userArguments
            return SpecificityKind.Generic
        }
        if (
            type is FunctionTypeSymbol ||
                type is MapTypeSymbol ||
                type is SequenceTypeSymbol ||
                type is AsyncSequenceTypeSymbol ||
                type is ChannelTypeSymbol
        ) &&
            GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .TryGetImportedGenericDefinitionAndArguments(type, out var aliasDefinition, out var aliasArguments) &&
            aliasDefinition?.FullName is {} aliasName {
            key = aliasName
            components = aliasArguments
            return SpecificityKind.Generic
        }
        return SpecificityKind.Leaf
    }

    /// Marks a tuple shape whose last component is an opaque `Rest`.
    private let OpaqueTupleRestKey object = "ValueTuple.Rest"

    /// The one array key: `0` for a vector (SZARRAY), otherwise the CLR rank,
    /// so arrays of different shapes never compare their elements.
    private func SpecificityArrayKey(isVector bool, rank int32) int32 -> if isVector { 0 } else { rank }

    private func StripSpecificityWrappers(type TypeSymbol) TypeSymbol {
        var type = type
        while true {
            if type.TryGetReferenceNullableUnderlying(out var referenceUnderlying) {
                type = referenceUnderlying
            } else if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                type = platformUnderlying
            } else if type.TryGetNullabilityAnnotationBase(out var annotationBase) {
                type = annotationBase
            } else if type is ByRefTypeSymbol byRef {
                type = byRef.PointeeType
            } else {
                return type
            }
        }
    }

    private func TryRecoverErasedTypeArguments(
        openMethod MethodInfo?,
        recoveredSymbols ImmutableArray[TypeSymbol?],
        projectTypeArgument((Type) -> Type)?,
        @NotNullWhen(true) out typeArgs []?Type
    ) bool {
        typeArgs = nil
        if openMethod == nil ||
            recoveredSymbols.IsDefaultOrEmpty ||
            recoveredSymbols.Length != openMethod.GetGenericArguments().Length ||
            recoveredSymbols.Any(
                (symbol TypeSymbol?) -> symbol == nil || MemberLookup.IsSymbolicInferenceConflict(symbol)
            ) {
            return false
        }
        let result = [recoveredSymbols.Length]Type
        for var i = 0; i < result.Length; i++ {
            let symbol TypeSymbol? = recoveredSymbols[i]
            if symbol == nil {
                return false
            }
            if !MemberLookup.TryProjectErasedClrType(symbol, out var clrType) {
                return false
            }
            result[i] = (projectTypeArgument?(clrType) ?? clrType)
        }
        typeArgs = result
        return true
    }

    /// Issue #750 / ADR-0088: validates that [`typeArgs`](paramref)
    /// satisfies every CLR-level generic-parameter constraint declared on
    /// [`openMethod`](paramref). The runtime overload of
    /// (cref:MethodInfo.MakeGenericMethod(Type[])) performs this
    /// check itself and throws (cref:ArgumentException) on failure,
    /// but the (cref:System.Reflection.MetadataLoadContext) overload
    /// (used for every `/reference` assembly the binder consumes)
    /// silently accepts any closure regardless of constraints. Without this
    /// explicit check a `where T : class` candidate inferred with
    /// `T = Nullable<int>` survives applicability and the
    /// resolver picks the wrong overload, emitting IL that fails
    /// verification at runtime.
    /// @param openMethod The open generic method definition.
    /// @param typeArgs The candidate type arguments in declaration order.
    /// @param typeArgSymbols Issue #1325: the recovered symbolic type-argument vector (open-arity
    /// order), or `default`. Lets the value-type/struct
    /// constraint checks see through the `object` erasure of
    /// same-compilation user value types.
    /// @returns `true` when every constraint is satisfied.
    internal func SatisfiesGenericConstraints(
        openMethod MethodInfo?,
        typeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        missingArgHierarchy MissingArgHierarchyBox? = nil,
        allowPartialUnresolvedTypeArgs bool = false,
        deferAnnotatedNullabilityChecks bool = false
    ) bool {
        if openMethod == nil || typeArgs == nil {
            return true
        }
        var typeParams []Type
        try {
            typeParams = openMethod.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            missingArgHierarchy?.RecordMissingConstraint(openMethod)
            return false
        }
        if !SatisfiesDeclaredConstraints(
            typeParams,
            typeArgs,
            typeArgSymbols,
            out _,
            out _,
            missingArgHierarchy: missingArgHierarchy,
            constraintOwnerMethod: openMethod,
            allowPartialUnresolvedTypeArgs: allowPartialUnresolvedTypeArgs,
            deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
        ) {
            return false
        }
        // Reflection exposes constraints on the open method parameter even when
        // the method's declaring type is closed. Probe concrete receiver bounds
        // without inventing their erased nullability; receiver-aware validation
        // performs the annotated check when the symbolic receiver is available.
        if openMethod.DeclaringType is {} declaringType &&
            declaringType.IsGenericType &&
            !declaringType.ContainsGenericParameters &&
            typeArgs.Length == typeParams.Length &&
            !typeArgs.Any((arg Type) -> arg.IsSameAs(typeof(object))) &&
            (
                typeArgSymbols.IsDefaultOrEmpty ||
                    !typeArgSymbols.Any(
                        (arg TypeSymbol?) -> CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(arg)
                    )
            ) {
            let receiverArgs = declaringType.GetGenericArguments()
            if !receiverArgs.Any((arg Type) -> arg.IsSameAs(typeof(object))) {
                let receiverParams = declaringType.GetGenericTypeDefinition().GetGenericArguments()
                if receiverParams.Length == receiverArgs.Length {
                    return SatisfiesDeclaredConstraints(
                        receiverParams.Concat(typeParams).ToArray(),
                        receiverArgs.Concat(typeArgs).ToArray(),
                        default(ImmutableArray[TypeSymbol?]),
                        out _,
                        out _,
                        startIndex: receiverParams.Length,
                        missingArgHierarchy: missingArgHierarchy,
                        constraintOwnerMethod: openMethod,
                        allowPartialUnresolvedTypeArgs: allowPartialUnresolvedTypeArgs,
                        deferAnnotatedNullabilityChecks: true
                    )
                }
            }
        }
        return true
    }

    internal func SatisfiesGenericTypeConstraints(
        openType Type?,
        typeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
    ) bool {
        if openType == nil || typeArgs == nil || !openType.IsGenericTypeDefinition {
            return true
        }
        var typeParams []Type
        try {
            typeParams = openType.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        return SatisfiesDeclaredConstraints(typeParams, typeArgs, typeArgSymbols, out _, out _)
    }

    /// Issue #5569: whether a closed type argument satisfies the declared constraints of one method or type
    /// parameter, by the rules that a candidate's inferred type arguments use.
    /// @param typeParameter The generic parameter.
    /// @param typeArgument The closed type argument.
    /// @returns `true` when every declared constraint holds.
    internal func SatisfiesTypeParameterConstraints(
        typeParameter Type,
        typeArgument Type
    ) bool -> SatisfiesDeclaredConstraints(
        []Type{typeParameter},
        []Type{typeArgument},
        default(ImmutableArray[TypeSymbol?]),
        out _,
        out _
    )

    internal func SatisfiesMethodConstraintsWithReceiver(
        openDeclaringType Type?,
        receiverTypeArgs ImmutableArray[TypeSymbol],
        closedOrOpenMethod MethodInfo?,
        methodTypeArgSymbols ImmutableArray[TypeSymbol?],
        references ReferenceResolver? = nil
    ) bool -> SatisfiesMethodConstraintsWithReceiver(
        openDeclaringType,
        receiverTypeArgs,
        closedOrOpenMethod,
        methodTypeArgSymbols,
        out _,
        out _,
        references
    )

    internal func SatisfiesMethodConstraintsWithReceiver(
        openDeclaringType Type?,
        receiverTypeArgs ImmutableArray[TypeSymbol],
        closedOrOpenMethod MethodInfo?,
        methodTypeArgSymbols ImmutableArray[TypeSymbol?],
        out missingConstraintMethod MethodInfo?,
        out missingArgumentHierarchyType Type?,
        references ReferenceResolver? = nil
    ) bool -> SatisfiesMethodConstraintsWithReceiver(
        openDeclaringType,
        receiverTypeArgs,
        closedOrOpenMethod,
        methodTypeArgSymbols,
        out missingConstraintMethod,
        out missingArgumentHierarchyType,
        out _,
        references
    )

    internal func SatisfiesMethodConstraintsWithReceiver(
        openDeclaringType Type?,
        receiverTypeArgs ImmutableArray[TypeSymbol],
        closedOrOpenMethod MethodInfo?,
        methodTypeArgSymbols ImmutableArray[TypeSymbol?],
        out missingConstraintMethod MethodInfo?,
        out missingArgumentHierarchyType Type?,
        out defaultConstructorFailure DefaultConstructorConstraintFailure?,
        references ReferenceResolver? = nil
    ) bool {
        missingConstraintMethod = nil
        missingArgumentHierarchyType = nil
        defaultConstructorFailure = nil
        if openDeclaringType == nil ||
            receiverTypeArgs.IsDefaultOrEmpty ||
            closedOrOpenMethod == nil ||
            !closedOrOpenMethod.IsGenericMethod {
            return true
        }
        let methodDef = if closedOrOpenMethod.IsGenericMethodDefinition {
            closedOrOpenMethod
        } else {
            closedOrOpenMethod.GetGenericMethodDefinition()
        }
        let openMethod = MemberLookup.TryGetOpenMethodOnDeclaringType(openDeclaringType, methodDef)
        if openMethod == nil || !openMethod.IsGenericMethodDefinition {
            return true
        }
        var declaringTypeParams []Type
        var methodTypeParams []Type
        try {
            declaringTypeParams = openDeclaringType.GetGenericArguments()
            methodTypeParams = openMethod.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            missingConstraintMethod = openMethod
            return false
        }
        if declaringTypeParams.Length != receiverTypeArgs.Length {
            return true
        }
        let effectiveMethodSymbols = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(
            closedOrOpenMethod,
            methodTypeArgSymbols
        )
        if effectiveMethodSymbols.IsDefaultOrEmpty || effectiveMethodSymbols.Length != methodTypeParams.Length {
            return true
        }
        let closedMethodArgs = if closedOrOpenMethod.IsGenericMethodDefinition {
            methodTypeParams
        } else {
            closedOrOpenMethod.GetGenericArguments()
        }
        let totalCount = declaringTypeParams.Length + methodTypeParams.Length
        let combinedParams = [totalCount]Type
        let combinedClrArgs = [totalCount]Type
        let combinedSymbols = ImmutableArray.CreateBuilder[TypeSymbol?](totalCount)
        let contextObject = ResolveObjectInSameContext(openDeclaringType) ?? typeof(object)
        for var i = 0; i < declaringTypeParams.Length; i++ {
            combinedParams[i] = declaringTypeParams[i]
            combinedClrArgs[i] = CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                receiverTypeArgs[i],
                references
            ) ??
                contextObject
            combinedSymbols.Add(receiverTypeArgs[i])
        }
        for var j = 0; j < methodTypeParams.Length; j++ {
            let idx = declaringTypeParams.Length + j
            combinedParams[idx] = methodTypeParams[j]
            combinedClrArgs[idx] = CallBindingHandleQueries.GetUnwrappedReflectionTypeOrNull(
                effectiveMethodSymbols[j],
                references
            ) ??
                (
                    if j < closedMethodArgs.Length &&
                        (effectiveMethodSymbols[j] == nil || !closedMethodArgs[j].IsGenericParameter) {
                        closedMethodArgs[j]
                    } else {
                        contextObject
                    }
                )
            combinedSymbols.Add(effectiveMethodSymbols[j])
        }
        let combinedSymbolsImmutable = combinedSymbols.MoveToImmutable()
        let probe = MissingArgHierarchyBox()
        let normalisedArgs = NormaliseErasedTypeArgsForConstraintCheck(combinedClrArgs, combinedSymbolsImmutable)
        let ok = SatisfiesDeclaredConstraints(
            combinedParams,
            normalisedArgs,
            combinedSymbolsImmutable,
            out _,
            out _,
            startIndex: declaringTypeParams.Length,
            missingArgHierarchy: probe,
            constraintOwnerMethod: openMethod
        )
        if !ok {
            missingConstraintMethod = probe.MissingConstraintMethod
            missingArgumentHierarchyType = probe.First
            if probe.DefaultConstructorConstraintFailed {
                defaultConstructorFailure = FindDefaultConstructorOnlyFailure(
                    combinedParams,
                    normalisedArgs,
                    combinedSymbolsImmutable,
                    declaringTypeParams.Length,
                    openMethod
                )
            }
        }
        return ok
    }

    internal func SatisfiesSingleGenericParameterConstraints(
        typeParam Type,
        erasedArg Type,
        argSymbol TypeSymbol
    ) bool -> SatisfiesDeclaredConstraints(
        []Type{typeParam},
        []Type{erasedArg},
        ImmutableArray.Create[TypeSymbol?](argSymbol),
        out _,
        out _
    )

    private func SatisfiesDeclaredConstraints(
        typeParams []Type,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        out failedIndex int32,
        out failedConstraint Type?,
        startIndex int32 = 0,
        missingArgHierarchy MissingArgHierarchyBox? = nil,
        constraintOwnerMethod MethodInfo? = nil,
        allowPartialUnresolvedTypeArgs bool = false,
        deferAnnotatedNullabilityChecks bool = false
    ) bool {
        failedIndex = -1
        failedConstraint = nil
        if typeParams.Length != typeArgs.Length {
            return true
        }
        for var i = startIndex; i < typeParams.Length; i++ {
            failedIndex = i
            failedConstraint = nil
            let param = typeParams[i]
            let arg Type? = typeArgs[i]
            if arg == nil || arg.IsGenericParameter {
                continue
            }
            var attrs GenericParameterAttributes
            try {
                attrs = param.GenericParameterAttributes
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                failedConstraint = param
                missingArgHierarchy?.RecordMissingConstraint(constraintOwnerMethod)
                return false
            }
            let argSymbol TypeSymbol? = if !typeArgSymbols.IsDefaultOrEmpty && i < typeArgSymbols.Length {
                typeArgSymbols[i]
            } else {
                default(TypeSymbol?)
            }
            if arg.IsPointer ||
                arg.IsByRef ||
                arg.IsFunctionPointer ||
                argSymbol is PointerTypeSymbol or
                FunctionPointerTypeSymbol or
                ByRefTypeSymbol {
                return false
            }
            // A by-ref-like argument is admitted only for a parameter that
            // declares `allows ref struct` (issues #367, #5216). Live
            // reflection rejects it on any other parameter, so this is ordinary
            // inapplicability, not a compiler identity/context failure.
            if ClrTypeUtilities.IsByRefLike(arg) && !ClrTypeUtilities.AllowsByRefLikeArgument(attrs) {
                return false
            }
            let special = attrs & GenericParameterAttributes.SpecialConstraintMask
            // Keep nullability for annotation checks. Use the underlying symbol for CLR type bounds (#6894).
            let unwrappedArgSymbol = argSymbol?.StripTopLevelReferenceNullability()
            let argIsUserValueType = argSymbol != nil && IsValueTypeErasedSymbol(argSymbol)
            let argIsOpenValueTuple = argSymbol != nil &&
                CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(argSymbol) &&
                !NullableLifting.IsAnyValueTypeNullable(argSymbol) &&
                argSymbol.StripTopLevelPlatform() is TupleTypeSymbol
            let argIsUserReferenceType = unwrappedArgSymbol is StructSymbol &&
                unwrappedArgSymbol.IsClass == true &&
                !MetadataTypeSymbolQueries.IsImportedAggregate(unwrappedArgSymbol)
            let parameterNullability = GetDeclaredGenericParameterNullability(param)
            var argIsValueType = false
            var argValueTypeLoadFailed = false
            if (
                special & (
                    GenericParameterAttributes.ReferenceTypeConstraint |
                    GenericParameterAttributes.NotNullableValueTypeConstraint |
                    GenericParameterAttributes.DefaultConstructorConstraint
                )
            ) != 0 &&
                !argIsUserValueType &&
                !argIsOpenValueTuple {
                try {
                    argIsValueType = arg.IsValueType
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    argValueTypeLoadFailed = true
                }
            }
            if (special & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
                // `where T : class` — arg must be a reference type (not a
                // value type, not Nullable<T>).
                if argValueTypeLoadFailed {
                    missingArgHierarchy?.Record(arg)
                    return false
                }
                if argIsValueType ||
                    argIsUserValueType ||
                    argIsOpenValueTuple ||
                    (
                        unwrappedArgSymbol is TypeParameterSymbol parameter &&
                            !GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(parameter)
                    ) {
                    return false
                }
                if parameterNullability == ReferenceNullabilityKind.NotNull &&
                    argSymbol != nil &&
                    !GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesNotNullConstraint(argSymbol) {
                    return false
                }
            } else if HasDeclaredNotNullConstraint(param) {
                if NullableLifting.IsValueTypeNullableClr(arg) ||
                    (
                        argSymbol != nil &&
                            !IsMapReferenceKeyView(param, argSymbol) &&
                            !GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesNotNullConstraint(argSymbol)
                    ) {
                    return false
                }
            }
            if (special & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
                // `where T : struct` — arg must be a non-nullable value type.
                // A user struct/enum (erased to `object`) satisfies this even
                // though `arg.IsValueType` is false for the placeholder.
                if !argIsUserValueType && !argIsOpenValueTuple && argValueTypeLoadFailed {
                    missingArgHierarchy?.Record(arg)
                    return false
                }
                if !argIsUserValueType &&
                    !argIsOpenValueTuple &&
                    (!argIsValueType || NullableLifting.IsValueTypeNullableClr(arg)) {
                    return false
                }
                if HasDeclaredUnmanagedConstraint(param) &&
                    argSymbol != nil &&
                    !GSharp.Core.CodeAnalysis.Binding.Binder.IsUnmanagedTypeForConstraint(argSymbol) {
                    return false
                }
            }
            if (special & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
                (special & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 {
                // `where T : new()` — arg must have a public parameterless
                // constructor. Value types always satisfy this implicitly;
                // reference types require an actual ctor.
                if argValueTypeLoadFailed {
                    missingArgHierarchy?.Record(arg)
                    return false
                }
                if !argIsUserValueType &&
                    !argIsOpenValueTuple &&
                    !SatisfiesClrDefaultConstructorConstraint(arg, argSymbol) {
                    if missingArgHierarchy is not{RelaxDefaultConstructorConstraint: true} {
                        if missingArgHierarchy != nil {
                            missingArgHierarchy.DefaultConstructorConstraintFailed = true
                        }
                        return false
                    }
                }
            }
            // Type-bound constraints — `where T : SomeBase`,
            // `where T : ISomething`, or a dependent bound such as
            // `where TResult : T`. Substitute the complete type-argument
            // vector before testing the constraint.
            var typeConstraints []Type
            try {
                typeConstraints = param.GetGenericParameterConstraints()
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                // A missing constraint assembly prevents proving the bound (#6425).
                // Distinguish unreadable type bounds from special-flag failures (`failedConstraint == nil`)
                // so known `class`/`struct`/`new()` violations still report GS0152 (#6023).
                failedConstraint = param
                missingArgHierarchy?.RecordMissingConstraint(constraintOwnerMethod)
                return false
            }
            for var c = 0; c < typeConstraints.Length; c++ {
                var constraint Type? = typeConstraints[c]
                if constraint == nil {
                    continue
                }
                // Issue #4041: keep the UNSUBSTITUTED bound. A bound that
                // mentions another type parameter (`where U : IList<T>`) is
                // DEPENDENT, and substituting the erased vector into it is
                // exactly what loses the answer: two distinct same-compilation
                // classes both project to the `System.Object` placeholder, so
                // `Coupled[A, List[Bee]]` becomes `Coupled<object, List<object>>`
                // and `List<object>` honestly does satisfy `IList<object>`. The
                // symbolic vector still distinguishes `A` from `Bee`, so ask it
                // first and only fall through to the CLR comparison when it has
                // no closed answer.
                let rawConstraint = constraint
                // Issue #6296: defer a single type-bound obligation when it
                // mentions a generic parameter whose binding is absent from
                // `typeParams` — either a sibling method parameter during a
                // partial single-parameter probe (`SatisfiesSingleGenericParameterConstraints`)
                // or an erased/open declaring-type parameter before receiver-aware
                // validation. Keep already-closed non-erased declaring owners
                // (e.g. `StringHost : Host<string>`) enforced immediately.
                if (
                    rawConstraint.ContainsGenericParameters &&
                        !HasAllMentionedGenericParameters(rawConstraint, typeParams)
                ) ||
                    (
                        !typeParams.Any((tp Type) -> tp.DeclaringMethod == nil) &&
                            OpenMethodConstraintMentionsErasedDeclaringTypeParameter(param, c)
                    ) {
                    continue
                }
                try {
                    for var p = 0; p < typeParams.Length; p++ {
                        constraint = SubstituteClrType(constraint!!, typeParams[p], typeArgs[p])
                    }
                } catch (ArgumentException) {
                    // A cross-context type argument can make the substitution
                    // itself fail. It did not disprove the language constraint;
                    // the MakeGenericMethod failure is classified below.
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    failedConstraint = param
                    missingArgHierarchy?.RecordMissingConstraint(constraintOwnerMethod)
                    return false
                }
                if allowPartialUnresolvedTypeArgs &&
                    constraint is {} openConstraint &&
                    (openConstraint.IsGenericParameter || openConstraint.ContainsGenericParameters) {
                    if !SatisfiesPartialOpenGenericConstraint(
                        param,
                        c,
                        rawConstraint,
                        openConstraint,
                        typeParams,
                        typeArgs,
                        typeArgSymbols,
                        arg,
                        argSymbol
                    ) {
                        failedConstraint = openConstraint
                        return false
                    }
                    continue
                }
                let annotatedCandidate = argSymbol ??
                    TypeSymbol.FromClrTypeWithoutNullability(arg, NullabilityFreeReason.TypeStructure)
                // Issue #6388: only CLR-only prefilters (`deferAnnotatedNullabilityChecks`) lack
                // symbolic nullability for erased generic arguments or mentioned parameters; real
                // resolution drops `typeArgSymbols` only when every argument is genuinely non-null
                // (#4988), so keep annotated generic constraint checks active there.
                var deferGenericAnnotatedCheck = false
                if deferAnnotatedNullabilityChecks {
                    if argSymbol == nil && arg.IsGenericType {
                        deferGenericAnnotatedCheck = true
                    } else if rawConstraint.ContainsGenericParameters {
                        for var p = 0; p < typeParams.Length; p++ {
                            if MentionsGenericParameter(rawConstraint, typeParams[p]) &&
                                (
                                    typeArgSymbols.IsDefaultOrEmpty ||
                                        p >= typeArgSymbols.Length ||
                                        typeArgSymbols[p] == nil
                                ) {
                                deferGenericAnnotatedCheck = true
                                break
                            }
                        }
                    }
                }
                if (
                    (rawConstraint.IsGenericType && !deferGenericAnnotatedCheck) ||
                        annotatedCandidate.IsStatedNullable ||
                        unwrappedArgSymbol is TypeParameterSymbol
                ) &&
                    !SatisfiesAnnotatedClrTypeConstraint(
                        param,
                        c,
                        rawConstraint,
                        typeParams,
                        typeArgs,
                        typeArgSymbols,
                        annotatedCandidate
                    ) {
                    failedConstraint = constraint
                    return false
                }
                // Issue #4041 / #6296: evaluate constructed generic constraints
                // through canonical annotated CLR relationship projection
                // whenever either side carries an erased type argument or type
                // parameter, checking every argument of each projection
                // atomically (variance at top level only, identity inside
                // invariant positions, inner nullability preserved).
                // Defer when the constraint mentions a declaring-type parameter
                // whose actual receiver bindings are not yet in `typeParams`.
                if rawConstraint.IsGenericType &&
                    (
                        AnyDependentPositionIsErased(rawConstraint, typeParams, typeArgs, typeArgSymbols) ||
                            IsSlotErasedForDependentCheck(argSymbol, arg)
                    ) {
                    let metadataFailureMark = ClrNullability.MarkMetadataReadFailures()
                    if TryEvaluateGenericConstraintSymbolically(
                        param,
                        c,
                        rawConstraint,
                        typeParams,
                        typeArgs,
                        typeArgSymbols,
                        unwrappedArgSymbol ?? argSymbol,
                        out var genericSatisfied
                    ) {
                        if genericSatisfied {
                            continue
                        }
                        failedConstraint = constraint
                        return false
                    }
                    if ClrNullability.MetadataReadFailedSince(metadataFailureMark) {
                        RecordMissingHierarchy(missingArgHierarchy, arg, argSymbol, constraint)
                        failedConstraint = constraint
                        return false
                    }
                }
                if constraint!!.IsGenericParameter || constraint!!.ContainsGenericParameters {
                    continue
                }
                // Issue #4032: from here on, every `return false` in this loop
                // is a type-BOUND constraint failure, so name the bound that
                // failed. Callers that only want a yes/no discard it.
                failedConstraint = constraint
                // Issue #4041 / #4063: bare dependent bound (`where TDerived : TBase`)
                // over an erased vector is answered via `Binder.SatisfiesDependentBound`.
                if rawConstraint.IsGenericParameter &&
                    AnyDependentPositionIsErased(rawConstraint, typeParams, typeArgs, typeArgSymbols) &&
                    TrySatisfiesDependentBoundSymbolically(
                        rawConstraint,
                        typeParams,
                        typeArgSymbols,
                        if IsNullableDependentConstraintRow(param, c) {
                            unwrappedArgSymbol ?? argSymbol
                        } else {
                            argSymbol
                        },
                        out var dependentSatisfied
                    ) {
                    if dependentSatisfied {
                        continue
                    }
                    // Issue #4063: for a BARE dependent bound the substituted
                    // `constraint` is the erased placeholder — `object` — and a
                    // message reading "does not satisfy the 'System.Object'
                    // constraint" names the erasure rather than the bound the
                    // author wrote. The UNSUBSTITUTED bound is the generic
                    // parameter itself, whose `Name` is `TBase`.
                    failedConstraint = rawConstraint
                    return false
                }
                if unwrappedArgSymbol is {} handleFallbackSymbol &&
                    ConversionMetadataHelpers.IsHandleBackedType(handleFallbackSymbol) &&
                    IsSlotErasedForDependentCheck(handleFallbackSymbol, arg) &&
                    CanCheckSubstitutedConstraintOnClrType(rawConstraint, typeParams, typeArgs, typeArgSymbols) {
                    if CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(
                        handleFallbackSymbol,
                        constraint!!
                    ) {
                        continue
                    }
                    return false
                }
                // Issue #2617: a same-compilation type argument is represented by
                // `object` while imported generic methods are resolved. Check CLR
                // interface constraints against the symbol's declared interfaces
                // instead of the placeholder. This is the Oahu
                // SettingsManager.GetUserSettings[UserSettings]() shape.
                if constraint!!.IsInterface &&
                    unwrappedArgSymbol is {} interfaceSymbol &&
                    CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(interfaceSymbol) {
                    let targetExactOnClr = CanCheckSubstitutedConstraintOnClrType(
                        rawConstraint,
                        typeParams,
                        typeArgs,
                        typeArgSymbols
                    )
                    if ErasedSymbolSatisfiesInterfaceConstraint(
                        interfaceSymbol,
                        constraint!!,
                        requireExactGenericCandidate: targetExactOnClr
                    ) {
                        continue
                    }
                    // Issue #4070 / #6296: walk the forwarded type-parameter
                    // chain when the target constraint is exact on CLR;
                    // candidate-side erasure is guarded inside the walk.
                    if interfaceSymbol is TypeParameterSymbol erasedTypeParameter &&
                        targetExactOnClr &&
                        TypeParameterSatisfiesClrInterfaceBound(erasedTypeParameter, constraint!!) {
                        continue
                    }
                    RecordMissingHierarchy(missingArgHierarchy, arg, argSymbol, constraint)
                    return false
                }
                // Issue #1325: a `where T : struct` parameter carries an implicit
                // `System.ValueType` base constraint in metadata (and an enum a
                // `System.Enum` one). A same-compilation user value type is erased
                // to a `System.Object` placeholder, which is not name-assignable
                // to `ValueType`/`Enum` by the plain `IsAssignableByName` check
                // below, so a base-type (class, non-interface) constraint needs
                // the symbolic derivation check instead.
                // Issue #1833: the former version of this guard unconditionally
                // treated *every* `ValueType`/`Enum`-named constraint as satisfied
                // once `argIsUserValueType` was true — so a plain (non-enum)
                // struct, or a bare `[T struct]` type parameter with no `Enum`
                // bound, silently bound through `Enum.TryParse[T]`'s `where T :
                // Enum` constraint and only failed later at CLR verification.
                // `ValueTypeErasedSymbolSatisfiesBaseConstraint` walks the
                // recovered symbol's real derivation/constraint chain so
                // `ValueType`/`Object` are still trivially satisfied by any
                // struct/enum, but `Enum` (or any other concrete base) is only
                // satisfied by an actual enum or a type parameter that itself
                // carries that same base bound.
                if (argIsUserValueType || argIsOpenValueTuple) && !constraint!!.IsInterface {
                    if argSymbol is {} constrainedValueTypeSymbol &&
                        ValueTypeErasedSymbolSatisfiesBaseConstraint(constrainedValueTypeSymbol, constraint) {
                        continue
                    }
                    return false
                }
                // A same-compilation user class also has no CLR Type during
                // binding and is represented by an object placeholder. Check
                // its symbolic base chain for concrete class constraints.
                if argIsUserReferenceType && !constraint!!.IsInterface {
                    if unwrappedArgSymbol is StructSymbol userReferenceType &&
                        UserReferenceTypeErasedSymbolSatisfiesBaseConstraint(
                            userReferenceType,
                            constraint,
                            requireExactGenericCandidate: CanCheckSubstitutedConstraintOnClrType(
                                rawConstraint,
                                typeParams,
                                typeArgs,
                                typeArgSymbols
                            )
                        ) {
                        continue
                    }
                    return false
                }
                // Issue #4083: a TYPE PARAMETER type argument erases to the
                // same `System.Object` placeholder, and for a BASE-CLASS bound
                // none of the arms above match it — so `IsAssignableByName`
                // below was asked whether `object` derives from
                // `SchemeOptions`, said no, and the candidate was silently
                // FILTERED out of overload resolution. The author saw
                // `GS0159 Cannot find function NeedsScheme.` rather than a
                // constraint message, on a program `csc` accepts:
                // `Probes.NeedsScheme[T]()` inside
                // `func callIt[T SchemeOptions]()` forwards
                // `where T : SchemeOptions` in every instantiation. This is
                // #4070's repair one bound-kind over — the generic-TYPE
                // construction path has walked the parameter's own class
                // chain since #4037, and this calls the SAME walk.
                //
                // Monotone in the satisfaction direction: it only turns a
                // `false` into a `true`, never the reverse, so no program the
                // CLR refuses becomes acceptable.
                //
                // Guarded on the UNSUBSTITUTED bound mentioning no type
                // parameter, the same skip #4031/#4041 apply and #4070 paid
                // for on the interface half: `where T : Base<T>` and a
                // same-compilation `Base<Gs>` both project to `Base<object>`,
                // so the walk would "prove" an implication that does not hold.
                // Issue #6296: use the same substituted-constraint soundness
                // check as the interface arm above, and unwrap reference-nullable
                // wrappers (top-level nullability was already checked above).
                if unwrappedArgSymbol is TypeParameterSymbol erasedBoundedParameter &&
                    CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(erasedBoundedParameter) &&
                    !constraint!!.IsInterface &&
                    CanCheckSubstitutedConstraintOnClrType(rawConstraint, typeParams, typeArgs, typeArgSymbols) &&
                    TypeParameterSatisfiesClrClassBound(erasedBoundedParameter, constraint!!) {
                    continue
                }
                try {
                    if !ClrTypeUtilities.IsAssignableByName(constraint, arg) {
                        RecordMissingHierarchy(missingArgHierarchy, arg, argSymbol, constraint)
                        return false
                    }
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    missingArgHierarchy?.Record(arg)
                    return false
                }
            }
        }
        failedIndex = -1
        failedConstraint = nil
        return true
    }

    private func SelectMissingConstraintBox(
        openMethod MethodInfo,
        rawParameters []ParameterInfo,
        ignoredTrailing int32,
        argTypes IReadOnlyList[Type?],
        expanded bool,
        missingArgHierarchy MissingArgHierarchyBox?
    ) MissingArgHierarchyBox? {
        if missingArgHierarchy == nil ||
            !CandidateArityAcceptsCall(rawParameters, ignoredTrailing, argTypes.Count, expanded) {
            return nil
        }
        // For imported `[Extension]` methods, skip recording missing constraints when
        // parameter 0 (`this`) is a concrete non-generic type provably incompatible
        // with a healthy receiver (e.g. `Healthy<T>(this string, T)` called on `int`) (#6425).
        if rawParameters.Length > 0 &&
            argTypes.Count > 0 &&
            argTypes[0] is {} recvType &&
            !recvType.ContainsGenericParameters &&
            !ClrTypeUtilities.AreSame(recvType, typeof(object)) &&
            openMethod.IsStatic &&
            MemberLookup.HasExtensionAttribute(openMethod) {
            let p0 = rawParameters[0].ParameterType
            let p0Target = if p0.IsByRef { p0.GetElementType() } else { p0 }
            if p0Target != nil &&
                !p0Target.ContainsGenericParameters &&
                !p0Target.IsGenericParameter &&
                !p0Target.IsInterface &&
                ClassifyImplicit(p0Target, recvType) == ImplicitConversionKind.None &&
                !HasHierarchyLoadFailure(recvType) {
                return nil
            }
        }
        return missingArgHierarchy
    }

    internal func CandidateArityAcceptsCall(
        parameters []ParameterInfo,
        ignoredTrailing int32,
        argCount int32,
        expanded bool
    ) bool {
        let effectiveCount = parameters.Length - ignoredTrailing
        if effectiveCount < 0 {
            return false
        }
        var required = 0
        for var i = 0; i < effectiveCount; i++ {
            let p = parameters[i]
            let isLast = i == effectiveCount - 1
            if expanded && isLast && IsParamsArrayParameter(p) {
                return argCount >= required
            }
            if !p.IsOptional && !p.HasDefaultValue {
                required++
            }
        }
        return !expanded && argCount >= required && argCount <= effectiveCount
    }

    private let HierarchyLoadFailureCache ConditionalWeakTable[Type, string] = ConditionalWeakTable[Type, string]()
    private const HierarchyLoadFailedSentinel string = "F"
    private const HierarchyLoadHealthySentinel string = "H"

    private func RecordMissingArgHierarchyFromTypes(
        argTypes IReadOnlyList[Type?],
        explicitTypeArgs IReadOnlyList[Type]?,
        missingArgHierarchy MissingArgHierarchyBox
    ) {
        for var i = 0; i < argTypes.Count; i++ {
            RecordMissingHierarchy(missingArgHierarchy, argTypes[i], missingArgHierarchy.SourceArgumentType?(i))
        }
        if explicitTypeArgs != nil {
            for typeArg in explicitTypeArgs {
                RecordMissingHierarchy(missingArgHierarchy, typeArg, nil)
            }
        }
    }

    /// Records why the type arguments of [`method`](paramref) could not be inferred. A missing base is no reason when the
    /// inference fails with every assembly: a type parameter that no parameter names, an argument whose parameter names
    /// none, and an argument that is no array for a parameter `T[]`.
    /// O(n * m) time for n parameters and m type parameters.
    private func RecordFailedInference(
        method MethodInfo,
        ignoredTrailing int32,
        argTypes IReadOnlyList[Type?],
        argumentNames IReadOnlyList[string?]?,
        expanded bool,
        missingArgHierarchy MissingArgHierarchyBox?
    ) {
        let parameters = method.GetParameters()[.. ^ignoredTrailing]
        var mapping []?int32 = nil
        if SelectMissingConstraintBox(method, parameters, 0, argTypes, expanded, missingArgHierarchy) == nil ||
            HasAnyNamedArgument(argumentNames) &&
            !TryBuildNamedArgumentMapping(parameters, argTypes.Count, argumentNames!!, expanded, out mapping) {
            return
        }
        for typeParameter in method.GetGenericArguments() {
            if !parameters.Any(parameter -> MentionsGenericParameter(parameter.ParameterType, typeParameter)) {
                return
            }
        }
        for var i = 0; i < argTypes.Count; i++ {
            let slot = MapArgumentToParameter(mapping, i, parameters.Length - 1, expanded)
            let parameterType = parameters[slot].ParameterType
            // In the expanded form, the last parameter receives the argument as an element.
            let element = if expanded && slot == parameters.Length - 1 {
                GetParamsElementClrType(parameterType)
            } else {
                nil
            }
            let target = element ?? parameterType
            if target.ContainsGenericParameters && !(target.IsArray && argTypes[i]?.IsArray == false) {
                RecordMissingHierarchy(
                    missingArgHierarchy,
                    argTypes[i],
                    missingArgHierarchy?.SourceArgumentType?(i),
                    target
                )
            }
        }
    }

    /// Classifies the conversion of a function value to [`target`](paramref) when a base of its result is missing. The value
    /// converts when its result does so with every base. When only the missing base decides, the result is noted: the
    /// conversions of the symbols may still accept the argument, because they know the bound of a type parameter. A literal
    /// is not asked, because it binds its body to the target.
    private func ClassifyMissingResult(
        box MissingArgHierarchyBox?,
        slot int32,
        type Type?,
        target Type
    ) ImplicitConversionKind {
        if box?.IsFunctionLiteral?(slot) == false &&
            box?.SourceArgumentType?(slot)?.StripToBareShape() is FunctionTypeSymbol function &&
            ConversionMetadataHelpers.IsReferenceTypeForVariance(function.ReturnType) &&
            MissingHierarchySearch(true).Find(
                MemberLookupHandleQueries.GetReflectionTypeOrNull(function.ReturnType),
                function.ReturnType
            ) is {} unloadable {
            if ResultConverts(function.ReturnType, target, type, whenBaseIsMissing: false) {
                return ImplicitConversionKind.DelegateReturnCovariance
            }
            if ResultConverts(function.ReturnType, target, type, whenBaseIsMissing: true) {
                box?.NoteResult(unloadable)
            }
        }
        return ImplicitConversionKind.None
    }

    /// Whether [`source`](paramref) and [`target`](paramref) are constructions of one delegate type, and
    /// [`result`](paramref), the result of the first, converts to the result of the second under the assumption
    /// [`whenBaseIsMissing`](paramref) about a type whose bases cannot be loaded.
    private func ResultConverts(result TypeSymbol, target Type, source Type?, whenBaseIsMissing bool) bool {
        if !SameOpenDefinitionName(target, source) ||
            !ClrLoadContext.TryGetDelegateSignature(target, out var targetParams, out var targetReturn) ||
            !ClrLoadContext.TryGetDelegateSignature(source, out var sourceParams, out var sourceReturn) {
            return false
        }
        for var i = 0; i < targetParams.Length; i++ {
            if !IsVariantAssignable(target: sourceParams[i], source: targetParams[i]) {
                return false
            }
        }
        return ResultVariance(whenBaseIsMissing, TypeSymbol.ContainsTypeParameter(result)).Converts(
            sourceReturn,
            targetReturn,
            symbol: result
        )
    }

    /// Records why a rejected argument may still convert to [`target`](paramref): a part of its hierarchy is in a missing
    /// assembly. Without a target, every part counts. The first record stays.
    private func RecordMissingHierarchy(
        box MissingArgHierarchyBox?,
        type Type?,
        symbol TypeSymbol?,
        target Type? = nil
    ) {
        // The search through all parts goes first: it is cached for CLR types, and finds nothing in most programs.
        if box != nil &&
            box.First == nil &&
            MissingHierarchySearch(true).Find(type, symbol) is {} part &&
            (
                if target == nil || TypeArgumentsCanDecide(type, target) {
                    part
                } else {
                    MissingHierarchySearch(false).Find(type, symbol)
                }
            ) is {} unloadable {
            box.Record(unloadable)
        }
    }

    /// Whether the type arguments or the element of [`source`](paramref) can decide a conversion to
    /// [`target`](paramref), or the inference from it. They count only where the source reaches the definition of the
    /// target: `List<Leaf>` never becomes an `IDisposable` or a `Queue<T>`, but `IEnumerable<Leaf>` converts to
    /// `IEnumerable<IDisposable>` when `Leaf` converts to `IDisposable`. An inference takes any type argument, so there
    /// only one that has to match a construction counts: `IEnumerable<IEnumerable<T>>`. A target can also declare a
    /// conversion from an array or a generic type, as `ReadOnlySpan<T>` does.
    private func TypeArgumentsCanDecide(source Type?, target Type) bool {
        let bare = PeelByRef(target) ?? target
        if bare.ContainsGenericParameters {
            let parts = if bare.IsArray { []Type{bare.GetElementType()!!} } else { bare.GetGenericArguments() }
            return parts.Any(part -> !part.IsGenericParameter && part.ContainsGenericParameters)
        }
        try {
            return ReachesDefinition(source, bare) ||
                bare
                    .GetMember("op_Implicit", MemberTypes.Method, BindingFlags.Public | BindingFlags.Static)
                    .OfType[MethodInfo]()
                    .Any(
                        conversion -> conversion
                            .GetParameters()
                            .Any(from -> ReachesDefinition(source, from.ParameterType))
                    )
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
    }

    /// Whether [`source`](paramref) can be an array for an array type, or a construction of the definition of a generic
    /// type. The CLR type `object` stands for a type parameter or a type of this compilation: neither is an array, and its
    /// bases are not visible here.
    private func ReachesDefinition(source Type?, target Type) bool -> if target.IsArray {
        source == nil || source.IsArray
    } else {
        target.IsGenericType &&
            (
                source == nil ||
                    ClrTypeUtilities.AreSame(source, typeof(object)) ||
                    ClrTypeUtilities
                        .EnumerateSelfAndInterfaces(source, includeSelfWhenClass: true)
                        .Any(type -> SameOpenDefinitionName(type, target))
            )
    }

    /// Whether a base class or an interface of [`type`](paramref) itself cannot be loaded. Unlike
    /// `HasHierarchyLoadFailure`, it does not look at type arguments and elements.
    private func HasMissingBase(type Type) bool {
        if type.IsGenericParameter ||
            ClrTypeUtilities.IsUnfinishedEmitType(type) ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(type) {
            return false
        }
        try {
            for var ancestor = type.BaseType; ancestor != nil; ancestor = ancestor!!.BaseType {
                // Reading `BaseType` is the check: it throws when the assembly of a base class is missing.
            }
            type.GetInterfaces()
            return false
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        } catch (NotSupportedException) {
            return false
        }
    }

    /// Finds the CLR type whose hierarchy cannot be loaded, by a depth-first search through the types that an argument can
    /// convert to: the bounds of a type parameter, and the imported bases and interfaces of a type of this compilation.
    /// With `FollowsTypeArguments`, the type arguments and elements of these types count too. A type argument of a type of
    /// this compilation counts only where a base names it: `Bag[T] : List[T]` depends on `T`, and `Box[T]` without a base
    /// does not.
    private class MissingHierarchySearch(FollowsTypeArguments bool) {
        /// The definitions on the current path. A generic type can name an ever larger construction of itself
        /// (`interface Node[X] : IEnumerable[Node[(X, X)]]`), so a definition is not entered again inside itself.
        /// `Bag[Bag[T]]` is therefore not followed to `T`.
        private let active HashSet[TypeSymbol] = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)

        /// The constructions without a result. Each one is searched once, and `Bag[int32]` does not hide `Bag[T]`. One
        /// that was cut short by an active definition counts too: without that, interfaces that name each other in every
        /// base would take a number of steps that grows with the factorial of their number.
        private let finished HashSet[TypeSymbol] = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)

        /// Searches [`type`](paramref), and [`symbol`](paramref) for what that type only shows as `object`.
        /// O(n) time in the reached constructions.
        internal func Find(type Type?, symbol TypeSymbol?) Type? {
            if type != nil &&
                (if FollowsTypeArguments { HasHierarchyLoadFailure(type) } else { HasMissingBase(type) }) {
                return type
            }
            var unloadable Type? = nil
            if symbol != nil {
                TypeSymbol.AnyTypeParameter(
                    symbol,
                    (_ TypeParameterSymbol) -> false,
                    (part TypeSymbol) -> {
                        // Whether a function converts to a type other than a delegate does not depend on the types it names.
                        // `ClassifyMissingResult` looks at its result when the target is a delegate.
                        if part is FunctionTypeSymbol or DelegateTypeSymbol or EnumSymbol {
                            return false
                        }
                        if part is TypeParameterSymbol or StructSymbol or InterfaceSymbol {
                            unloadable = FindInRoots(part)
                            return unloadable != nil
                        }
                        return if FollowsTypeArguments || part is ByRefTypeSymbol { nil } else { false }
                    }
                )
            }
            return unloadable
        }

        private func FindInRoots(part TypeSymbol) Type? {
            let definition TypeSymbol = if part is StructSymbol aggregate {
                aggregate.Definition ?? aggregate
            } else if part is InterfaceSymbol contract {
                contract.Definition ?? contract
            } else {
                part
            }
            if finished.Contains(part) || !active.Add(definition) {
                return nil
            }
            for root in EnumerateProjectedRoots(part) {
                if Find(MemberLookupHandleQueries.GetReflectionTypeOrNull(root), root) is {} unloadable {
                    return unloadable
                }
            }
            active.Remove(definition)
            finished.Add(part)
            return nil
        }
    }

    private func ShouldRecordUnprojectableMissingRef[T MethodBase](
        rawCandidate T,
        argTypes IReadOnlyList[Type?],
        trailingParameterCountToIgnore int32,
        expanded bool
    ) bool {
        try {
            let rawParameters = rawCandidate.GetParameters()
            if rawCandidate is MethodInfo mi {
                return SelectMissingConstraintBox(
                    mi,
                    rawParameters,
                    trailingParameterCountToIgnore,
                    argTypes,
                    expanded,
                    MissingArgHierarchyBox()
                ) != nil
            }
            return CandidateArityAcceptsCall(rawParameters, trailingParameterCountToIgnore, argTypes.Count, expanded)
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
    }

    private func HasHierarchyLoadFailure(type Type) bool {
        if type.IsGenericParameter ||
            ClrTypeUtilities.IsUnfinishedEmitType(type) ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(type) {
            return false
        }
        if HierarchyLoadFailureCache.TryGetValue(type, out var cached) {
            return object.ReferenceEquals(cached, HierarchyLoadFailedSentinel)
        }
        let failed = HasHierarchyLoadFailureCore(
            type,
            HashSet[Type](ReferenceEqualityComparer.Instance),
            HashSet[Type](ReferenceEqualityComparer.Instance),
            depth: 0
        )
        HierarchyLoadFailureCache.TryAdd(
            type,
            if failed { HierarchyLoadFailedSentinel } else { HierarchyLoadHealthySentinel }
        )
        return failed
    }

    private func HasHierarchyLoadFailureCore(
        type Type,
        visited HashSet[Type],
        visitedHierarchyDefs HashSet[Type],
        depth int32
    ) bool {
        if depth >= 32 ||
            type.IsGenericParameter ||
            ClrTypeUtilities.IsUnfinishedEmitType(type) ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(type) ||
            !visited.Add(type) {
            return false
        }
        if HierarchyLoadFailureCache.TryGetValue(type, out var cached) {
            return object.ReferenceEquals(cached, HierarchyLoadFailedSentinel)
        }
        if type.HasElementType {
            return type.GetElementType() is {} elem &&
                HasHierarchyLoadFailureCore(elem, visited, visitedHierarchyDefs, depth + 1)
        }
        if type.IsConstructedGenericType {
            try {
                for genericArg in type.GetGenericArguments() {
                    if HasHierarchyLoadFailureCore(genericArg, visited, visitedHierarchyDefs, depth + 1) {
                        return true
                    }
                }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                return true
            } catch (NotSupportedException) {
                /* Continue with the definition without inspecting its arguments. */
            }
        }
        // Expand each open definition's base/interface closure at most once so
        // CRTP (`class SelfBag : List<SelfBag>`) and expansive recursive generics
        // (`class Node<T> : IMarker<Node<Node<T>>>`) terminate cleanly in bounded steps (#6425).
        let definition = if type.IsConstructedGenericType { type.GetGenericTypeDefinition() } else { type }
        if !visitedHierarchyDefs.Add(definition) {
            return false
        }
        try {
            let baseType Type? = type.BaseType
            if baseType != nil && HasHierarchyLoadFailureCore(baseType, visited, visitedHierarchyDefs, depth + 1) {
                return true
            }
            for iface in type.GetInterfaces() {
                if HasHierarchyLoadFailureCore(iface, visited, visitedHierarchyDefs, depth + 1) {
                    return true
                }
            }
            return false
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        } catch (NotSupportedException) {
            return false
        }
    }

    private func GetDeclaredGenericParameterNullability(param Type) ReferenceNullabilityKind {
        try {
            return ClrNullability.GetGenericParameterTypeSymbol(param).ReferenceNullability
        } catch (Exception) {
            return ReferenceNullabilityKind.Platform
        }
    }

    private func HasDeclaredNotNullConstraint(param Type) bool {
        try {
            return ClrNullability.HasNotNullConstraint(param)
        } catch (Exception) {
            return false
        }
    }

    private func HasDeclaredUnmanagedConstraint(param Type) bool {
        try {
            for attr in param.GetCustomAttributesData() {
                if string.Equals(
                    attr.AttributeType.FullName,
                    "System.Runtime.CompilerServices.IsUnmanagedAttribute",
                    StringComparison.Ordinal
                ) {
                    return true
                }
            }
        } catch (Exception) {
            return false
        }
        return false
    }

    /// ADR-0104 / ADR-0186 §3 rule 2 (#5413): `map[K, V]` and `Dictionary[K, V]`
    /// are one type in G#, and widening an oblivious `map[K!, V]` container to
    /// `Dictionary[K?, V]` requires a reference-nullable key view to remain
    /// constructible as a type clause (`Issue4776CopyProvenanceEmitTests`).
    private func IsMapReferenceKeyView(param Type, argSymbol TypeSymbol) bool {
        if param.GenericParameterPosition != 0 {
            return false
        }
        let ownerFullName = param.DeclaringType?.FullName
        if ownerFullName == "System.Collections.Generic.Dictionary`2" {
            return if argSymbol.IsStatedNullable {
                !argSymbol.IsValueTypeNullable
            } else if argSymbol is TypeParameterSymbol tp {
                !tp.HasNullableReferenceTypeConstraint
            } else {
                false
            }
        }
        if ownerFullName == "System.Collections.Concurrent.ConcurrentDictionary`2" &&
            argSymbol is TypeParameterSymbol concurrentTp {
            return !concurrentTp.HasNullableReferenceTypeConstraint
        }
        return false
    }

    private func IsNullableDependentConstraintRow(param Type, constraintIndex int32) bool {
        try {
            let metadataRows = ClrSignatureMetadata.Constraints(param)
            return uint32(constraintIndex) < uint32(metadataRows.Length) &&
                !metadataRows[constraintIndex].Flags.IsDefaultOrEmpty &&
                metadataRows[constraintIndex].Flags[0] == NullableFlagsBuilder.Annotated
        } catch (Exception) {
            return false
        }
    }

    /// Issue #6296: returns `true` only when the open method constraint
    /// mentions a declaring-type parameter AND the reflected declaring type
    /// still carries an open or erased (`object`) argument that requires
    /// receiver-aware validation. Already-closed concrete declaring owners
    /// (such as `StringHost : Host<string>`) return `false` so their closed
    /// constraints are never deferred.
    private func OpenMethodConstraintMentionsErasedDeclaringTypeParameter(param Type, constraintIndex int32) bool {
        if !OpenMethodConstraintMentionsDeclaringTypeParameter(param, constraintIndex) {
            return false
        }
        try {
            if param.DeclaringMethod is not MethodInfo declaringMethod ||
                declaringMethod.DeclaringType is not{IsGenericType: true} declaringType {
                return false
            }
            if declaringType.ContainsGenericParameters {
                return true
            }
            for argument in declaringType.GetGenericArguments() {
                if argument.IsSameAs(typeof(object)) {
                    return true
                }
            }
            return false
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
    }

    private func HasAllMentionedGenericParameters(type Type?, typeParams []Type) bool {
        if type == nil {
            return true
        }
        try {
            if type.IsGenericParameter {
                return IndexOfGenericParameter(typeParams, type) >= 0
            }
            if type.HasElementType {
                return HasAllMentionedGenericParameters(type.GetElementType(), typeParams)
            }
            if type.IsGenericType {
                for argument in type.GetGenericArguments() {
                    if !HasAllMentionedGenericParameters(argument, typeParams) {
                        return false
                    }
                }
            }
            return true
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
    }

    private func OpenMethodConstraintMentionsDeclaringTypeParameter(param Type, constraintIndex int32) bool {
        try {
            if param.DeclaringMethod is not MethodInfo declaringMethod ||
                declaringMethod.DeclaringType is not{IsGenericType: true} declaringType {
                return false
            }
            let openDeclaringType = if declaringType.IsGenericTypeDefinition {
                declaringType
            } else {
                declaringType.GetGenericTypeDefinition()
            }
            let methodDef = if declaringMethod.IsGenericMethodDefinition {
                declaringMethod
            } else {
                declaringMethod.GetGenericMethodDefinition()
            }
            let openMethod = MemberLookup.TryGetOpenMethodOnDeclaringType(openDeclaringType, methodDef)
            if openMethod == nil || !openMethod.IsGenericMethodDefinition {
                return false
            }
            let openMethodParams = openMethod.GetGenericArguments()
            if uint32(param.GenericParameterPosition) >= uint32(openMethodParams.Length) {
                return false
            }
            let openConstraints = openMethodParams[param.GenericParameterPosition].GetGenericParameterConstraints()
            if uint32(constraintIndex) >= uint32(openConstraints.Length) {
                return false
            }
            return MentionsDeclaringTypeGenericParameter(openConstraints[constraintIndex])
        } catch (Exception) {
            return false
        }
    }

    private func MentionsDeclaringTypeGenericParameter(type Type?) bool {
        if type == nil {
            return false
        }
        if type.IsGenericParameter {
            return type.DeclaringMethod == nil
        }
        if type.HasElementType {
            return MentionsDeclaringTypeGenericParameter(type.GetElementType())
        }
        if type.IsGenericType {
            for arg in type.GetGenericArguments() {
                if MentionsDeclaringTypeGenericParameter(arg) {
                    return true
                }
            }
        }
        return false
    }

    private func SatisfiesAnnotatedClrTypeConstraint(
        param Type,
        constraintIndex int32,
        rawConstraint Type,
        typeParams []Type,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        argSymbol TypeSymbol
    ) bool {
        try {
            if !typeParams.Any((tp Type) -> tp.DeclaringMethod == nil) &&
                OpenMethodConstraintMentionsDeclaringTypeParameter(param, constraintIndex) {
                return true
            }
            let candidate = PlatformTypeSymbol.StripTopLevel(argSymbol)
            let metadataRows = ClrSignatureMetadata.Constraints(param)
            let hasRowFlags = uint32(constraintIndex) < uint32(metadataRows.Length) &&
                !metadataRows[constraintIndex].Flags.IsDefaultOrEmpty
            let rowRootFlag uint8 = if hasRowFlags { metadataRows[constraintIndex].Flags[0] } else { uint8(0) }
            if rawConstraint.IsGenericParameter &&
                candidate.IsStatedNullable &&
                rowRootFlag != NullableFlagsBuilder.Annotated {
                let boundIndex = IndexOfGenericParameter(typeParams, rawConstraint)
                let boundSymbol = if boundIndex >= 0 &&
                    !typeArgSymbols.IsDefaultOrEmpty &&
                    boundIndex < typeArgSymbols.Length &&
                    typeArgSymbols[boundIndex] is {} s {
                    s
                } else if boundIndex >= 0 && boundIndex < typeArgs.Length {
                    TypeSymbol.FromClrTypeWithoutNullability(typeArgs[boundIndex], NullabilityFreeReason.TypeStructure)
                } else {
                    nil
                }
                if HasDeclaredNotNullConstraint(rawConstraint) ||
                    GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesNotNullConstraint(boundSymbol) {
                    return false
                }
            }
            if !hasRowFlags || rawConstraint.IsGenericParameter {
                return true
            }
            let annotatedConstraint = TryGetSubstitutedConstraintSymbol(
                param,
                constraintIndex,
                rawConstraint,
                typeParams,
                typeArgs,
                typeArgSymbols
            )
            if annotatedConstraint == nil {
                return true
            }
            if candidate.IsStatedNullable &&
                annotatedConstraint.ReferenceNullability == ReferenceNullabilityKind.NotNull {
                return false
            }
            if !rawConstraint.IsGenericType {
                if candidate is TypeParameterSymbol &&
                    annotatedConstraint.ReferenceNullability == ReferenceNullabilityKind.NotNull &&
                    rawConstraint.FullName != "System.ValueType" &&
                    rawConstraint.FullName != "System.Object" {
                    return if rawConstraint.IsInterface {
                        GSharp
                            .Core
                            .CodeAnalysis
                            .Binding
                            .Binder
                            .SatisfiesClrInterfaceConstraint(candidate, annotatedConstraint, tp: nil)
                    } else {
                        GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesClassConstraint(candidate, annotatedConstraint)
                    }
                }
                return true
            }
            return if rawConstraint.IsInterface {
                GSharp
                    .Core
                    .CodeAnalysis
                    .Binding
                    .Binder
                    .SatisfiesClrInterfaceConstraint(candidate, annotatedConstraint, tp: nil)
            } else {
                GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesClassConstraint(candidate, annotatedConstraint)
            }
        } catch (Exception) {
            return true
        }
    }

    /// Issue #6296: projects a declared CLR generic parameter constraint
    /// through `ClrNullability.GetGenericParameterConstraintTypeSymbols` so both
    /// annotated and oblivious constraints keep their canonical nullability and
    /// symbolic substitutions.
    private func TryGetSubstitutedConstraintSymbol(
        param Type,
        constraintIndex int32,
        rawConstraint Type,
        typeParams []Type,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) TypeSymbol? {
        try {
            var project Func[Type, TypeSymbol]? = nil
            if rawConstraint.ContainsGenericParameters {
                if typeParams.Length != typeArgs.Length || typeParams.Length == 0 {
                    return nil
                }
                let openDef = param.DeclaringType ?? (param.DeclaringMethod as MethodInfo)?.DeclaringType
                let openMethod = param.DeclaringMethod as MethodInfo
                let declaringArity = if openDef is {IsGenericType: true} genericDef {
                    genericDef.GetGenericArguments().Length
                } else {
                    0
                }
                let methodArity = if openMethod is {IsGenericMethod: true} genericMethod {
                    genericMethod.GetGenericArguments().Length
                } else {
                    0
                }
                let declaringArgs = [declaringArity]TypeSymbol?
                let methodArgs = [methodArity]TypeSymbol?
                var anyDeclaringBound = false
                for var p = 0; p < typeParams.Length; p++ {
                    let tp = typeParams[p]
                    let sym TypeSymbol = if !typeArgSymbols.IsDefaultOrEmpty &&
                        p < typeArgSymbols.Length &&
                        typeArgSymbols[p] is {} s {
                        s
                    } else if typeArgs[p].IsGenericParameter {
                        TypeSymbol.Object
                    } else {
                        TypeSymbol.FromClrTypeWithoutNullability(typeArgs[p], NullabilityFreeReason.TypeStructure)
                    }
                    let pos = tp.GenericParameterPosition
                    if tp.DeclaringMethod != nil {
                        if uint32(pos) < uint32(methodArgs.Length) {
                            methodArgs[pos] = sym
                        }
                    } else if uint32(pos) < uint32(declaringArgs.Length) {
                        declaringArgs[pos] = sym
                        anyDeclaringBound = true
                    }
                }
                let declaringTypeArgs = if anyDeclaringBound {
                    let builder = ImmutableArray.CreateBuilder[TypeSymbol](declaringArity)
                    for var i = 0; i < declaringArity; i++ {
                        if declaringArgs[i] is not{} bound {
                            return nil
                        }
                        builder.Add(bound)
                    }
                    builder.MoveToImmutable()
                } else {
                    ImmutableArray[TypeSymbol].Empty
                }
                let methodTypeArgs = ImmutableArray.Create(methodArgs)
                project = (layout Type) -> MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                    layout,
                    openDef,
                    declaringTypeArgs,
                    openMethod,
                    methodTypeArgs,
                    NullabilityFreeReason.TypeStructure
                )
            }
            let constraints = ClrNullability.GetGenericParameterConstraintTypeSymbols(param, project)
            if uint32(constraintIndex) >= uint32(constraints.Length) {
                return nil
            }
            return constraints[constraintIndex]
        } catch (ex Exception) when ex is System.IO.InvalidDataException ||
            ex is System.IO.IOException ||
            ex is BadImageFormatException ||
            ex is NotSupportedException {
            ClrNullability.RecordMetadataReadFailure()
            return nil
        } catch (Exception) {
            return nil
        }
    }

    private func RejectConstraintFailureOrThrowCompilerInvariant(
        openMethod MethodInfo,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        failure ArgumentException,
        missingArgHierarchy MissingArgHierarchyBox?
    ) {
        if !SatisfiesGenericConstraints(openMethod, typeArgs, typeArgSymbols) {
            // #6797: live reflection rejects the closure before the applicability pass can record a `new()`-only
            // failure, so record it here for the terminal diagnostic.
            if missingArgHierarchy != nil {
                let defaultCtorFailure = FindDefaultConstructorOnlyFailure(openMethod, typeArgs, typeArgSymbols)
                if defaultCtorFailure != nil {
                    missingArgHierarchy.DefaultConstructorConstraintFailed = true
                    missingArgHierarchy.DefaultConstructorFailure ??= defaultCtorFailure
                }
            }
            return
        }
        let hasErasedSymbol = !typeArgSymbols.IsDefaultOrEmpty &&
            typeArgSymbols.Any(
                (symbol TypeSymbol?) -> CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(symbol)
            )
        if hasErasedSymbol && !HasConcreteReflectionContextMismatch(openMethod, typeArgs, typeArgSymbols) {
            // Placeholder closure is deliberately best-effort for
            // same-compilation symbols with no CLR Type. Preserve their
            // established silent rejection, but do not let one erased slot
            // hide a mismatch in another concrete slot.
            return
        }
        let methodName = "${openMethod.DeclaringType?.FullName ?? "<unknown>"}.${openMethod.Name}"
        let arguments = string.Join(
            ", ",
            typeArgs.Select((type Type) -> "${type.FullName ?? type.Name} [${type.Assembly.GetName().Name}]")
        )
        throw InvalidOperationException(
            "Generic method closure invariant violated for '$methodName': MakeGenericMethod rejected " +
                "compiler-supplied type arguments after their generic constraints were satisfied. The method " +
                "and type arguments have incompatible reflection/load contexts or inconsistent CLR identities. " +
                "Type arguments: $arguments. Reflection reported: ${failure.Message}"
        )
    }

    private func HasConcreteReflectionContextMismatch(
        openMethod MethodInfo,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) bool {
        var typeParameters []Type
        try {
            typeParameters = openMethod.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        for var i = 0; i < typeParameters.Length && i < typeArgs.Length; i++ {
            if !typeArgSymbols.IsDefaultOrEmpty &&
                i < typeArgSymbols.Length &&
                CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(typeArgSymbols[i]) {
                continue
            }
            let argument = typeArgs[i]
            if !CanConstructGenericContextProbe(typeParameters[i], argument) {
                return true
            }
            var constraints []Type
            try {
                constraints = typeParameters[i].GetGenericParameterConstraints()
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                continue
            }
            for originalConstraint in constraints {
                if DependsOnErasedTypeParameter(originalConstraint, typeParameters, typeArgSymbols) {
                    continue
                }
                var constraint = originalConstraint
                try {
                    for var p = 0; p < typeParameters.Length; p++ {
                        constraint = SubstituteClrType(constraint, typeParameters[p], typeArgs[p])
                    }
                    if !constraint.ContainsGenericParameters &&
                        ClrTypeUtilities.IsAssignableByName(constraint, argument) &&
                        !constraint.IsAssignableFrom(argument) {
                        return true
                    }
                } catch (ArgumentException) {
                    return true
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    continue
                }
            }
        }
        return false
    }

    private func DependsOnErasedTypeParameter(
        type Type,
        typeParameters []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) bool {
        if type.IsGenericParameter {
            for var i = 0; i < typeParameters.Length && i < typeArgSymbols.Length; i++ {
                if object.ReferenceEquals(type, typeParameters[i]) &&
                    CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(typeArgSymbols[i]) {
                    return true
                }
            }
            return false
        }
        if type.HasElementType && type.GetElementType() is {} element {
            return DependsOnErasedTypeParameter(element, typeParameters, typeArgSymbols)
        }
        return type.IsGenericType &&
            type
                .GetGenericArguments()
                .Any((argument Type) -> DependsOnErasedTypeParameter(argument, typeParameters, typeArgSymbols))
    }

    private func CanConstructGenericContextProbe(genericParameter Type, argument Type) bool {
        try {
            var root Type? = genericParameter.BaseType
            while root?.BaseType is {} baseType {
                root = baseType
            }
            let listDefinition Type? = root?.Assembly.GetType("System.Collections.Generic.List`1")
            if listDefinition == nil {
                return true
            }
            let _ = listDefinition.MakeGenericType(argument)
            return true
        } catch (ArgumentException) {
            return false
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
    }

    private func ErasedSymbolSatisfiesInterfaceConstraint(
        symbol TypeSymbol,
        constraint Type,
        requireExactGenericCandidate bool = false
    ) bool {
        if symbol is StructSymbol aggregate {
            for current in aggregate.GetHierarchy() {
                for implemented in current.ImplementedClrInterfaces {
                    if ClrInterfaceSatisfiesSymbol(implemented, constraint, requireExactGenericCandidate) {
                        return true
                    }
                }
                for implemented in current.Interfaces {
                    if UserInterfaceSatisfies(implemented, constraint, requireExactGenericCandidate) {
                        return true
                    }
                }
            }
            return (
                !requireExactGenericCandidate ||
                    CanCompareCandidateSymbolOnClrType(aggregate.ImportedBaseType, constraint)
            ) &&
                CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(
                    aggregate.ImportedBaseType,
                    constraint
                )
        }
        if symbol is InterfaceSymbol userInterface {
            return UserInterfaceSatisfies(userInterface, constraint, requireExactGenericCandidate)
        }
        return symbol is TypeParameterSymbol typeParameter &&
            (
                ClrInterfaceSatisfiesSymbol(
                    typeParameter.ClrInterfaceConstraint,
                    constraint,
                    requireExactGenericCandidate
                ) ||
                    UserInterfaceSatisfies(typeParameter.InterfaceConstraint, constraint, requireExactGenericCandidate)
            )
    }

    private func UserInterfaceSatisfies(
        userInterface InterfaceSymbol?,
        constraint Type,
        requireExactGenericCandidate bool = false
    ) bool {
        if userInterface == nil {
            return false
        }
        for candidate in userInterface.SelfAndAllBaseInterfaces() {
            for importedBase in candidate.BaseClrInterfaces {
                if ClrInterfaceSatisfiesSymbol(importedBase, constraint, requireExactGenericCandidate) {
                    return true
                }
            }
        }
        return false
    }

    private func ClrInterfaceSatisfiesSymbol(
        candidate TypeSymbol?,
        constraint Type,
        requireExactGenericCandidate bool
    ) bool -> (!requireExactGenericCandidate || CanCompareCandidateSymbolOnClrType(candidate, constraint)) &&
        CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(candidate, constraint)

    private func CanCompareCandidateSymbolOnClrType(candidate TypeSymbol?, constraint Type) bool -> candidate != nil &&
        (!constraint.IsGenericType || !IsErasedForDependentCheck(candidate))

    private func ClrInterfaceSatisfies(candidate Type?, constraint Type) bool -> candidate != nil &&
        (
            ClrTypeUtilities.AreSame(candidate, constraint) ||
                ClrTypeUtilities.ImplementsInterfaceByName(candidate, constraint)
        )

    /// Issue #1325: recognizes a type-argument symbol that is a same-compilation
    /// user value type — a non-class (cref:StructSymbol) or an
    /// (cref:EnumSymbol). These are erased to a `System.Object`
    /// placeholder in the CLR type-argument vector, so the value-type/struct
    /// generic constraint checks need the symbol to classify them correctly. A
    /// user class (`StructSymbol { IsClass: true }`) and a nullable value
    /// type are deliberately excluded.
    /// @param symbol The recovered type-argument symbol.
    /// @returns `true` when the symbol is a user struct or enum.
    private func IsUserValueTypeSymbol(symbol TypeSymbol) bool -> symbol is StructSymbol &&
        symbol.IsClass == false ||
        symbol is EnumSymbol

    /// Issue #1601: recognizes a type-argument symbol that has no reference-context
    /// CLR type but is guaranteed to be a non-nullable value type — either a
    /// same-compilation user value type (see (cref:IsUserValueTypeSymbol)) or
    /// an in-scope generic type parameter carrying a value-type (`struct`)
    /// constraint (e.g. the `TEnum` of `func Parse[TEnum Enum struct]`
    /// forwarded to `Enum.TryParse[TEnum]`). Both erase to a `System.Object`
    /// placeholder in the CLR type-argument vector, so the value-type/struct generic
    /// constraint checks (and the placeholder closure) need the symbol to classify
    /// them correctly. Live-reflection (cref:MethodInfo.MakeGenericMethod(Type[]))
    /// cannot be called with such a symbol because it is not a real runtime
    /// (cref:Type), so the closure over a value-type placeholder applies to it
    /// exactly as it does to a same-compilation user value type.
    /// @param symbol The recovered type-argument symbol.
    /// @returns `true` when the symbol erases to a value-type placeholder.
    private func IsValueTypeErasedSymbol(symbol TypeSymbol) bool -> IsUserValueTypeSymbol(symbol) ||
        (symbol is TypeParameterSymbol tp && TypeParameterHasValueTypeConstraint(tp))

    /// Issue #1833: determines whether a value-type-erased type-argument symbol
    /// (see (cref:IsValueTypeErasedSymbol)) satisfies an explicit CLR
    /// base-class (non-interface) constraint [`constraint`](paramref),
    /// generalizing the former hardcoded `System.ValueType`/`System.Enum` name
    /// check into a walk of the symbol's own derivation/constraint chain.
    /// - `System.ValueType` and `System.Object` are trivially satisfied by every struct/enum — every value
    /// type derives from them.
    /// - A concrete enum ((cref:EnumSymbol)) satisfies exactly `System.Enum` — no other base class is
    /// possible for an enum.
    /// - A plain struct ((cref:StructSymbol)) satisfies neither — a value type has no symbolic base beyond
    /// `ValueType`/`Object` under the CLR, so any other base-class constraint (most notably `Enum`) is
    /// unsatisfiable.
    /// - An in-scope generic type parameter ((cref:TypeParameterSymbol), e.g. the forwarded `TEnum` of
    /// `[TEnum Enum struct]`) satisfies [`constraint`](paramref) only when its own
    /// (cref:TypeParameterSymbol.ClassConstraint) resolves to the same CLR type (transitively, through a
    /// chain of forwarded constraints) — a bare `struct` constraint with no class bound does not prove
    /// anything about `Enum` or any other base.
    /// @param symbol The recovered value-type-erased type-argument symbol.
    /// @param constraint The CLR base-class constraint to check against.
    /// @returns `true` when the symbol provably satisfies the constraint.
    private func ValueTypeErasedSymbolSatisfiesBaseConstraint(symbol TypeSymbol, constraint Type?) bool {
        if constraint == nil {
            return true
        }
        if constraint.IsSameAs(typeof(object)) ||
            string.Equals(constraint.FullName, "System.ValueType", StringComparison.Ordinal) {
            return true
        }
        var current TypeSymbol? = symbol
        while current != nil {
            switch current {
                case EnumSymbol {
                    return string.Equals(constraint.FullName, "System.Enum", StringComparison.Ordinal)
                }
                case StructSymbol {
                    return false
                }
                case typeParam is TypeParameterSymbol {
                    let classConstraint = typeParam.ClassConstraint
                    if classConstraint != nil &&
                        ConversionMetadataHelpers.SymbolMatchesReflectionType(classConstraint, constraint) {
                        return true
                    }
                    current = classConstraint
                    continue
                }
                default {
                    return false
                }
            }
        }
        return false
    }

    /// Issue #4016 follow-up: the explicit type-argument vector with every
    /// ERASED position put back to the reference-context `object`
    /// placeholder, for the purpose of checking generic constraints.
    /// @remarks #4016 closes an explicit type argument over the same erasure the
    /// arguments present, so a same-compilation class arrives as its imported
    /// base and applicability compares like with like. Constraints must not see
    /// that surrogate: it leaks into ANOTHER type parameter's constraint
    /// whenever the constraint mentions this one, and the two sides then
    /// disagree the way `AuthenticationHandler<AuthenticationSchemeOptions>`
    /// disagrees with the `AuthenticationHandler<object>` that the
    /// handler's own base chain erases to. A position is erased exactly when
    /// its recovered symbol has no CLR type of its own — the same test
    /// `RejectConstraintFailureOrThrowCompilerInvariant` uses. Returns the
    /// original array when nothing needs normalising, so the common path
    /// allocates nothing.
    /// @param typeArgs The closed type-argument vector.
    /// @param typeArgSymbols The recovered symbolic type arguments.
    /// @returns The vector to check constraints against.
    private func NormaliseErasedTypeArgsForConstraintCheck(
        typeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) []Type {
        if typeArgs == nil || typeArgSymbols.IsDefaultOrEmpty || typeArgSymbols.Length != typeArgs.Length {
            return typeArgs ?? Array.Empty[Type]()
        }
        var normalised []?Type = nil
        for var i = 0; i < typeArgs.Length; i++ {
            if !CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(typeArgSymbols[i]) {
                continue
            }
            let contextObject Type? = ResolveObjectInSameContext(typeArgs[i])
            if contextObject == nil || typeArgs[i].IsSameAs(contextObject) {
                continue
            }
            normalised ??= cast[[]Type](typeArgs.Clone())
            normalised[i] = contextObject
        }
        return normalised ?? typeArgs
    }

    /// Issue #4016 follow-up: `System.Object` as loaded in the same
    /// reflection context as [`sibling`](paramref), so the normalised
    /// vector stays usable in that load context.
    /// @param sibling A type already in the target context.
    /// @returns That context's `System.Object`.
    private func ResolveObjectInSameContext(sibling Type?) Type? {
        if sibling == nil {
            return typeof(object)
        }
        try {
            return if sibling.Assembly == typeof(object).Assembly {
                typeof(object)
            } else {
                sibling.Assembly.GetType("System.Object", throwOnError: false) ?? typeof(object)
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return typeof(object)
        }
    }

    /// Issue #4041: `true` when at least one type-argument
    /// position that [`rawConstraint`](paramref) mentions arrived ERASED —
    /// a same-compilation symbol with no CLR type of its own, or an imported
    /// construction over one. That is the only situation in which the projected
    /// `Type[]` can answer a dependent bound wrongly, so the symbolic path
    /// below is gated on it and every non-dependent or fully-imported bound
    /// keeps the pre-#4041 behaviour byte for byte.
    /// @param rawConstraint The UNSUBSTITUTED declared bound.
    /// @param typeParams The definition's own generic parameters.
    /// @param typeArgSymbols The recovered symbolic type arguments.
    /// @returns `true` when the bound reads an erased position.
    private func AnyDependentPositionIsErased(
        rawConstraint Type,
        typeParams []?Type,
        typeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) bool {
        if typeArgSymbols.IsDefaultOrEmpty || typeParams == nil {
            return false
        }
        for var p = 0; p < typeParams.Length && p < typeArgSymbols.Length; p++ {
            if !MentionsGenericParameter(rawConstraint, typeParams[p]) {
                continue
            }
            let clrArg Type? = if typeArgs != nil && p < typeArgs.Length { typeArgs[p] } else { nil }
            if IsSlotErasedForDependentCheck(typeArgSymbols[p], clrArg) {
                return true
            }
        }
        return false
    }

    /// Issue #6296: whether [`rawConstraint`](paramref) can be checked on its
    /// substituted CLR `Type` without erasure hiding a mismatch.
    /// @param rawConstraint The unsubstituted declared bound.
    /// @param typeParams The definition's own generic parameters.
    /// @param typeArgSymbols The recovered symbolic type arguments.
    /// @returns `true` when every generic parameter mentioned by [`rawConstraint`](paramref)
    /// resolved to a known non-erased symbol.
    private func CanCheckSubstitutedConstraintOnClrType(
        rawConstraint Type,
        typeParams []?Type,
        typeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) bool {
        if !rawConstraint.ContainsGenericParameters {
            return true
        }
        if typeArgSymbols.IsDefaultOrEmpty || typeParams == nil {
            return false
        }
        for var p = 0; p < typeParams.Length; p++ {
            if !MentionsGenericParameter(rawConstraint, typeParams[p]) {
                continue
            }
            let clrArg Type? = if typeArgs != nil && p < typeArgs.Length { typeArgs[p] } else { nil }
            if p >= typeArgSymbols.Length ||
                typeArgSymbols[p] == nil ||
                IsSlotErasedForDependentCheck(typeArgSymbols[p], clrArg) {
                return false
            }
        }
        return true
    }

    /// Tells whether a constraint slot was erased to a placeholder (either because the symbol has
    /// no imported CLR backing or because reflection projection fell back to `System.Object` for a
    /// non-`object` handle-backed symbol, e.g. from a reference-only third-party DLL without a resolver).
    private func IsSlotErasedForDependentCheck(symbol TypeSymbol?, clrArg Type?) bool ->
    IsErasedForDependentCheck(symbol) ||
        (
            symbol != nil &&
                clrArg != nil &&
                clrArg.IsSameAs(typeof(object)) &&
                !ConversionMetadataHelpers.IsObjectType(symbol)
        )

    /// Issue #4041: whether [`symbol`](paramref) reaches the constraint
    /// check as a placeholder rather than as itself — a same-compilation type
    /// (no CLR type of its own) or any wrapper/construction containing one or
    /// an open type parameter.
    /// @param symbol The recovered symbolic type argument.
    /// @returns `true` when the CLR projection lost information.
    private func IsErasedForDependentCheck(symbol TypeSymbol?) bool -> symbol != nil &&
        (
            CallBindingHandleQueries.IsErasedWithoutImportedClrBacking(symbol) ||
                TypeSymbol.ContainsTypeParameter(symbol) ||
                TypeSymbol.ContainsSameCompilationUserType(symbol)
        )

    /// Issue #4041: whether [`type`](paramref) mentions
    /// [`parameter`](paramref) anywhere in its shape.
    /// @param type The type to inspect.
    /// @param parameter The generic parameter to look for.
    /// @returns `true` when the parameter occurs.
    internal func MentionsGenericParameter(type Type?, parameter Type?) bool {
        if type == nil || parameter == nil {
            return false
        }
        try {
            if type.IsGenericParameter {
                return type.IsSameAs(parameter)
            }
            if type.HasElementType {
                return MentionsGenericParameter(type.GetElementType(), parameter)
            }
            if type.IsGenericType {
                for argument in type.GetGenericArguments() {
                    if MentionsGenericParameter(argument, parameter) {
                        return true
                    }
                }
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        return false
    }

    private func FindDefaultConstructorOnlyFailure(
        openMethod MethodInfo,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) DefaultConstructorConstraintFailure? {
        try {
            return FindDefaultConstructorOnlyFailure(
                openMethod.GetGenericArguments(),
                typeArgs,
                typeArgSymbols,
                0,
                openMethod
            )
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return nil
        }
    }

    /// #6797: names the type argument whose `new()` constraint alone keeps [`typeArgs`](paramref) from satisfying
    /// the declared constraints from [`startIndex`](paramref) on, or `nil` when another constraint also fails.
    /// The reported index is relative to [`startIndex`](paramref).
    private func FindDefaultConstructorOnlyFailure(
        typeParams []Type,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        startIndex int32,
        constraintOwnerMethod MethodInfo?
    ) DefaultConstructorConstraintFailure? {
        let relaxed = MissingArgHierarchyBox()
        relaxed.RelaxDefaultConstructorConstraint = true
        if !SatisfiesDeclaredConstraints(
            typeParams,
            typeArgs,
            typeArgSymbols,
            out _,
            out _,
            startIndex: startIndex,
            missingArgHierarchy: relaxed,
            constraintOwnerMethod: constraintOwnerMethod
        ) {
            return nil
        }
        let strict = MissingArgHierarchyBox()
        if SatisfiesDeclaredConstraints(
            typeParams,
            typeArgs,
            typeArgSymbols,
            out var failedIndex,
            out _,
            startIndex: startIndex,
            missingArgHierarchy: strict,
            constraintOwnerMethod: constraintOwnerMethod
        ) ||
            !strict.DefaultConstructorConstraintFailed ||
            failedIndex < startIndex {
            return nil
        }
        let symbol = if !typeArgSymbols.IsDefault && failedIndex < typeArgSymbols.Length {
            typeArgSymbols[failedIndex]
        } else {
            nil
        }
        return DefaultConstructorConstraintFailure(
            failedIndex - startIndex,
            typeParams[failedIndex].Name,
            typeArgs[failedIndex],
            symbol
        )
    }

    private func FindDefaultConstructorConstraintFailure[T MethodBase](
        relaxed Result[T],
        recoverTypeArgSymbols((MethodInfo, bool) -> ImmutableArray[TypeSymbol?])?
    ) DefaultConstructorConstraintFailure? {
        if relaxed.Outcome != ResolutionOutcome.Resolved ||
            relaxed.Best is not MethodInfo{IsGenericMethod: true} closed {
            return nil
        }
        try {
            let parameters = closed.GetGenericMethodDefinition().GetGenericArguments()
            let arguments = closed.GetGenericArguments()
            let symbols = recoverTypeArgSymbols?(closed, relaxed.IsExpanded) ?? default(ImmutableArray[TypeSymbol?])
            for var i = 0; i < parameters.Length && i < arguments.Length; i++ {
                let special = parameters[
                    i
                ].GenericParameterAttributes & GenericParameterAttributes.SpecialConstraintMask
                if (special & GenericParameterAttributes.DefaultConstructorConstraint) == 0 ||
                    (special & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
                    continue
                }
                let symbol = if !symbols.IsDefault && i < symbols.Length { symbols[i] } else { nil }
                if !SatisfiesClrDefaultConstructorConstraint(arguments[i], symbol) {
                    return DefaultConstructorConstraintFailure(i, parameters[i].Name, arguments[i], symbol)
                }
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            /* An unreadable signature does not prove a new() constraint failure. */
        }
        return nil
    }

    /// Applies the shared `new()` predicate (cref:Binder.HasDefaultConstructorForConstraint) to a CLR type argument,
    /// preferring its symbol when the CLR type is an erasure or the symbol is handle-backed.
    /// @remarks A metadata-load failure cannot disprove the constraint, so the candidate stays alive.
    private func SatisfiesClrDefaultConstructorConstraint(arg Type, argSymbol TypeSymbol?) bool {
        let unwrapped = argSymbol?.StripTopLevelReferenceNullability()
        if unwrapped is StructSymbol{IsClass: true} userClass &&
            !MetadataTypeSymbolQueries.IsImportedAggregate(userClass) ||
            unwrapped is TypeParameterSymbol ||
            DeclarationBinderHandleQueries.TryGetMetadataDefinition(unwrapped, out _) {
            return GSharp.Core.CodeAnalysis.Binding.Binder.HasDefaultConstructorForConstraint(unwrapped)
        }
        try {
            return GSharp.Core.CodeAnalysis.Binding.Binder.HasDefaultConstructorForConstraint(arg)
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
    }

    private func TypeParameterHasValueTypeConstraint(tp TypeParameterSymbol) bool {
        var visited HashSet[TypeParameterSymbol]? = nil
        var current TypeParameterSymbol? = tp
        while current != nil {
            if current.HasValueTypeConstraint || current.HasUnmanagedConstraint {
                return true
            }
            let next = current.TypeParameterBound
            if next == nil {
                break
            }
            visited ??= HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !visited.Add(current) {
                break
            }
            current = next
        }
        return false
    }

    /// Issue #4041: answers a DEPENDENT bound from the SYMBOLIC vector.
    /// @remarks The bound is read UNSUBSTITUTED, so `where U : IList<T>`
    /// is still `IList<T>` when it arrives, with `T` naming the
    /// definition's own generic parameter. (cref:MatchDependentShape)
    /// then walks that SHAPE against the type argument's SYMBOL in parallel:
    /// at `IList<>` it recovers `List[Bee]`'s own instantiation
    /// of `IList<>` as `[Bee]`, and at the leaf `T` it
    /// compares `Bee` against the symbol supplied for `T`, which is
    /// `A`. The erased `IList<object>` vs `List<object>`
    /// comparison this replaces could not see that difference at all.
    ///
    /// <b>Three-state, and indeterminate wherever it is not sure.</b>
    /// It returns `false` (meaning "no symbolic answer") rather
    /// than a verdict whenever the shape reaches a concrete (non-parameter,
    /// non-generic) position, a mentioned parameter has no recovered symbol,
    /// the open definition declares a VARIANT parameter — where
    /// `IEnumerable[Derived]` legitimately satisfies
    /// `IEnumerable[Base]` and identity is the wrong relation — the open
    /// definition is not reachable from the argument's symbol at all, or (issue
    /// #4063) the assignability relation at the TOP of a bare bound cannot be
    /// settled on closed symbols. Every one
    /// of those falls back to the pre-#4041 CLR comparison, which is what keeps
    /// the same-compilation base-chain path (#4032's
    /// `AddScheme[TOptions, THandler]` row) green. A wrong "no" here would
    /// be a GS0152 on a legal program, which is strictly worse than the defect
    /// being fixed.
    /// @param rawConstraint The UNSUBSTITUTED declared bound.
    /// @param typeParams The definition's own generic parameters.
    /// @param typeArgSymbols The recovered symbolic type arguments.
    /// @param argSymbol The symbol supplied for the BOUNDED parameter.
    /// @param satisfied Set only when the method returns `true`.
    /// @returns `true` when a symbolic verdict was reached.
    /// Issue #4041 / #6296: evaluates a constructed imported generic constraint
    /// through canonical annotated CLR relationship projection
    /// (`ClrNullability.GetGenericParameterConstraintTypeSymbols` +
    /// `MemberLookup.GetClrRelationshipTypeSymbols`), checking every argument
    /// of each projection atomically (top-level variance via
    /// `Conversion.IsVarianceArgumentCompatible`, invariant positions via
    /// `AreRuntimeEquivalentIgnoringReferenceNullability` +
    /// `Conversion.HaveIdenticalTypeArgumentContracts`).
    /// @returns `true` when a definitive symbolic verdict (`satisfied`) was reached.
    internal func TryEvaluateGenericConstraintSymbolically(
        param Type,
        constraintIndex int32,
        rawConstraint Type,
        typeParams []Type,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        argSymbol TypeSymbol?,
        out satisfied bool
    ) bool {
        satisfied = false
        if argSymbol == nil || !rawConstraint.IsGenericType {
            return false
        }
        let targetConstraintSymbol = TryGetSubstitutedConstraintSymbol(
            param,
            constraintIndex,
            rawConstraint,
            typeParams,
            typeArgs,
            typeArgSymbols
        )
        if targetConstraintSymbol == nil {
            return false
        }
        var openTargetDef Type
        var openTargetParams []Type
        try {
            openTargetDef = rawConstraint.GetGenericTypeDefinition()
            openTargetParams = openTargetDef.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        let expectedArgs = GSharp
            .Core
            .CodeAnalysis
            .Binding
            .Binder
            .GetClrSlotAlignedArguments(PlatformTypeSymbol.StripTopLevel(targetConstraintSymbol))
        if expectedArgs.IsDefaultOrEmpty || expectedArgs.Length != openTargetParams.Length {
            return false
        }
        // Issue #6388: 1D SZ arrays (including same-compilation slices/arrays with null ClrType)
        // implement `IEnumerable<T>` / `IList<T>` / `IReadOnlyList<T>` / etc. with their element symbol.
        let strippedArg = PlatformTypeSymbol.StripTopLevel(argSymbol)
        if MemberLookupHandleQueries.IsSzArrayType(strippedArg) &&
            Conversion.IsArrayElementInterface(openTargetDef) &&
            expectedArgs.Length == 1 &&
            ConversionMetadataHelpers.GetElementPositions(strippedArg) is {Length: 1} elemPositions {
            let variance = openTargetParams[0].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            satisfied = IsProjectedConstraintArgumentCompatible(elemPositions[0], expectedArgs[0], variance)
            return true
        }
        let noAncestors = ImmutableHashSet.Create[string](StringComparer.Ordinal)
        let completed = List[TypeSymbol]()
        let stack = Stack[
            (Current TypeSymbol, Ancestors ImmutableHashSet[string], Children[]TypeSymbol, NextIndex int32)
        ]()
        var sawAny = false
        var hasIncomplete = false
        let PushIfNeeded = func(candidate TypeSymbol?, ancestors ImmutableHashSet[string]) {
            if candidate == nil {
                return
            }
            let candidateKey = CallBindingHandleQueries.TryGetProjectionCycleKey(candidate)
            if candidateKey != nil && ancestors.Contains(candidateKey) {
                ClrNullability.RecordMetadataReadFailure()
                hasIncomplete = true
                return
            }
            for done in completed {
                if GSharp.Core.CodeAnalysis.Binding.Binder.SameConstraintType(done, candidate) {
                    return
                }
            }
            stack.Push((candidate, ancestors, Array.Empty[TypeSymbol](), -1))
        }
        let roots = EnumerateProjectedRoots(argSymbol).ToArray()
        for var r = roots.Length - 1; r >= 0; r-- {
            PushIfNeeded(roots[r], noAncestors)
        }
        while stack.Count > 0 {
            let frame = stack.Pop()
            let current = frame.Current
            let ancestors = frame.Ancestors
            let currentKey = CallBindingHandleQueries.TryGetProjectionCycleKey(current)
            if frame.NextIndex < 0 {
                if CallBindingHandleQueries.MatchesOpenGenericDefinition(current, openTargetDef) {
                    let actualArgs = GSharp.Core.CodeAnalysis.Binding.Binder.GetClrSlotAlignedArguments(current)
                    if actualArgs.IsDefaultOrEmpty || actualArgs.Length != expectedArgs.Length {
                        hasIncomplete = true
                    } else {
                        sawAny = true
                        var allMatch = true
                        for var k = 0; k < expectedArgs.Length; k++ {
                            let variance = openTargetParams[k].GenericParameterAttributes &
                            GenericParameterAttributes.VarianceMask
                            if !IsProjectedConstraintArgumentCompatible(actualArgs[k], expectedArgs[k], variance) {
                                allMatch = false
                                break
                            }
                        }
                        if allMatch {
                            satisfied = true
                            return true
                        }
                    }
                }
                var children = Array.Empty[TypeSymbol]()
                try {
                    children = MemberLookup.GetClrRelationshipTypeSymbols(current).ToArray()
                } catch (ex Exception) when IsMetadataLoadFailure(ex) ||
                    ex is System.IO.InvalidDataException ||
                    ex is System.IO.IOException ||
                    ex is BadImageFormatException ||
                    ex is NotSupportedException {
                    ClrNullability.RecordMetadataReadFailure()
                    hasIncomplete = true
                }
                stack.Push((current, ancestors, children, 0))
            } else if frame.NextIndex < frame.Children.Length {
                let child = frame.Children[frame.NextIndex]
                stack.Push((current, ancestors, frame.Children, frame.NextIndex + 1))
                let childAncestors = if currentKey != nil { ancestors.Add(currentKey) } else { ancestors }
                PushIfNeeded(child, childAncestors)
            } else if !hasIncomplete {
                completed.Add(current)
            }
        }
        if sawAny && !hasIncomplete {
            satisfied = false
            return true
        }
        return false
    }

    private func SatisfiesPartialOpenGenericConstraint(
        param Type,
        constraintIndex int32,
        rawConstraint Type,
        constraint Type,
        typeParams []Type,
        typeArgs []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        arg Type,
        argSymbol TypeSymbol?
    ) bool {
        if constraint.IsGenericParameter || !constraint.IsGenericType {
            return true
        }
        if argSymbol != nil {
            let stripped = argSymbol.StripTopLevelPlatform()
            if stripped.TryGetReferenceNullableUnderlying(out _) {
                let metadataRows = ClrSignatureMetadata.Constraints(param)
                if uint32(constraintIndex) < uint32(metadataRows.Length) &&
                    !metadataRows[constraintIndex].Flags.IsDefaultOrEmpty &&
                    metadataRows[constraintIndex].Flags[0] == NullableFlagsBuilder.NotAnnotated {
                    return false
                }
            }
        }
        var openTargetDef Type
        var openTargetParams []Type
        var substitutedArgs []Type
        try {
            openTargetDef = constraint.GetGenericTypeDefinition()
            openTargetParams = openTargetDef.GetGenericArguments()
            substitutedArgs = constraint.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
        if argSymbol == nil {
            return MatchesPartialOpenClrConstraint(arg, openTargetDef, openTargetParams, substitutedArgs)
        }
        let targetConstraintSymbol = TryGetSubstitutedConstraintSymbol(
            param,
            constraintIndex,
            rawConstraint,
            typeParams,
            typeArgs,
            typeArgSymbols
        )
        let expectedArgs = if targetConstraintSymbol != nil {
            GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .GetClrSlotAlignedArguments(PlatformTypeSymbol.StripTopLevel(targetConstraintSymbol))
        } else {
            default(ImmutableArray[TypeSymbol])
        }
        return MatchesPartialOpenSymbolicConstraint(
            argSymbol,
            openTargetDef,
            openTargetParams,
            substitutedArgs,
            expectedArgs
        )
    }

    private func MatchesPartialOpenSymbolicConstraint(
        candidateSymbol TypeSymbol,
        openTargetDef Type,
        openTargetParams []Type,
        substitutedArgs []Type,
        expectedArgs ImmutableArray[TypeSymbol]
    ) bool {
        let unwrapped = UnwrapNullableAndPlatformForProjection(candidateSymbol)
        let openFullName = openTargetDef.FullName
        var isSzArray = false
        var singleElement TypeSymbol? = nil
        if unwrapped is SequenceTypeSymbol seq {
            singleElement = seq.ElementType
        } else if unwrapped is AsyncSequenceTypeSymbol asyncSeq {
            singleElement = asyncSeq.ElementType
        } else if MemberLookupHandleQueries.TryGetImportedArrayShape(
            unwrapped,
            out _,
            out var shapeIsSz,
            out var shapeElem
        ) &&
            shapeIsSz &&
            shapeElem != nil {
            isSzArray = true
            singleElement = shapeElem
        }
        if singleElement != nil {
            let matchesInterface = if isSzArray {
                IsSzArrayGenericInterfaceName(openFullName)
            } else if unwrapped is SequenceTypeSymbol {
                openFullName == "System.Collections.Generic.IEnumerable`1"
            } else if unwrapped is AsyncSequenceTypeSymbol {
                openFullName == "System.Collections.Generic.IAsyncEnumerable`1"
            } else {
                false
            }
            if substitutedArgs.Length == 1 && matchesInterface {
                // Defer open element slots to exact call-site constraint validation (#6475).
                if substitutedArgs[0].IsGenericParameter || substitutedArgs[0].ContainsGenericParameters {
                    return true
                }
                if !expectedArgs.IsDefaultOrEmpty && expectedArgs.Length == 1 {
                    let variance = if openTargetParams.Length > 0 {
                        openTargetParams[0].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                    } else {
                        GenericParameterAttributes.None
                    }
                    return IsProjectedConstraintArgumentCompatible(singleElement, expectedArgs[0], variance)
                }
                return true
            }
            return false
        }
        let noAncestors = ImmutableHashSet.Create[string](StringComparer.Ordinal)
        let completed = List[TypeSymbol]()
        let stack = Stack[
            (Current TypeSymbol, Ancestors ImmutableHashSet[string], Children[]TypeSymbol, NextIndex int32)
        ]()
        var hasIncomplete = false
        let PushIfNeeded = func(candidate TypeSymbol?, ancestors ImmutableHashSet[string]) {
            if candidate == nil {
                return
            }
            let candidateKey = CallBindingHandleQueries.TryGetProjectionCycleKey(candidate)
            if candidateKey != nil && ancestors.Contains(candidateKey) {
                hasIncomplete = true
                return
            }
            for done in completed {
                if GSharp.Core.CodeAnalysis.Binding.Binder.SameConstraintType(done, candidate) {
                    return
                }
            }
            stack.Push((candidate, ancestors, Array.Empty[TypeSymbol](), -1))
        }
        let rootSource = if unwrapped is {} nonNullUnwrapped &&
            (nonNullUnwrapped is MapTypeSymbol or ChannelTypeSymbol) {
            MemberLookup.GetProjectionReceiverImportedType(nonNullUnwrapped) ?? candidateSymbol
        } else {
            candidateSymbol
        }
        let roots = EnumerateProjectedRoots(rootSource).ToArray()
        for var r = roots.Length - 1; r >= 0; r-- {
            PushIfNeeded(roots[r], noAncestors)
        }
        while stack.Count > 0 {
            let frame = stack.Pop()
            let current = frame.Current
            let ancestors = frame.Ancestors
            let currentKey = CallBindingHandleQueries.TryGetProjectionCycleKey(current)
            if frame.NextIndex < 0 {
                let matchedCurrentOpen = CallBindingHandleQueries.MatchesOpenGenericDefinition(current, openTargetDef)
                if matchedCurrentOpen {
                    let actualArgs = GSharp.Core.CodeAnalysis.Binding.Binder.GetClrSlotAlignedArguments(current)
                    if actualArgs.IsDefaultOrEmpty || actualArgs.Length != substitutedArgs.Length {
                        hasIncomplete = true
                    } else {
                        var allMatch = true
                        for var k = 0; k < substitutedArgs.Length; k++ {
                            // Defer open argument slots to exact call-site constraint validation (#6475).
                            if substitutedArgs[k].IsGenericParameter || substitutedArgs[k].ContainsGenericParameters {
                                continue
                            }
                            let variance = if k < openTargetParams.Length {
                                openTargetParams[k].GenericParameterAttributes &
                                GenericParameterAttributes.VarianceMask
                            } else {
                                GenericParameterAttributes.None
                            }
                            if !expectedArgs.IsDefaultOrEmpty && k < expectedArgs.Length {
                                if !IsProjectedConstraintArgumentCompatible(actualArgs[k], expectedArgs[k], variance) {
                                    allMatch = false
                                    break
                                }
                            } else if !IsErasedForDependentCheck(actualArgs[k]) &&
                                !CallBindingHandleQueries.MatchesClosedConstraintArgument(
                                    actualArgs[k],
                                    substitutedArgs[k],
                                    variance
                                ) {
                                allMatch = false
                                break
                            }
                        }
                        if allMatch {
                            return true
                        }
                    }
                }
                var children = Array.Empty[TypeSymbol]()
                try {
                    children = MemberLookup.GetClrRelationshipTypeSymbols(current).ToArray()
                } catch (ex Exception) when IsMetadataLoadFailure(ex) ||
                    ex is System.IO.InvalidDataException ||
                    ex is System.IO.IOException ||
                    ex is BadImageFormatException ||
                    ex is NotSupportedException {
                    hasIncomplete = true
                }
                if !matchedCurrentOpen &&
                    children.Length == 0 &&
                    MemberLookup.GetProjectionReceiverImportedType(current) == nil &&
                    !IsErasedForDependentCheck(current) &&
                    MemberLookupHandleQueries.TryGetReflectionType(current, references: nil, out var concreteClr) &&
                    !ClrTypeUtilities.AreSame(concreteClr, typeof(object)) &&
                    MatchesPartialOpenClrConstraint(concreteClr, openTargetDef, openTargetParams, substitutedArgs) {
                    return true
                }
                stack.Push((current, ancestors, children, 0))
            } else if frame.NextIndex < frame.Children.Length {
                let child = frame.Children[frame.NextIndex]
                stack.Push((current, ancestors, frame.Children, frame.NextIndex + 1))
                let childAncestors = if currentKey != nil { ancestors.Add(currentKey) } else { ancestors }
                PushIfNeeded(child, childAncestors)
            } else if !hasIncomplete {
                completed.Add(current)
            }
        }
        return hasIncomplete
    }

    private func IsSzArrayGenericInterfaceName(openFullName string?) bool -> openFullName ==
    "System.Collections.Generic.IEnumerable`1" ||
        openFullName == "System.Collections.Generic.ICollection`1" ||
        openFullName == "System.Collections.Generic.IList`1" ||
        openFullName == "System.Collections.Generic.IReadOnlyCollection`1" ||
        openFullName == "System.Collections.Generic.IReadOnlyList`1"

    private func MatchesClosedClrConstraintArgument(
        actual Type,
        expected Type,
        variance GenericParameterAttributes
    ) bool {
        if variance == GenericParameterAttributes.Covariant && !actual.IsValueType && !expected.IsValueType {
            return ClrTypeUtilities.IsAssignableByName(expected, actual)
        }
        if variance == GenericParameterAttributes.Contravariant && !actual.IsValueType && !expected.IsValueType {
            return ClrTypeUtilities.IsAssignableByName(actual, expected)
        }
        return ClrTypeUtilities.AreSame(expected, actual)
    }

    private func MatchesPartialOpenClrConstraint(
        candidate Type,
        openTargetDef Type,
        openTargetParams []Type,
        substitutedArgs []Type
    ) bool {
        let openDefName = openTargetDef.FullName
        let MatchesCandidate = func(cand Type) bool {
            if !cand.IsGenericType ||
                !MatchesOpenDefinition(cand.GetGenericTypeDefinition(), openTargetDef, openDefName) {
                return false
            }
            let candArgs = cand.GetGenericArguments()
            if candArgs.Length != substitutedArgs.Length {
                return false
            }
            for var k = 0; k < substitutedArgs.Length; k++ {
                // Defer open argument slots to exact final constraint validation.
                if substitutedArgs[k].IsGenericParameter || substitutedArgs[k].ContainsGenericParameters {
                    continue
                }
                let variance = if k < openTargetParams.Length {
                    openTargetParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                } else {
                    GenericParameterAttributes.None
                }
                if !MatchesClosedClrConstraintArgument(candArgs[k], substitutedArgs[k], variance) {
                    return false
                }
            }
            return true
        }
        try {
            if candidate.IsSZArray &&
                substitutedArgs.Length == 1 &&
                IsSzArrayGenericInterfaceName(openDefName) &&
                candidate.GetElementType() is {} elemType {
                if substitutedArgs[0].IsGenericParameter || substitutedArgs[0].ContainsGenericParameters {
                    return true
                }
                let elemVariance = if elemType.IsValueType {
                    GenericParameterAttributes.None
                } else {
                    GenericParameterAttributes.Covariant
                }
                if MatchesClosedClrConstraintArgument(elemType, substitutedArgs[0], elemVariance) {
                    return true
                }
            }
            var current Type? = candidate
            while current != nil {
                if MatchesCandidate(current) {
                    return true
                }
                current = ClrTypeUtilities.SafeGetBaseType(current)
            }
            for iface in ClrTypeUtilities.SafeGetInterfaces(candidate) {
                if MatchesCandidate(iface) {
                    return true
                }
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
        return false
    }

    private func TryGetGenericOpenDefinition(symbol TypeSymbol?) Type? {
        let stripped = UnwrapNullableAndPlatformForProjection(symbol)
        if stripped is ImportedTypeSymbol{OpenDefinition: {} openDef} {
            return openDef
        }
        if MemberLookupHandleQueries.TryGetReflectionType(stripped, references: nil, out var clr) && clr.IsGenericType {
            try {
                return if clr.IsGenericTypeDefinition { clr } else { clr.GetGenericTypeDefinition() }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                return nil
            }
        }
        return nil
    }

    private func IsProjectedConstraintArgumentCompatible(
        actualArg TypeSymbol,
        expectedArg TypeSymbol,
        variance GenericParameterAttributes
    ) bool {
        if SameProjectedConstraintArgument(actualArg, expectedArg) {
            return true
        }
        let l = PlatformTypeSymbol.StripTopLevel(actualArg)
        let r = PlatformTypeSymbol.StripTopLevel(expectedArg)
        if (l is ArrayTypeSymbol && (r is ArrayTypeSymbol || r is SliceTypeSymbol)) ||
            (r is ArrayTypeSymbol && (l is ArrayTypeSymbol || l is SliceTypeSymbol)) {
            return false
        }
        return switch variance & GenericParameterAttributes.VarianceMask {
            case GenericParameterAttributes.Covariant: Conversion.IsVarianceArgumentCompatible(
                actualArg,
                expectedArg,
                allowPlatformNilCheck: false
            )
            case GenericParameterAttributes.Contravariant: Conversion.IsVarianceArgumentCompatible(
                expectedArg,
                actualArg,
                allowPlatformNilCheck: false
            )
            default: false
        }
    }

    private func SameProjectedConstraintArgument(actualArg TypeSymbol, expectedArg TypeSymbol) bool {
        if actualArg is FunctionPointerTypeSymbol || expectedArg is FunctionPointerTypeSymbol {
            return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(actualArg, expectedArg) &&
                Conversion.HaveIdenticalTypeArgumentContracts(actualArg, expectedArg)
        }
        return GSharp.Core.CodeAnalysis.Binding.Binder.SameConstraintType(actualArg, expectedArg)
    }

    /// Issue #4041 / #4063: answers a BARE dependent bound (`where TDerived : TBase`)
    /// from the symbolic vector via `Binder.SatisfiesDependentBound`.
    private func TrySatisfiesDependentBoundSymbolically(
        rawConstraint Type?,
        typeParams []Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        argSymbol TypeSymbol?,
        out satisfied bool
    ) bool {
        satisfied = false
        if rawConstraint == nil ||
            !rawConstraint.IsGenericParameter ||
            argSymbol == nil ||
            typeArgSymbols.IsDefaultOrEmpty {
            return false
        }
        let position = IndexOfGenericParameter(typeParams, rawConstraint)
        if position < 0 || position >= typeArgSymbols.Length || typeArgSymbols[position] is not{} expected {
            return false
        }
        let verdict = MatchDependentTopOfBound(argSymbol, expected)
        if verdict == DependentShapeIndeterminate {
            return false
        }
        satisfied = verdict == DependentShapeMatches
        return true
    }

    /// Issue #4063: answers a BARE dependent bound (`where TDerived : TBase`)
    /// at the TOP of the bound, where the relation is ASSIGNABILITY rather than
    /// the invariant identity that is correct at an argument position.
    /// @remarks <b>One predicate, two spellings.</b> The G#-declared spelling of
    /// this exact bound (`func take[TBase, TDerived TBase]()`) has been
    /// answered by `Binder.SatisfiesDependentBound` since #4043, and that
    /// predicate is deliberately reused here rather than reimplemented: an
    /// independent copy would let the imported and G#-declared spellings of the
    /// same rule drift apart, and it is the drift — not the relation — that
    /// produces a false `GS0152`. The reference is a call to one pure
    /// `internal static` method in the same assembly; no binder state is
    /// reachable from here and none is used.
    ///
    /// <b>It only ever REJECTS what it can disprove.</b>
    /// `SatisfiesDependentBound` accepts on every indeterminate answer, so
    /// a `false` from it is a definitive "no". A
    /// `true` is mapped to `Indeterminate` rather than to
    /// `Matches` — it may mean "yes" or "cannot tell", and the CLR
    /// comparison this falls back to accepts an erased vector anyway, so the
    /// outcome is identical and the label stays honest.
    ///
    /// <b>An open side declines outright.</b> When either symbol still
    /// mentions a type parameter the relation has no closed answer, and the
    /// self-substitution `SatisfiesDependentBound` performs for a
    /// self-referential generic interface bound needs the bounded parameter's
    /// own symbol, which the imported path does not have. Refusing to answer
    /// there keeps the missing symbol from ever mattering.
    /// @param actual The symbol supplied for the BOUNDED parameter.
    /// @param expected The symbol supplied for the BOUNDING parameter.
    /// @returns One of the three `DependentShape*` verdicts.
    private func MatchDependentTopOfBound(actual TypeSymbol, expected TypeSymbol) int32 {
        if TypeSymbol.ContainsTypeParameter(actual) || TypeSymbol.ContainsTypeParameter(expected) {
            return DependentShapeIndeterminate
        }
        return if GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesDependentBound(actual, expected, tp: nil) {
            DependentShapeIndeterminate
        } else {
            DependentShapeDiffers
        }
    }

    /// Issue #4041: the position of [`parameter`](paramref) in
    /// [`typeParams`](paramref), or `-1`. Compared by identity in the
    /// same reflection context rather than by
    /// (cref:Type.GenericParameterPosition), so a parameter belonging to
    /// some OTHER definition is not mistaken for one of these.
    /// @param typeParams The definition's own generic parameters.
    /// @param parameter The parameter to locate.
    /// @returns The index, or `-1`.
    private func IndexOfGenericParameter(typeParams []?Type, parameter Type) int32 {
        if typeParams == nil {
            return -1
        }
        for var i = 0; i < typeParams.Length; i++ {
            if typeParams[i] is {} candidate && candidate.IsSameAs(parameter) {
                return i
            }
        }
        return -1
    }

    /// Issue #4068 / #6296: enumerates the immediate CLR relationship roots
    /// carried by [`symbol`](paramref) (including forwarded type-parameter
    /// chains, user class hierarchies, and user interface bases) for expansion
    /// through `MemberLookup.GetClrRelationshipTypeSymbols`.
    private func EnumerateProjectedRoots(symbol TypeSymbol?) sequence[TypeSymbol] {
        let unwrapped = UnwrapNullableAndPlatformForProjection(symbol)
        if unwrapped == nil {
            yield break
        }
        if unwrapped is StructSymbol aggregate {
            for current in aggregate.GetHierarchy() {
                for implemented in current.ImplementedClrInterfaces {
                    if implemented != nil {
                        yield implemented
                    }
                }
                for userInterface in current.Interfaces {
                    for projection in EnumerateInterfaceClrRoots(userInterface) {
                        yield projection
                    }
                }
                if current.ImportedBaseType is {} importedBase {
                    yield importedBase
                }
            }
            yield break
        }
        if unwrapped is InterfaceSymbol declaredInterface {
            for projection in EnumerateInterfaceClrRoots(declaredInterface) {
                yield projection
            }
            yield break
        }
        if unwrapped is TypeParameterSymbol typeParameter {
            for parameter in GSharp.Core.CodeAnalysis.Binding.Binder.EnumerateForwardedParameterChain(typeParameter) {
                if parameter.ClrInterfaceConstraint is {} clrInterface {
                    yield clrInterface
                }
                if parameter.InterfaceConstraint is {} userInterface {
                    for projection in EnumerateInterfaceClrRoots(userInterface) {
                        yield projection
                    }
                }
                let classBound = UnwrapNullableAndPlatformForProjection(parameter.ClassConstraint)
                if classBound is StructSymbol userClass {
                    for projection in EnumerateProjectedRoots(userClass) {
                        yield projection
                    }
                } else if classBound != nil && !(classBound is TypeParameterSymbol) {
                    yield classBound
                }
            }
            yield break
        }
        yield unwrapped
    }

    private func UnwrapNullableAndPlatformForProjection(symbol TypeSymbol?) TypeSymbol? ->
    symbol?.StripTopLevelReferenceNullability()

    private func EnumerateInterfaceClrRoots(userInterface InterfaceSymbol?) sequence[TypeSymbol] {
        if userInterface == nil {
            yield break
        }
        for candidate in userInterface.SelfAndAllBaseInterfaces() {
            for importedBase in candidate.BaseClrInterfaces {
                if importedBase != nil {
                    yield importedBase
                }
            }
        }
    }

    /// Issue #4041: compares two generic types by their open definition's
    /// metadata full name, so a definition loaded in one reflection context
    /// matches the same definition loaded in another.
    /// @param left One type.
    /// @param right The other.
    /// @returns `true` when they name the same open definition.
    private func SameOpenDefinitionName(left Type?, right Type?) bool {
        if left == nil || right == nil {
            return false
        }
        try {
            let leftDefinition = if left.IsGenericType && !left.IsGenericTypeDefinition {
                left.GetGenericTypeDefinition()
            } else {
                left
            }
            let rightDefinition = if right.IsGenericType && !right.IsGenericTypeDefinition {
                right.GetGenericTypeDefinition()
            } else {
                right
            }
            return string.Equals(
                leftDefinition.FullName ?? leftDefinition.Name,
                rightDefinition.FullName ?? rightDefinition.Name,
                StringComparison.Ordinal
            )
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
    }

    private func UserReferenceTypeErasedSymbolSatisfiesBaseConstraint(
        symbol StructSymbol,
        constraint Type?,
        requireExactGenericCandidate bool = false
    ) bool {
        if constraint == nil || constraint.IsSameAs(typeof(object)) {
            return true
        }
        for current in symbol.GetHierarchy() {
            if current.ImportedBaseType is {} importedBaseSymbol &&
                CallBindingHandleQueries.HasConcreteClrBacking(importedBaseSymbol) {
                if requireExactGenericCandidate && !CanCompareCandidateSymbolOnClrType(importedBaseSymbol, constraint) {
                    return false
                }
                return CallBindingHandleQueries.ImportedSymbolSatisfiesReflectionConstraint(
                    importedBaseSymbol,
                    constraint
                )
            }
        }
        return false
    }

    private func TryCloseOverUserReferenceTypePlaceholders(
        openDef MethodInfo?,
        typeArgs []?Type,
        recoveredSymbols ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out closed MethodInfo?
    ) bool {
        closed = nil
        if openDef == nil ||
            typeArgs == nil ||
            recoveredSymbols.IsDefaultOrEmpty ||
            recoveredSymbols.Length != typeArgs.Length ||
            !SatisfiesGenericConstraints(openDef, typeArgs, recoveredSymbols) {
            return false
        }
        let placeholders = cast[[]Type](typeArgs.Clone())
        var replaced = false
        for var i = 0; i < placeholders.Length; i++ {
            if recoveredSymbols[i] is not StructSymbol{IsClass: true} symbol ||
                MetadataTypeSymbolQueries.IsImportedAggregate(symbol) {
                continue
            }
            var importedBase Type? = nil
            for current in symbol.GetHierarchy() {
                importedBase = MemberLookupHandleQueries.GetReflectionTypeOrNull(current.ImportedBaseType)
                if importedBase != nil {
                    break
                }
            }
            if importedBase == nil {
                continue
            }
            placeholders[i] = FindReferenceTypeConstraintPlaceholder(importedBase, openDef.GetGenericArguments()[i])
            replaced = true
        }
        if !replaced {
            return false
        }
        try {
            closed = openDef.MakeGenericMethod(placeholders)
            return true
        } catch (ArgumentException) {
            return false
        }
    }

    private func UnwrapArrayElement(type Type?) Type? {
        var type = type
        while type != nil && type.IsArray {
            let elementType Type? = type.GetElementType()
            if elementType == nil {
                return nil
            }
            type = elementType
        }
        return type
    }

    private func FindReferenceTypeConstraintPlaceholder(importedBase Type, genericParameter Type) Type {
        let special = genericParameter.GenericParameterAttributes & GenericParameterAttributes.SpecialConstraintMask
        if !importedBase.IsAbstract || (special & GenericParameterAttributes.DefaultConstructorConstraint) == 0 {
            return importedBase
        }
        try {
            for type in importedBase.Assembly.GetTypes() {
                if !type.IsAbstract &&
                    importedBase.IsAssignableFrom(type) &&
                    type.GetConstructor(Type.EmptyTypes) is {IsPublic: true} {
                    return type
                }
            }
            return importedBase
        } catch (ex Exception) when IsMetadataLoadFailure(ex) || ex is ReflectionTypeLoadException {
            return importedBase
        }
    }

    /// Issue #1325: attempts to close [`openDef`](paramref) over a value-type
    /// placeholder for every type-argument slot whose CLR type was erased to a
    /// non-value-type placeholder but whose recovered symbol is a user value
    /// type (a non-class (cref:StructSymbol) or an (cref:EnumSymbol)).
    /// Succeeds only when at least one such slot exists, the recovered symbols
    /// satisfy the method's generic constraints, and the placeholder closure is
    /// accepted by (cref:MethodInfo.MakeGenericMethod(Type[])).
    /// @param openDef The open generic method definition.
    /// @param typeArgs The CLR type arguments (with user value types erased).
    /// @param recoveredSymbols The recovered symbolic type-argument vector, or default.
    /// @param closed On success, the method closed over the placeholder.
    /// @returns `true` when a placeholder closure was produced.
    private func TryCloseOverUserValueTypePlaceholders(
        openDef MethodInfo?,
        typeArgs []?Type,
        recoveredSymbols ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out closed MethodInfo?
    ) bool {
        closed = nil
        if openDef == nil || typeArgs == nil || recoveredSymbols.IsDefaultOrEmpty {
            return false
        }
        let substituted = cast[[]Type](typeArgs.Clone())
        var anyUserValueType = false
        for var i = 0; i < substituted.Length && i < recoveredSymbols.Length; i++ {
            if substituted[i] != nil &&
                !substituted[i].IsValueType &&
                recoveredSymbols[i] is {} valueTypeSymbol &&
                IsValueTypeErasedSymbol(valueTypeSymbol) {
                substituted[i] = typeof(UserValueTypeConstraintPlaceholder)
                anyUserValueType = true
            }
        }
        if !anyUserValueType || !SatisfiesGenericConstraints(openDef, typeArgs, recoveredSymbols) {
            return false
        }
        try {
            closed = openDef.MakeGenericMethod(substituted)
        } catch (ArgumentException) {
            return false
        }
        return true
    }

    private func RewriteUserValueTypePlaceholder(type Type) Type -> SubstituteClrType(
        type,
        typeof(UserValueTypeConstraintPlaceholder),
        typeof(object)
    )

    /// Issue #1325: structurally rewrites every occurrence of
    /// [`from`](paramref) within [`type`](paramref) to
    /// [`to`](paramref), recursing through by-ref, array and constructed
    /// generic types. Used to map a placeholder-closed parameter type
    /// (e.g. `Span<Placeholder>`) back to the `object`-erased
    /// shape (`Span<object>`) for applicability.
    /// @param type The type to rewrite.
    /// @param from The type to replace.
    /// @param to The replacement type.
    /// @returns The rewritten type, or the original when no occurrence is found.
    private func SubstituteClrType(type Type, from Type, to Type) Type {
        if type == from {
            return to
        }
        if type.IsByRef {
            let elementType Type? = type.GetElementType()
            return if elementType == nil { type } else { SubstituteClrType(elementType, from, to).MakeByRefType() }
        }
        if type.IsPointer {
            let elementType Type? = type.GetElementType()
            return if elementType == nil { type } else { SubstituteClrType(elementType, from, to).MakePointerType() }
        }
        if type.IsArray {
            let sourceElement Type? = type.GetElementType()
            if sourceElement == nil {
                return type
            }
            let element = SubstituteClrType(sourceElement, from, to)
            let rank = type.GetArrayRank()
            return if rank == 1 { element.MakeArrayType() } else { element.MakeArrayType(rank) }
        }
        if type.IsGenericType && !type.IsGenericTypeDefinition {
            let args = type.GetGenericArguments()
            var changed = false
            for var i = 0; i < args.Length; i++ {
                let rewritten = SubstituteClrType(args[i], from, to)
                if !object.ReferenceEquals(rewritten, args[i]) {
                    args[i] = rewritten
                    changed = true
                }
            }
            return if changed { type.GetGenericTypeDefinition().MakeGenericType(args) } else { type }
        }
        return type
    }

    /// Issue #750 / ADR-0088: scores a single generic parameter's special
    /// constraints for the constraint-specificity tie-break.
    /// `where T : struct` dominates `where T : class` dominates
    /// no constraint. The two value-axis constraints are disjoint by
    /// construction so a strict ordering between them is well-defined.
    private func ConstraintSpecificityScore(attrs GenericParameterAttributes) int32 {
        let special = attrs & GenericParameterAttributes.SpecialConstraintMask
        if (special & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
            return 2
        }
        if (special & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
            return 1
        }
        return 0
    }

    /// Issue #750 / ADR-0088: compares two candidates by the
    /// constraint-specificity ordering described in ADR-0088 §2. Returns
    /// `+1` when [`a`](paramref) is strictly more constrained
    /// than [`b`](paramref) (every type-parameter slot is at least as
    /// constrained on [`a`](paramref) and at least one slot is
    /// strictly more constrained), `-1` in the symmetric case, and
    /// `0` when neither dominates. Non-generic candidates and
    /// arity-mismatched pairs always tie — those are handled by the
    /// non-generic-over-generic phase that runs before this one.
    /// @param a The first candidate.
    /// @param b The second candidate.
    /// @returns +1, -1, or 0 per the description above.
    private func CompareConstraintSpecificity(a MethodBase, b MethodBase) int32 {
        if a is not MethodInfo ma || b is not MethodInfo mb {
            return 0
        }
        if !ma.IsGenericMethod || !mb.IsGenericMethod {
            return 0
        }
        var aOpen MethodInfo
        var bOpen MethodInfo
        try {
            aOpen = if ma.IsGenericMethodDefinition { ma } else { ma.GetGenericMethodDefinition() }
            bOpen = if mb.IsGenericMethodDefinition { mb } else { mb.GetGenericMethodDefinition() }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return 0
        }
        var aParams []Type
        var bParams []Type
        try {
            aParams = aOpen.GetGenericArguments()
            bParams = bOpen.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return 0
        }
        if aParams.Length != bParams.Length {
            return 0
        }
        var aMore = false
        var bMore = false
        for var i = 0; i < aParams.Length; i++ {
            var s1 int32
            var s2 int32
            try {
                s1 = ConstraintSpecificityScore(aParams[i].GenericParameterAttributes)
                s2 = ConstraintSpecificityScore(bParams[i].GenericParameterAttributes)
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                return 0
            }
            if s1 > s2 {
                aMore = true
            } else if s2 > s1 {
                bMore = true
            }
        }
        if aMore && !bMore {
            return 1
        }
        if bMore && !aMore {
            return -1
        }
        return 0
    }

    private func FormatTypeName(type Type?) string {
        if type == nil {
            return "<null>"
        }
        if type.IsByRef {
            return "ref " + FormatTypeName(type.GetElementType())
        }
        if type.IsArray {
            return FormatTypeName(type.GetElementType()) + "[]"
        }
        if type.IsGenericParameter {
            return type.Name
        }
        if type.IsGenericType {
            let def = type.GetGenericTypeDefinition()
            var defName = def.Name
            let tickIndex = defName.IndexOf('`')
            if tickIndex >= 0 {
                defName = defName.Substring(0, tickIndex)
            }
            let args = type.GetGenericArguments()
            let sb = StringBuilder()
            sb.Append(defName)
            sb.Append('[')
            for var i = 0; i < args.Length; i++ {
                if i > 0 {
                    sb.Append(", ")
                }
                sb.Append(FormatTypeName(args[i]))
            }
            sb.Append(']')
            return sb.ToString()
        }
        return type.Name
    }

    private func IsNumericWidening(source Type, target Type) bool {
        // Issue #1482: query the single authoritative lattice instead of a
        // second local copy. The previous local table lacked all native-int
        // (nint/nuint) rows, so overload "better conversion" ranking disagreed
        // with Conversion.Classify about native-int widening; routing through
        // the shared lattice fixes that divergence by construction.
        return NumericWideningLattice.IsWidening(source, target)
    }

    private func IsNullableWrap(source Type, target Type) bool {
        if !NullableLifting.IsValueTypeNullableClr(target) {
            return false
        }
        let underlying = target.GetGenericArguments()[0]
        return ClrTypeUtilities.AreSame(underlying, source)
    }

    /// Issue #3501 A5: whether [`source`](paramref) converts to
    /// [`target`](paramref) by identity or implicit reference
    /// conversion — the variance C# permits between a method group's
    /// signature and the target delegate's. Value types only convert by
    /// identity (no boxing variance in delegate signatures).
    private func IsVariantAssignable(target Type, source Type) bool {
        if target.IsSameAs(source) {
            return true
        }
        if ClrTypeUtilities.SafeIsValueType(source) || ClrTypeUtilities.SafeIsValueType(target) {
            return false
        }
        // Issue #3705 (family 3): both operands are method-group / delegate
        // signature slots, so one can be a host `typeof(...)` while the other
        // came from the compilation's MetadataLoadContext. Raw
        // IsAssignableFrom answers a silent `false` there, dropping the
        // candidate; the funnel falls back to the by-name walk.
        return ClrLoadContext.IsAssignable(target, source)
    }

    /// Issue #3681: decides whether [`source`](paramref) — one lower bound
    /// collected for a method type parameter — may be absorbed into
    /// [`target`](paramref), the other bound, when fixing that type
    /// parameter (C# §12.6.3.11). Only the <em>standard</em> implicit
    /// conversions C# admits at this point are accepted: identity, implicit
    /// numeric widening, reference upcasts (including interface satisfaction)
    /// and boxing. Deliberately excludes the contextual conversions
    /// (cref:ClassifyImplicit) also classifies (user-defined
    /// `op_Implicit`, interpolated-string handlers, the lambda/delegate
    /// shape conversions), none of which participate in fixing — admitting them
    /// would let genuinely conflicting bounds unify and would widen the
    /// applicable candidate set beyond what C# resolves.
    /// @param target The bound being promoted to.
    /// @param source The bound being absorbed.
    /// @returns `true` when the promotion is valid.
    private func IsInferenceBoundPromotion(target Type, source Type) bool -> switch ClassifyImplicit(target, source) {
        case ImplicitConversionKind.Identity: true
        case ImplicitConversionKind.NumericWidening: true
        case ImplicitConversionKind.Reference: true
        case ImplicitConversionKind.Boxing: true
        // The overload classifier ranks return covariance before reference
        // assignability. Keep actual CLR variance, not shape adapters.
        case ImplicitConversionKind.DelegateReturnCovariance: target.IsGenericType &&
            source.IsGenericType &&
            ClrTypeUtilities.AreSame(target.GetGenericTypeDefinition(), source.GetGenericTypeDefinition()) &&
            OpenExtensionReceiverStandardShapeMayApply(source, target, tupleElementConversions: false) &&
            IsVariantAssignable(target, source)
        default: target.IsGenericType &&
            source.IsGenericType &&
            target.GetGenericTypeDefinition().FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) ==
        true &&
            ClrTypeUtilities.AreSame(target.GetGenericTypeDefinition(), source.GetGenericTypeDefinition()) &&
            target
                .GetGenericArguments()
                .Zip(
                    source.GetGenericArguments(),
                    (targetElement Type, sourceElement Type) -> IsInferenceBoundPromotion(targetElement, sourceElement)
                )
                .All((promoted bool) -> promoted)
    }

    private enum ClrInferenceBoundKind {
        Lower,
        Upper,
        Exact
    }

    /// Keys generic inference bounds by parameter owner and ordinal instead of `.Name` (#5175).
    private sealed class GenericParameterIdentityComparer : IEqualityComparer[Type] {
        shared {
            internal let Instance GenericParameterIdentityComparer = GenericParameterIdentityComparer()
        }

        func Equals(x Type?, y Type?) bool {
            if object.ReferenceEquals(x, y) {
                return true
            }
            if x == nil || y == nil {
                return false
            }
            return ClrTypeUtilities.AreSame(x, y)
        }

        func GetHashCode(obj Type) int32 {
            if obj.IsGenericParameter {
                let isMethod = obj.DeclaringMethod != nil
                let ownerName = if isMethod {
                    obj.DeclaringMethod?.Name ?? string.Empty
                } else {
                    obj.DeclaringType?.Name ?? string.Empty
                }
                return HashCode.Combine(
                    isMethod,
                    obj.GenericParameterPosition,
                    StringComparer.Ordinal.GetHashCode(ownerName)
                )
            }
            return StringComparer.Ordinal.GetHashCode(obj.FullName ?? obj.Name)
        }
    }

    private sealed class ClrInferenceBounds {
        let Exact Dictionary[Type, List[Type]] = Dictionary[Type, List[Type]](GenericParameterIdentityComparer.Instance)
        let Lower Dictionary[Type, List[Type]] = Dictionary[Type, List[Type]](GenericParameterIdentityComparer.Instance)
        let Upper Dictionary[Type, List[Type]] = Dictionary[Type, List[Type]](GenericParameterIdentityComparer.Instance)
        let Sentinels Dictionary[Type, Type] = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)

        func HasBounds(parameter Type) bool -> Exact.ContainsKey(parameter) ||
            Lower.ContainsKey(parameter) ||
            Upper.ContainsKey(parameter) ||
            Sentinels.ContainsKey(parameter)

        func SeedExisting(parameter Type, existing Type) {
            if !HasBounds(parameter) {
                Add(parameter, existing, ClrInferenceBoundKind.Lower)
            }
        }

        func Add(parameter Type, type Type, kind ClrInferenceBoundKind) {
            if IsResolutionSentinel(type) {
                if !Sentinels.ContainsKey(parameter) {
                    Sentinels[parameter] = type
                }
                return
            }
            let table = switch kind {
                case ClrInferenceBoundKind.Exact: Exact
                case ClrInferenceBoundKind.Upper: Upper
                default: Lower
            }
            if !table.TryGetValue(parameter, out var list) {
                list = List[Type]()
                table[parameter] = list
            }
            if !list.Any((existing Type) -> ClrTypeUtilities.AreSame(existing, type)) {
                list.Add(type)
            }
        }

        func Clone() ClrInferenceBounds {
            let copy = ClrInferenceBounds()
            copy.CopyFrom(this)
            return copy
        }

        func CopyFrom(other ClrInferenceBounds) {
            Exact.Clear()
            for pair in other.Exact {
                Exact[pair.Key] = List[Type](pair.Value)
            }
            Lower.Clear()
            for pair in other.Lower {
                Lower[pair.Key] = List[Type](pair.Value)
            }
            Upper.Clear()
            for pair in other.Upper {
                Upper[pair.Key] = List[Type](pair.Value)
            }
            Sentinels.Clear()
            for pair in other.Sentinels {
                Sentinels[pair.Key] = pair.Value
            }
        }
    }

    private func ReverseClrInferenceBoundKind(kind ClrInferenceBoundKind) ClrInferenceBoundKind -> switch kind {
        case ClrInferenceBoundKind.Lower: ClrInferenceBoundKind.Upper
        case ClrInferenceBoundKind.Upper: ClrInferenceBoundKind.Lower
        default: ClrInferenceBoundKind.Exact
    }

    private func CanPromoteLowerBound(target Type, source Type) bool {
        if ClrTypeUtilities.AreSame(target, source) {
            return true
        }
        // Issue #661: when one bound is T and the other is Nullable<T>
        // (where T is any value type, including enums), promote to
        // Nullable<T> — mirroring C#'s inference rule that picks the
        // nullable form when both T and T? are lower bounds.
        if NullableLifting.IsValueTypeNullableClr(target) &&
            ClrTypeUtilities.AreSame(target.GetGenericArguments()[0], source) {
            return true
        }
        try {
            if !ClrTypeUtilities.IsTypeBuilderInstantiation(target) &&
                !ClrTypeUtilities.IsTypeBuilderInstantiation(source) &&
                target.IsAssignableFrom(source) &&
                !(
                    source.IsArray &&
                        target.IsInterface &&
                        target.IsGenericType &&
                        !ClrTypeUtilities.ImplementsInterfaceByName(source, target) &&
                        !IsSafeArrayInterfaceVariance(target, source)
                ) {
                return true
            }
        } catch (InvalidOperationException) {
            /* Use the remaining conversion checks if reflection assignability is unavailable. */
        }
        return IsExtensionReceiverBoundPromotion(target, source)
    }

    private func CanRefineUpperBound(upper Type, candidate Type) bool {
        if ClrTypeUtilities.AreSame(upper, candidate) {
            return true
        }
        if candidate.IsValueType && !upper.IsValueType {
            return false
        }
        try {
            if !ClrTypeUtilities.IsTypeBuilderInstantiation(upper) &&
                !ClrTypeUtilities.IsTypeBuilderInstantiation(candidate) &&
                upper.IsAssignableFrom(candidate) {
                return true
            }
        } catch (InvalidOperationException) {
            /* Use the remaining constraint checks if reflection assignability is unavailable. */
        }
        return IsExtensionReceiverBoundPromotion(upper, candidate)
    }

    internal func CandidateMaySatisfyParameterConstraints(parameterType Type?, candidate Type?) bool {
        if parameterType == nil || candidate == nil || !parameterType.IsGenericParameter {
            return true
        }
        try {
            let attributes = parameterType.GenericParameterAttributes
            if (attributes & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 &&
                (!candidate.IsValueType || NullableLifting.IsValueTypeNullableClr(candidate)) {
                return false
            }
            if (attributes & GenericParameterAttributes.ReferenceTypeConstraint) != 0 &&
                !ClrTypeUtilities.IsReferenceTypeForVariance(candidate) {
                return false
            }
            if (attributes & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
                !candidate.IsValueType &&
                (candidate.IsAbstract || candidate.GetConstructor(Type.EmptyTypes) is not{IsPublic: true}) {
                return false
            }
            for constraint in parameterType.GetGenericParameterConstraints() {
                if constraint.IsGenericParameter {
                    continue
                }
                if constraint.ContainsGenericParameters {
                    if !OpenExtensionReceiverStandardShapeMayApply(
                        candidate,
                        constraint,
                        tupleElementConversions: false
                    ) {
                        return false
                    }
                    continue
                }
                if !IsExtensionReceiverBoundPromotion(constraint, candidate) {
                    return false
                }
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
        return true
    }

    private func TryFixClrInferenceBound(
        parameterType Type,
        collectedBounds ClrInferenceBounds,
        @NotNullWhen(true) out fixedType Type?
    ) bool {
        fixedType = nil
        collectedBounds.Exact.TryGetValue(parameterType, out var exact)
        collectedBounds.Lower.TryGetValue(parameterType, out var lower)
        collectedBounds.Upper.TryGetValue(parameterType, out var upper)
        if exact != nil && exact.Count > 0 {
            var candidate = exact[0]
            for var i = 1; i < exact.Count; i++ {
                let other = exact[i]
                if ClrTypeUtilities.AreSame(candidate, other) || CanPromoteLowerBound(candidate, other) {
                    continue
                }
                if CanPromoteLowerBound(other, candidate) {
                    candidate = other
                    continue
                }
                return false
            }
            if (lower != nil && !lower.All((bound Type) -> CanPromoteLowerBound(candidate, bound))) ||
                (upper != nil && !upper.All((bound Type) -> CanRefineUpperBound(bound, candidate))) {
                return false
            }
            fixedType = candidate
            return true
        }
        if (lower != nil && lower.Count > 0) || (upper != nil && upper.Count > 0) {
            let candidates = List[Type]()
            if lower != nil {
                for bound in lower {
                    if !candidates.Any((existing Type) -> ClrTypeUtilities.AreSame(existing, bound)) {
                        candidates.Add(bound)
                    }
                }
            }
            if upper != nil {
                for bound in upper {
                    if !candidates.Any((existing Type) -> ClrTypeUtilities.AreSame(existing, bound)) {
                        candidates.Add(bound)
                    }
                }
            }
            var best Type? = nil
            for candidate in candidates {
                if (lower != nil && !lower.All((bound Type) -> CanPromoteLowerBound(candidate, bound))) ||
                    (upper != nil && !upper.All((bound Type) -> CanRefineUpperBound(bound, candidate))) {
                    continue
                }
                if best is not{} currentBest {
                    best = candidate
                    continue
                }
                if ClrTypeUtilities.AreSame(currentBest, candidate) {
                    continue
                }
                let bestSatisfies = CandidateMaySatisfyParameterConstraints(parameterType, currentBest)
                let candidateSatisfies = CandidateMaySatisfyParameterConstraints(parameterType, candidate)
                if bestSatisfies && !candidateSatisfies {
                    continue
                }
                if candidateSatisfies && !bestSatisfies {
                    best = candidate
                    continue
                }
                let bestToCandidate = CanPromoteLowerBound(candidate, currentBest) ||
                    CanRefineUpperBound(candidate, currentBest)
                let candidateToBest = CanPromoteLowerBound(currentBest, candidate) ||
                    CanRefineUpperBound(currentBest, candidate)
                if bestToCandidate && !candidateToBest {
                    best = candidate
                } else if candidateToBest && !bestToCandidate {
                    // `best` already absorbs `candidate`; keep it.
                } else {
                    return false
                }
            }
            if best == nil {
                return false
            }
            fixedType = best
            return true
        }
        return collectedBounds.Sentinels.TryGetValue(parameterType, out fixedType)
    }

    private func UnifyForInference(
        parameterType Type?,
        argumentType Type?,
        bounds Dictionary[Type, Type],
        boundKind ClrInferenceBoundKind = ClrInferenceBoundKind.Lower,
        collectedBounds ClrInferenceBounds? = nil
    ) bool {
        if parameterType == nil ||
            argumentType == nil ||
            object.ReferenceEquals(argumentType, NeverArgumentType) ||
            object.ReferenceEquals(argumentType, DeferredBranchyArgumentType) {
            return true
        }
        if !parameterType.IsByRef && argumentType.IsByRef {
            return true
        }
        let effectiveBounds = collectedBounds ?? ClrInferenceBounds()
        if parameterType.IsGenericParameter {
            if bounds.TryGetValue(parameterType, out var existing) {
                effectiveBounds.SeedExisting(parameterType, existing)
            }
            let effectiveKind = if ClrTypeUtilities.SafeIsValueType(argumentType) &&
                boundKind == ClrInferenceBoundKind.Upper {
                ClrInferenceBoundKind.Exact
            } else {
                boundKind
            }
            effectiveBounds.Add(parameterType, argumentType, effectiveKind)
            if !TryFixClrInferenceBound(parameterType, effectiveBounds, out var fixedBound) {
                return false
            }
            bounds[parameterType] = fixedBound
            return true
        }
        if parameterType.IsByRef {
            return UnifyForInference(
                parameterType.GetElementType(),
                if argumentType.IsByRef { argumentType.GetElementType() } else { argumentType },
                bounds,
                if argumentType.IsByRef { ClrInferenceBoundKind.Exact } else { boundKind },
                effectiveBounds
            )
        }
        if parameterType.IsPointer {
            if argumentType.IsPointer {
                return UnifyForInference(
                    parameterType.GetElementType(),
                    argumentType.GetElementType(),
                    bounds,
                    ClrInferenceBoundKind.Exact,
                    effectiveBounds
                )
            }
            return true
        }
        if parameterType.IsArray {
            if argumentType.IsArray &&
                parameterType.GetArrayRank() == argumentType.GetArrayRank() &&
                parameterType.IsSZArray == argumentType.IsSZArray &&
                parameterType.GetElementType() is {} parameterElement &&
                argumentType.GetElementType() is {} argumentElement {
                let elementKind = if parameterElement.IsValueType || argumentElement.IsValueType {
                    ClrInferenceBoundKind.Exact
                } else {
                    boundKind
                }
                if !UnifyForInference(parameterElement, argumentElement, bounds, elementKind, effectiveBounds) {
                    return false
                }
            }
            // If the argument isn't an array, the classifier will reject the
            // candidate later; inference itself doesn't fail.
            return true
        }
        let parameterSpanName = if parameterType.IsGenericType {
            parameterType.GetGenericTypeDefinition().FullName
        } else {
            default(string?)
        }
        let argumentSpanName = if argumentType.IsArray && argumentType.IsSZArray {
            "[]"
        } else if argumentType.IsGenericType {
            argumentType.GetGenericTypeDefinition().FullName
        } else {
            default(string?)
        }
        if VariadicCarriers.IsSpanInferencePair(parameterSpanName, argumentSpanName) {
            let spanElement = if argumentSpanName == "[]" {
                argumentType.GetElementType()
            } else {
                argumentType.GetGenericArguments()[0]
            }
            return UnifyForInference(
                parameterType.GetGenericArguments()[0],
                spanElement,
                bounds,
                boundKind,
                effectiveBounds
            )
        }
        if IsStructurallyInferrableDelegate(parameterType, argumentType) {
            if !ClrLoadContext.TryGetDelegateSignature(
                parameterType,
                out var parameterDelegateParameters,
                out var parameterDelegateReturn
            ) ||
                !ClrLoadContext.TryGetDelegateSignature(
                    argumentType,
                    out var argumentDelegateParameters,
                    out var argumentDelegateReturn
                ) ||
                parameterDelegateParameters.Length != argumentDelegateParameters.Length {
                return true
            }
            let inputKind = ReverseClrInferenceBoundKind(boundKind)
            for var i = 0; i < parameterDelegateParameters.Length; i++ {
                if !UnifyForInference(
                    parameterDelegateParameters[i],
                    argumentDelegateParameters[i],
                    bounds,
                    inputKind,
                    effectiveBounds
                ) {
                    return false
                }
            }
            // Issue #1531: a void-returning source delegate/method-group must not
            // make a value-returning delegate parameter whose return is (or
            // contains) a method type parameter applicable. C# forbids inferring
            // a type argument from a void return, so a `(...)->TResult` overload
            // is not applicable when the supplied delegate returns void. Failing
            // inference here prunes that overload, leaving a `(...)->void`
            // overload as the unique match instead of a spurious GS0160.
            if parameterDelegateReturn != nil &&
                argumentDelegateReturn != nil &&
                string.Equals(argumentDelegateReturn.FullName, "System.Void", StringComparison.Ordinal) &&
                !string.Equals(parameterDelegateReturn.FullName, "System.Void", StringComparison.Ordinal) &&
                parameterDelegateReturn.ContainsGenericParameters {
                return false
            }
            return UnifyForInference(
                parameterDelegateReturn,
                argumentDelegateReturn,
                bounds,
                boundKind,
                effectiveBounds
            )
        }
        if parameterType.IsGenericType && !parameterType.IsGenericTypeDefinition {
            let openDef = parameterType.GetGenericTypeDefinition()
            let paramArgs = parameterType.GetGenericArguments()
            // Issue #2142: an expression-tree parameter Expression<TDelegate>
            // never matches a delegate argument's class hierarchy (a Func<…> is
            // not an Expression<…>), so FindClosedGeneric below returns null and
            // any method type parameter mentioned only inside TDelegate (e.g.
            // HasOne<TRelated>(Expression<Func<TEntity, TRelated?>>)) would never
            // be inferred. Unwrap the expression tree and unify its delegate type
            // argument directly against the supplied delegate argument.
            if string.Equals(openDef.FullName, "System.Linq.Expressions.Expression`1", StringComparison.Ordinal) &&
                paramArgs.Length == 1 &&
                ClrTypeUtilities.IsDelegateType(argumentType) {
                return UnifyForInference(paramArgs[0], argumentType, bounds, boundKind, effectiveBounds)
            }
            // Find the argument type (or any of its base types or interfaces)
            // matching the parameter's open generic definition. Walk class
            // hierarchy first, then interfaces.
            let matched Type? = FindClosedGeneric(argumentType, openDef)
            // Issue #3877 / ADR-0174 D2: the channel direction lattice is the
            // one implicit conversion G# admits between two *distinct* closed
            // generic CLR types. A `chan[T]` is a `Channel<T>` (or the runtime's
            // `Chan<T>`) and views as `ChannelReader<T>` / `ChannelWriter<T>`
            // through `get_Reader` / `get_Writer` — but no base class or
            // interface links those three, so the hierarchy walk above finds
            // nothing and a method type parameter mentioned only inside the
            // channel formal (`CountSoFar<T>(this ChannelReader<T>)`) received
            // no bound at all. Inference then failed outright and the candidate
            // never reached the applicability pass, which has classified this
            // conversion correctly since #3981. Contribute the element as a
            // bound; whether the DIRECTION is legal is not inference's call —
            // `Conversion` owns the lattice, and applicability
            // (structuralProjectionArgumentCheck) still rejects an `out chan[T]`
            // source against a `ChannelReader<T>` formal.
            if matched == nil &&
                paramArgs.Length == 1 &&
                TryGetChannelViewElement(openDef, argumentType, out var channelElement) {
                return UnifyForInference(paramArgs[0], channelElement, bounds, boundKind, effectiveBounds)
            }
            let matchedArgs = if matched != nil {
                matched.GetGenericArguments()
            } else if paramArgs.Length == 1 &&
                argumentType.IsSZArray &&
                IsSzArrayGenericInterfaceName(openDef.FullName) &&
                MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclAssembly(openDef.Assembly) &&
                argumentType.GetElementType() is {} arrayElement {
                // A synthetic array can expose its element but not its reflected interfaces.
                []Type{arrayElement}
            } else {
                default([]?Type)
            }
            if matchedArgs != nil {
                let genericParameters = openDef.GetGenericArguments()
                let isTuple = openDef.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true
                for var i = 0; i < paramArgs.Length && i < matchedArgs.Length; i++ {
                    let variance = if isTuple {
                        GenericParameterAttributes.Covariant
                    } else if paramArgs[i].IsValueType || matchedArgs[i].IsValueType {
                        GenericParameterAttributes.None
                    } else if i < genericParameters.Length {
                        genericParameters[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                    } else {
                        GenericParameterAttributes.None
                    }
                    let nestedKind = if boundKind == ClrInferenceBoundKind.Exact {
                        ClrInferenceBoundKind.Exact
                    } else {
                        switch variance {
                            case GenericParameterAttributes.Covariant: boundKind
                            case GenericParameterAttributes.Contravariant: ReverseClrInferenceBoundKind(boundKind)
                            default: ClrInferenceBoundKind.Exact
                        }
                    }
                    if !UnifyForInference(paramArgs[i], matchedArgs[i], bounds, nestedKind, effectiveBounds) {
                        return false
                    }
                }
            }
            // If no matching closed generic is found we don't fail inference
            // here — the applicability pass will reject the candidate.
            return true
        }
        return true
    }

    /// Issue #3982 / ADR-0174 D2: true when a channel argument reaches a
    /// channel formal through the direction lattice once BOTH sides are read
    /// at the erasure the candidate was closed over.
    /// @remarks Applicability ranks imported candidates on CLR shapes, and an
    /// element declared in the current compilation has none —
    /// `MemberLookup.TryProjectErasedClrType` presents `Pair` as
    /// `object`, so `CountSoFar[T](this ChannelReader[T])` closes to
    /// `ChannelReader<object>`. Every other structural shape
    /// survives that because the CLR relation still holds at the erased level
    /// (`[]Pair` is `object[]`, which really does convert to
    /// `IEnumerable<object>`). A channel's only implicit
    /// non-identity relation is the D2 lattice, which demands element
    /// IDENTITY, so the real `chan[Pair]` compared against the erased
    /// `ChannelReader[object]` was refused and the candidate dropped.
    ///
    /// The lattice is not restated here: `Conversion` is still the
    /// one asked, on the two ERASED shapes rather than on one erased and one
    /// real, so direction and element remain its decisions.
    /// [`argumentType`](paramref) is already the erased source — it is
    /// what `GetEffectiveArgumentClrTypeForOverloadResolution` produced —
    /// so this compares like with like rather than widening anything.
    ///
    /// <b>Why the slot gate.</b> At the erased level an element with no
    /// CLR identity is indistinguishable from a GENUINE `object`. Without
    /// the gate a non-generic `M(ChannelReader<object>)` declared
    /// beside a valid `M[T](ChannelReader[T])` also became applicable,
    /// and betterness prefers the concrete overload — so merely ADDING an
    /// `object` overload to a library turned the repaired call back into
    /// a diagnostic. Only a slot whose OPEN declaration mentions a generic
    /// parameter can have acquired its `object` by erasure, so only such
    /// a slot may be answered here; a non-generic member on a non-generic type
    /// keeps the answer `Conversion` gives on the real types, which is
    /// "no".
    ///
    /// <b>Issue #3989 (review finding 3) corrects what this paragraph
    /// used to say.</b> The declaring-type case was described here as
    /// deliberately slot-BLIND — a constructor on a generic class closed over
    /// the erased placeholder admitting every slot, "because the corresponding
    /// open member is not addressable from a (cref:ConstructorInfo)
    /// across reflection contexts". It IS addressable: #3984's
    /// base-initializer projection locates it by metadata token on the open
    /// definition, and (cref:TryGetOpenParameterType) now does the same
    /// for any (cref:MethodBase). So a slot on a generic class is
    /// answered as precisely as one on a generic method, and a genuine
    /// `ChannelReader[object]` parameter on a generic class is refused at
    /// applicability rather than a few steps later by
    /// `BindClrParameterConversions`. Recorded as ADR-0174 errata 45. Only
    /// a slot the open declaration cannot be found for keeps the old
    /// slot-blind answer.
    /// @param rawCandidate The candidate as declared, before generic closing.
    /// @param parameterIndex The parameter position this argument fills.
    /// @param parameterType The closed parameter type.
    /// @param argumentType The erased argument type.
    /// @returns True when the erased pair is an implicit channel view.
    private func ChannelViewAppliesAtErasedGenericSlot(
        rawCandidate MethodBase?,
        parameterIndex int32,
        parameterType Type?,
        argumentType Type?
    ) bool {
        if rawCandidate == nil ||
            parameterType == nil ||
            argumentType == nil ||
            parameterType.IsByRef ||
            !IsErasedGenericParameterSlot(rawCandidate, parameterIndex) {
            return false
        }
        let argumentSymbol TypeSymbol? = TypeSymbol.FromClrTypeWithoutNullability(
            argumentType,
            NullabilityFreeReason.IdentityComparison
        )
        let parameterSymbol TypeSymbol? = TypeSymbol.FromClrTypeWithoutNullability(
            parameterType,
            NullabilityFreeReason.IdentityComparison
        )
        return argumentSymbol != nil &&
            parameterSymbol != nil &&
            ChannelTypeSymbol.TryGetChannelShape(argumentSymbol, out _, out _, out _) &&
            ChannelTypeSymbol.TryGetChannelShape(parameterSymbol, out _, out _, out _) &&
            Conversion.ClassifyNonStructural(argumentSymbol, parameterSymbol).IsImplicit
    }

    /// Issue #3982 / #3989: whether the candidate's parameter at
    /// [`parameterIndex`](paramref) could have acquired its closed shape
    /// by type-argument erasure rather than by being declared that way.
    /// @remarks One question, asked by two gates of opposite polarity:
    /// `ChannelViewAppliesAtErasedGenericSlot` ADDS applicability where the
    /// answer is yes, and the #3989 erased-argument check REMOVES it where the
    /// answer is no. Both read the candidate's OPEN declaration through
    /// (cref:TryGetOpenParameterType); a slot whose open declaration
    /// cannot be located stays "possibly erased", which is the permissive
    /// direction for the channel gate and the safe one for #3989's.
    ///
    /// <b>Issue #4026 narrows the "yes" by one case.</b> "Could have
    /// acquired its closed shape by erasure" is false when the call site PINNED
    /// the slot's method type parameters itself, with type arguments that have a
    /// CLR identity of their own. `Probes.CountAny[ImportedBase](List[Derived])`
    /// closes `CountAny[T](List[T])` over a real `ImportedBase`, so the
    /// parameter really is the INVARIANT `List<ImportedBase>` and the
    /// argument's `List<object>` surrogate did not come from erasing
    /// anything on the parameter side. Waving it through emitted a MethodSpec
    /// closed over `ImportedBase` with a raw `List<Derived>`
    /// pushed at it: ILVerify `StackUnexpected`. An explicit type argument
    /// that is itself a SURROGATE (a same-compilation class arriving as its
    /// imported base — #4016) is not genuine and keeps the slot erased, which is
    /// what makes the #4016 rows go on binding.
    ///
    /// The verdict is per SLOT, never per nested position: the question is
    /// whether the open parameter mentions any generic parameter this call did
    /// not genuinely pin, and a class-level parameter never counts as pinned.
    /// Reading the open declaration position by position was implemented and
    /// REVERTED once already (#3989):
    /// `Task.ContinueWith[TResult](Func[Task, TResult])` has one concrete
    /// nested position beside one open one.
    /// @param rawCandidate The candidate as declared, before generic closing.
    /// @param parameterIndex The parameter position.
    /// @param explicitTypeArgIsGenuine Issue #4026: one flag per explicit method type argument, true when
    /// it
    /// names a type with a CLR identity of its own. Null keeps every generic
    /// slot "possibly erased".
    /// @returns True when the slot is generic in the declaration.
    private func IsErasedGenericParameterSlot(
        rawCandidate MethodBase,
        parameterIndex int32,
        explicitTypeArgIsGenuine IReadOnlyList[bool]? = nil
    ) bool {
        let openParameterType Type? = TryGetOpenParameterType(rawCandidate, parameterIndex)
        if openParameterType == nil {
            return true
        }
        if !openParameterType.ContainsGenericParameters {
            return false
        }
        return explicitTypeArgIsGenuine == nil ||
            MentionsUnpinnedGenericParameter(openParameterType, explicitTypeArgIsGenuine)
    }

    /// Issue #4026: whether [`openType`](paramref) mentions any generic
    /// parameter the call site did not pin with a genuine explicit type
    /// argument.
    /// @remarks A CLASS-level parameter (`DeclaringMethod == null`) is never pinned
    /// by a call's explicit METHOD type-argument list, and
    /// (cref:TryGetOpenParameterType) deliberately reads a member on a
    /// constructed generic class through its open declaring type — so
    /// `List[T].Add(T)` stays "possibly erased" whatever the call spelled.
    /// @param openType The open parameter type.
    /// @param explicitTypeArgIsGenuine The per-position genuineness flags.
    /// @returns True when some mentioned parameter is not genuinely pinned.
    private func MentionsUnpinnedGenericParameter(openType Type, explicitTypeArgIsGenuine IReadOnlyList[bool]) bool {
        if openType.IsGenericParameter {
            if openType.DeclaringMethod == nil {
                return true
            }
            let position = openType.GenericParameterPosition
            return uint32(position) >= uint32(explicitTypeArgIsGenuine.Count) || !explicitTypeArgIsGenuine[position]
        }
        if openType.HasElementType {
            let element Type? = openType.GetElementType()
            return element == nil || MentionsUnpinnedGenericParameter(element, explicitTypeArgIsGenuine)
        }
        if openType.IsGenericType {
            for argument in openType.GetGenericArguments() {
                if MentionsUnpinnedGenericParameter(argument, explicitTypeArgIsGenuine) {
                    return true
                }
            }
        }
        return false
    }

    /// Issue #3989: the candidate's parameter type as its DECLARATION spells it,
    /// with the declaring type's and the method's own generic parameters still
    /// present.
    /// @remarks A member on a CONSTRUCTED generic type always goes through the open
    /// declaring type, even when it is itself a generic method definition: on
    /// the constructed type the class-level parameters have already been closed
    /// over the erased placeholder, so `M[U](List[T], List[U])` would read
    /// back as `M[U](List<object>, List<!!U>)` and its first
    /// slot would look concrete when it is not.
    /// @param rawCandidate The candidate as declared, before generic closing.
    /// @param parameterIndex The parameter position.
    /// @returns The open parameter type, or `null` when it cannot be located.
    private func TryGetOpenParameterType(rawCandidate MethodBase, parameterIndex int32) Type? {
        var parameters []?ParameterInfo
        if rawCandidate.DeclaringType is {
            IsGenericType: true,
            IsGenericTypeDefinition: false
        } constructedDeclaringType {
            // Issue #3989: #3982 answered "possibly erased" for EVERY slot on a
            // constructed generic class, on the belief that the corresponding
            // OPEN member is not addressable from a `ConstructorInfo` across
            // reflection contexts. It is — #3984's base-initializer projection
            // locates it by metadata token on the open definition.
            parameters = TryGetOpenDeclaringTypeMemberParameters(rawCandidate, constructedDeclaringType)
        } else if rawCandidate is MethodInfo{IsGenericMethod: true} genericMethod {
            let openMethod = if genericMethod.IsGenericMethodDefinition {
                genericMethod
            } else {
                genericMethod.GetGenericMethodDefinition()
            }
            parameters = openMethod.GetParameters()
        } else {
            parameters = rawCandidate.GetParameters()
        }
        return if parameters != nil && uint32(parameterIndex) < uint32(parameters.Length) {
            parameters[parameterIndex].ParameterType
        } else {
            default(Type?)
        }
    }

    /// Issue #3989: finds [`rawCandidate`](paramref) on its declaring
    /// type's OPEN generic definition, whose parameter types still mention the
    /// type's own generic parameters.
    /// @remarks Matching by (cref:MemberInfo.MetadataToken) plus
    /// (cref:MemberInfo.Module) is what makes this work across a
    /// `MetadataLoadContext` boundary, where the open definition's members
    /// are not reference-equal to the constructed type's. The same technique
    /// `DeclarationBinder.TryGetOpenBaseConstructorParameters` uses.
    /// @param rawCandidate The candidate as declared, on the constructed type.
    /// @param constructedDeclaringType The candidate's constructed declaring type.
    /// @returns The open member's parameters, or `null`.
    private func TryGetOpenDeclaringTypeMemberParameters(
        rawCandidate MethodBase,
        constructedDeclaringType Type
    ) []?ParameterInfo {
        try {
            let openDefinition = constructedDeclaringType.GetGenericTypeDefinition()
            const Flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static
            return (
                ClrTypeUtilities.FindMetadataDefinition(
                    openDefinition,
                    rawCandidate,
                    Flags,
                    safeEnumeration: true
                ) as MethodBase
            )?.GetParameters()
        } catch (InvalidOperationException) {
            // A dynamic or otherwise token-less member: fall back to the
            // slot-blind answer above.
        } catch (NotSupportedException) {
            // Same, for a reflection context that refuses metadata tokens.
        }
        return nil
    }

    /// Issue #3877 / ADR-0174 D2: yields a channel-shaped argument's element
    /// type when the formal is itself channel-shaped, so method type inference
    /// can see through the direction lattice's view conversions.
    /// @remarks Deliberately direction-blind. Inference's job is to produce a bound, not
    /// to decide whether the source may flow to the formal; the lattice lives in
    /// `Conversion` and is enforced by the applicability pass, exactly as
    /// C# separates §12.6.3 inference from §12.6.4 applicability.
    /// @param openFormalDefinition The formal parameter's open generic definition.
    /// @param argumentType The supplied argument's CLR type.
    /// @param elementType The argument channel's element type.
    /// @returns True when both sides are channel-shaped.
    private func TryGetChannelViewElement(
        openFormalDefinition Type,
        argumentType Type,
        @NotNullWhen(true) out elementType Type?
    ) bool {
        elementType = nil
        if !ChannelTypeSymbol.IsChannelClrDefinitionName(openFormalDefinition.FullName) ||
            !argumentType.IsGenericType ||
            argumentType.IsGenericTypeDefinition {
            return false
        }
        var argumentDefinition Type
        var argumentArguments []Type
        try {
            argumentDefinition = argumentType.GetGenericTypeDefinition()
            argumentArguments = argumentType.GetGenericArguments()
        } catch (NotSupportedException) {
            // TypeBuilderInstantiation and other cross-context constructions may
            // refuse to describe themselves; there is simply nothing to infer.
            return false
        }
        if argumentArguments.Length != 1 || !ChannelTypeSymbol.IsChannelClrDefinitionName(argumentDefinition.FullName) {
            return false
        }
        elementType = argumentArguments[0]
        return true
    }

    private func IsStructurallyInferrableDelegate(parameterType Type?, argumentType Type?) bool {
        if parameterType == nil || argumentType == nil {
            return false
        }
        if !parameterType.ContainsGenericParameters ||
            !ClrTypeUtilities.IsDelegateType(parameterType) ||
            !ClrTypeUtilities.IsDelegateType(argumentType) {
            return false
        }
        if parameterType.IsGenericType &&
            argumentType.IsGenericType &&
            MatchesOpenDefinition(
                argumentType.GetGenericTypeDefinition(),
                parameterType.GetGenericTypeDefinition(),
                parameterType.GetGenericTypeDefinition().FullName
            ) {
            return false
        }
        return true
    }

    private func FindClosedGeneric(type Type, openDefinition Type?) Type? {
        if openDefinition == nil {
            return nil
        }
        let openDefName = openDefinition.FullName
        try {
            var current Type? = type
            while current != nil {
                if current.IsGenericType &&
                    MatchesOpenDefinition(current.GetGenericTypeDefinition(), openDefinition, openDefName) {
                    return current
                }
                current = ClrTypeUtilities.SafeGetBaseType(current)
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            // TypeBuilderInstantiation or missing base assembly may
            // throw on BaseType traversal; fall through to interface walk.
        }
        // Like symbolic hierarchy inference, multiple instantiations contribute
        // no bound: another argument must fix the slot before applicability.
        var matched Type? = nil
        let ifaces = ClrTypeUtilities.SafeGetInterfaces(type)
        for iface in ifaces {
            if iface.IsGenericType &&
                MatchesOpenDefinition(iface.GetGenericTypeDefinition(), openDefinition, openDefName) {
                if matched != nil && !ClrTypeUtilities.AreSame(matched, iface) {
                    return nil
                }
                matched = iface
            }
        }
        return matched ?? FindClosedGenericFromDefinition(type, openDefinition, openDefName)
    }

    private func FindClosedGenericFromDefinition(type Type?, openDefinition Type, openDefinitionName string?) Type? {
        if type == nil || !type.IsGenericType || type.IsGenericTypeDefinition {
            return nil
        }
        try {
            let definition = type.GetGenericTypeDefinition()
            let parameters = definition.GetGenericArguments()
            let arguments = type.GetGenericArguments()
            let Project = func(candidate Type) Type? {
                if !candidate.IsGenericType ||
                    !MatchesOpenDefinition(candidate.GetGenericTypeDefinition(), openDefinition, openDefinitionName) {
                    return nil
                }
                var projected = candidate
                for var i = 0; i < parameters.Length; i++ {
                    projected = SubstituteClrType(projected, parameters[i], arguments[i])
                }
                return projected
            }
            var matched Type? = nil
            for candidate in definition.GetInterfaces() {
                let projected Type? = Project(candidate)
                if projected != nil {
                    if matched != nil && !ClrTypeUtilities.AreSame(matched, projected) {
                        return nil
                    }
                    matched = projected
                }
            }
            for var candidate Type? = ClrTypeUtilities.SafeGetBaseType(definition);
                candidate != nil;
                candidate = ClrTypeUtilities.SafeGetBaseType(candidate) {
                let projected Type? = Project(candidate)
                if projected != nil {
                    if matched != nil && !ClrTypeUtilities.AreSame(matched, projected) {
                        return nil
                    }
                    matched = projected
                }
            }
            return matched
        } catch (ex Exception) when IsMetadataLoadFailure(ex) || ex is ArgumentException {
            return nil
        }
    }

    /// Issue #666: compares a candidate open generic type definition against
    /// [`openDefinition`](paramref). Uses (cref:object.ReferenceEquals)
    /// first (fast path for same-context types), then falls back to
    /// (cref:Type.FullName) comparison for cross-reflection-context
    /// scenarios (e.g. a host-runtime `Func<,>` vs a
    /// MetadataLoadContext `Func<,>`).
    private func MatchesOpenDefinition(candidateDefinition Type, openDefinition Type, openDefName string?) bool {
        if object.ReferenceEquals(candidateDefinition, openDefinition) {
            return true
        }
        // Cross-context fallback: same FullName implies structural equivalence
        // for open generic definitions.
        return openDefName != nil && string.Equals(candidateDefinition.FullName, openDefName, StringComparison.Ordinal)
    }
}
