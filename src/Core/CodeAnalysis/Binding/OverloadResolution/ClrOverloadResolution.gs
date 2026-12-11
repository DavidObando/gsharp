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
        UserDefinedConversionNullabilityMismatch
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

    internal class MissingArgHierarchyBox {
        internal init() { }

        internal var First Type? = nil
        internal var MissingConstraintMethod MethodInfo? = nil

        internal func Record(argType Type) {
            First ??= argType
        }

        internal func RecordMissingConstraint(method MethodInfo?) {
            if MissingConstraintMethod == nil && method != nil {
                MissingConstraintMethod = method
            }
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
            missingConstraintMethod MethodInfo? = nil
        ) {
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

        shared {
            internal func NoneApplicable(
                missingAssemblyReference MissingAssemblyReferenceInfo? = nil,
                missingArgumentHierarchyType Type? = nil,
                missingConstraintMethod MethodInfo? = nil
            ) Result[T] -> Result[T](
                ResolutionOutcome.NoneApplicable,
                default(T?),
                ImmutableArray[T].Empty,
                default(ImmutableArray[int32]),
                false,
                missingAssemblyReference,
                missingArgumentHierarchyType,
                missingConstraintMethod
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
        object.ReferenceEquals(argType, DefaultLiteralArgumentType) || object.ReferenceEquals(
        argType,
        SymbolicByRefArgumentType
    ) ||
        object.ReferenceEquals(argType, NeverArgumentType)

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
            return if target.IsByRef {
                ImplicitConversionKind.Identity
            } else {
                ImplicitConversionKind.None
            }
        }
        // Issue #1391: the untyped `default` literal is implicitly convertible to
        // any (non-by-ref) parameter type — its value is the zero/null of whatever
        // type it lands on. Classify it as an identity conversion so an imported
        // generic method invoked with an explicit type argument (e.g.
        // `Task.FromResult[int32](default)`) stays applicable; the concrete-typed
        // default is materialized against the resolved parameter after selection.
        // Issue #4400: an `in` slot accepts it too, but only the candidate loops
        // can tell `in` from `ref`/`out` (ClassifyArgumentAtParameter).
        if object.ReferenceEquals(source, DefaultLiteralArgumentType) || object.ReferenceEquals(
            source,
            NeverArgumentType
        ) {
            return if target.IsByRef {
                ImplicitConversionKind.None
            } else {
                ImplicitConversionKind.Identity
            }
        }
        // Issue #3907: a by-ref argument over a same-compilation user reference
        // type matches a by-ref parameter whose element type is a generic
        // parameter, and nothing else — see SymbolicByRefArgumentType. In
        // particular it must NOT match `ref object`, which is what erasure
        // used to make it do.
        if object.ReferenceEquals(source, SymbolicByRefArgumentType) {
            return if target.IsByRef {
                ImplicitConversionKind.Identity
            } else {
                ImplicitConversionKind.None
            }
        }
        // Issue #533: a null source represents the `nil` literal in G#.
        // `nil` is implicitly assignable to any reference type and to
        // `Nullable<T>` (value-type nullable), mirroring C#'s null literal
        // compatibility rules.
        if source == nil {
            // Peel by-ref for the target (ref/out/in parameter).
            let t = if target.IsByRef {
                target.GetElementType()!!
            } else {
                target
            }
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
        if target.IsPointer && source.IsPointer && string.Equals(
            target.GetElementType()?.FullName,
            "System.Void",
            StringComparison.Ordinal
        ) {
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
            string.Equals(target.FullName, "System.Delegate", StringComparison.Ordinal) || string.Equals(
                target.FullName,
                "System.MulticastDelegate",
                StringComparison.Ordinal
            )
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
            ClrTypeUtilities.ImplementsInterfaceByName(source, target) || IsSafeArrayInterfaceVariance(target, source)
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
        if !ClrTypeUtilities.SafeIsValueType(source) && !ClrTypeUtilities.SafeIsValueType(target) &&
            !target.IsInterface {
            for var baseType Type? = ClrTypeUtilities.SafeGetBaseType(source);
                baseType != nil;
                baseType = ClrTypeUtilities
                .SafeGetBaseType(baseType) {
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
        return string.Equals(fullName, "System.FormattableString", StringComparison.Ordinal) || string.Equals(
            fullName,
            "System.IFormattable",
            StringComparison.Ordinal
        )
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
        trailingParameterCountToIgnore((MethodBase) -> int32)? = nil
    ) Result[T] {
        let applicable = List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]()
        var firstMissingRef MissingAssemblyReferenceInfo? = nil
        let missingArgHierarchy = MissingArgHierarchyBox()
        // Materialize the candidate set so we can run both the normal-form pass
        // and (if necessary) a second params-expansion pass without re-querying
        // the underlying enumerable.
        let candidateList = candidates as IReadOnlyCollection[T] ?? candidates.ToList()
        CallCandidateRecorder.RecordMethods(candidateList)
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
            try {
                EvaluateCandidate(
                    rawCandidate,
                    argTypes,
                    explicitTypeArgs,
                    projectTypeArgument,
                    applicable,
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
                    missingArgHierarchy
                )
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
                continue
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                RecordMissingArgHierarchyFromTypes(argTypes, explicitTypeArgs, missingArgHierarchy)
                continue
            }
        }
        // Issue #506: when no candidate applies in its normal (non-expanded)
        // form, attempt C#-style `params T[]` expansion. The expanded form is
        // only ever considered as a fallback so that a normal-form candidate
        // always beats an expanded-form one (C# §7.5.3.2 better-function-member
        // rule).
        if !HasCandidateWithoutDiagnosticOnlyMismatch(applicable) {
            for rawCandidate in candidateList {
                if object.ReferenceEquals(rawCandidate, nil) {
                    continue
                }
                try {
                    EvaluateExpandedParamsCandidate(
                        rawCandidate,
                        argTypes,
                        explicitTypeArgs,
                        projectTypeArgument,
                        applicable,
                        interpolatedStringArgs,
                        argumentNames,
                        recoverTypeArgSymbols,
                        supplementaryInterfaceCheck,
                        constantNarrowingArgumentCheck,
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
                        missingArgHierarchy
                    )
                } catch (ex Exception) when ReferenceResolver.TryGetUnprojectableClrType(
                    ex,
                    out var expandedUnprojectableInfo
                ) {
                    if firstMissingRef == nil &&
                        ShouldRecordUnprojectableMissingRef(
                        rawCandidate,
                        argTypes,
                        trailingParameterCountToIgnore?(rawCandidate) ?? 0,
                        expanded: true
                    ) {
                        firstMissingRef = expandedUnprojectableInfo
                    }
                    continue
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    RecordMissingArgHierarchyFromTypes(argTypes, explicitTypeArgs, missingArgHierarchy)
                    continue
                }
            }
        }
        if applicable.Count == 0 ||
            firstMissingRef != nil ||
            missingArgHierarchy.MissingConstraintMethod != nil ||
            missingArgHierarchy.First != nil {
            return Result[T].NoneApplicable(
                firstMissingRef,
                missingArgHierarchy.First,
                missingArgHierarchy.MissingConstraintMethod
            )
        }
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
            for candidate in applicable {
                if !HasContainerNullabilityMismatch(candidate.Conversions) {
                    containerMatched.Add(candidate)
                }
            }
            if containerMatched.Count > 0 && containerMatched.Count < applicable.Count {
                applicable.Clear()
                applicable.AddRange(containerMatched)
            }
        }
        if applicable.Count == 1 {
            let only = applicable[0]
            return Result[T].Single(only.Method, BuildMappingArray(only.Mapping, argumentNames), only.IsExpanded)
        }
        return RankApplicable(applicable, argTypes, argumentNames, trailingParameterCountToIgnore)
    }

    private func HasDelegateRefKindMismatch(conversions[]ImplicitConversionKind) bool {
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

    private func HasContainerNullabilityMismatch(conversions[]ImplicitConversionKind) bool {
        for conversion in conversions {
            if conversion == ImplicitConversionKind.ContainerNullabilityMismatch {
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

    private func HasUserDefinedConversionNullabilityMismatch(conversions[]ImplicitConversionKind) bool {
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

    private func HasCandidateWithoutDiagnosticOnlyMismatch[T MethodBase](
        candidates List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ]
    ) bool {
        for candidate in candidates {
            if !HasDelegateRefKindMismatch(candidate.Conversions) &&
                !HasUserDefinedConversionNullabilityMismatch(candidate.Conversions) {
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
        if paramType == nil || !paramType.IsArray || paramType.GetArrayRank() != 1 {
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
            if string.Equals(name, "System.ParamArrayAttribute", StringComparison.Ordinal) {
                return true
            }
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
        var parameters[]ParameterInfo
        try {
            parameters = method.GetParameters()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return -1
        }
        if parameters.Length == 0 {
            return -1
        }
        let lastIndex = parameters.Length - 1
        return if IsParamsArrayParameter(parameters[lastIndex]) {
            lastIndex
        } else {
            -1
        }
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
        let open_ = if closed.IsGenericMethodDefinition {
            closed
        } else {
            closed.GetGenericMethodDefinition()
        }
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
        let open_ = if closed.IsGenericMethodDefinition {
            closed
        } else {
            closed.GetGenericMethodDefinition()
        }
        let parameters = open_.GetParameters()
        if parameterIndex >= parameters.Length {
            return false
        }
        let paramType Type? = parameters[parameterIndex].ParameterType
        let pointee Type? = if paramType != nil && paramType.IsByRef {
            paramType.GetElementType()
        } else {
            paramType
        }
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
        let targetA = if paramA is {IsByRef: true} byRefA {
            byRefA.GetElementType()
        } else {
            paramA
        }
        let targetB = if paramB is {IsByRef: true} byRefB {
            byRefB.GetElementType()
        } else {
            paramB
        }
        // Preserve actual identity conversions, not matches against a nullable target's underlying type.
        if ClrTypeUtilities.AreSame(targetA, source) || ClrTypeUtilities.AreSame(targetB, source) {
            return 0
        }
        if NumericWideningLattice.IsNumericPrimitive(targetA?.FullName) && NumericWideningLattice.IsNumericPrimitive(
            targetB?.FullName
        ) {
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
        @NotNullWhen(true) out typeArgs[]?Type,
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

    internal func GetEffectiveExtensionReceiverClrType(receiver TypeSymbol) Type? {
        if receiver.ClrType is {} clrType {
            return clrType
        }
        if TypeSymbol.ContainsTypeParameter(receiver) || TypeSymbol.ContainsSameCompilationUserType(receiver) {
            return nil
        }
        return if MemberLookup.TryProjectErasedClrType(receiver, out var projected) {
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
        if receiverClr == nil || receiverClr.ContainsGenericParameters || TypeSymbol.ContainsSameCompilationUserType(
            receiver
        ) {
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
            return ClassifyImplicit(parameterType, receiverClr) != ImplicitConversionKind.None ||
                Conversion.ClassifyNonStructural(receiver, ClrNullability.GetParameterTypeSymbol(parameters[0]))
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
                    IsInferenceBoundPromotion(inputs[0].ParameterType, receiverClr) || Conversion.ClassifyNonStructural(
                        receiver,
                        ClrNullability.GetParameterTypeSymbol(inputs[0])
                    )
                        .IsImplicit
                }
            ) &&
                OpenExtensionReceiverStandardShapeMayApply(conversion.ReturnType, parameterType)
        }
    )

    internal func CanAcceptExtensionReceiverForTypeArgumentDiagnostic(
        method MethodInfo,
        receiver TypeSymbol,
        explicitTypeArgs[]?Type,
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
        let acceptsClosedParameter = func (closedParam ParameterInfo, closedParamType Type, receiverClr Type) bool {
            if requiresIdentity {
                return ClrTypeUtilities.AreSame(closedParamType, receiverClr)
            }
            return ClassifyImplicit(closedParamType, receiverClr) != ImplicitConversionKind.None ||
                Conversion.ClassifyNonStructural(receiver, ClrNullability.GetParameterTypeSymbol(closedParam))
                .IsImplicit
        }
        for receiverClr in candidateClrTypes {
            if !parameterType.ContainsGenericParameters {
                if acceptsClosedParameter(parameters[0], parameterType, receiverClr) {
                    return true
                }
                continue
            }
            if explicitTypeArgs != nil && method.IsGenericMethodDefinition && method.GetGenericArguments()
                .Length == explicitTypeArgs
                .Length {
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
        let AddCandidate = func (clr Type?) {
            if clr != nil && !clr.ContainsGenericParameters && !candidates.Contains(clr) {
                candidates.Add(clr)
            }
        }
        let CollectFromUserInterface = func (userInterface InterfaceSymbol?) {
            if userInterface == nil {
                return
            }
            for candidate in userInterface.SelfAndAllBaseInterfaces() {
                for importedBase in candidate.BaseClrInterfaces {
                    AddCandidate(importedBase?.ClrType)
                }
            }
        }
        let CollectFromStruct = func (aggregate StructSymbol) {
            for current in aggregate.GetHierarchy() {
                for implemented in current.ImplementedClrInterfaces {
                    AddCandidate(implemented?.ClrType)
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
            AddCandidate(tp.ClrInterfaceConstraint?.ClrType)
            CollectFromUserInterface(tp.InterfaceConstraint)
            if tp.ClassConstraint is StructSymbol classStruct {
                CollectFromStruct(classStruct)
            } else if tp.ClassConstraint?.ClrType is {} classClr {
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
        let dependent = typeParameters.Where(
            (typeParameter Type) -> (argumentCount == nil && !MentionsGenericParameter(parameterType, typeParameter)) ||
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
            if !source.IsArray || source.GetArrayRank() != target.GetArrayRank() ||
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
        let tupleElements = tupleElementConversions && definition.FullName?.StartsWith(
            "System.ValueTuple`",
            StringComparison.Ordinal
        ) == true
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
            if carrier.IsGenericType && ClrTypeUtilities.AreSame(carrier.GetGenericTypeDefinition(), definition) &&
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
        let arguments = parameters.Select(
            (parameter Type) -> if bounds.TryGetValue(parameter, out var bound) && !bound.ContainsGenericParameters {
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
                    IsInferenceBoundPromotion(inputs[0].ParameterType, receiverClr) || Conversion.ClassifyNonStructural(
                        receiver,
                        ClrNullability.GetParameterTypeSymbol(inputs[0])
                    )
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
                    if entry.Value.IsGenericParameter && argumentDependent.Contains(entry.Key) &&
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
        if !UnifyForInference(parameterType, receiverClr, receiverBounds) || receiverBounds.Any(
            (entry KeyValuePair[Type, Type]) -> !argumentDependent.Contains(entry.Key) &&
                (!bounds.TryGetValue(entry.Key, out var argument) || !ClrTypeUtilities.AreSame(entry.Value, argument))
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
        let typeArguments = typeParameters.Select(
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
                (receiverTerms ?? List[(Type, Type)](){(receiverClr, parameterType)}).Select(
                    (term(Type, Type)) -> (term.Item1, term.Item2, true)
                )
                    .ToList(),
                argumentDependent,
                freeBounds
            )
        }
        return true
    }

    private func ArgumentDependentBoundsMaySatisfyConstraints(
        parameters[]Type,
        arguments[]Type,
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
            if !arguments[index].ContainsGenericParameters && pinnedParameters?.Contains(index) != true &&
                argumentDependent.Contains(parameter) &&
                (
                freeBounds?.ContainsKey(parameter) == true || receiverTerms.Any(
                    (term(Type, Type, bool)) ->
                    MentionsGenericParameter(term.Item1, parameter) || MentionsGenericParameter(term.Item2, parameter)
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
            constraintTerms.Where((term(Type, Type, bool)) -> !term.Item3).Select(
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
            let numericDomain = !strictTerms.Contains(key) && constraint.IsGenericParameter && parameters.Contains(
                constraint
            ) &&
                source.IsValueType &&
                NumericWideningLattice.WideningTargets(source.FullName).Any()
            if source.ContainsGenericParameters ||
                !constraint.ContainsGenericParameters ||
                (!constraint.IsGenericType && !numericDomain) ||
                choices.ContainsKey(key) {
                continue
            }
            let candidates = if numericDomain {
                GetReceiverInferenceCarriers(source).Where(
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
            let matches = candidates.Where(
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
            let validate = func (selected IReadOnlyDictionary[(Type, Type), Type]) bool {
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
            let exactBounds = upperBounds.Where(
                (bound Type) -> !bound.ContainsGenericParameters && !InferenceBoundMayRefine(bound)
            )
                .ToList()
            let requiresValue = (
                ExtensionReceiverParameterAttributes(parameters, possibleArguments, index) &
                GenericParameterAttributes.NotNullableValueTypeConstraint
            ) != 0
            let openClassBounds = List[Type]()
            let pendingConstraints = Queue[Type](
                parameter.GetGenericParameterConstraints().Concat(
                    upperBounds.Where((bound Type) -> bound.IsGenericParameter)
                )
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
                if !ExtensionReceiverParameterIsOpen(parameters, possibleArguments, i) || !inferred.TryGetValue(
                    parameters[i],
                    out var candidate
                ) ||
                    candidate.ContainsGenericParameters {
                    continue
                }
                let candidateArguments = cast[[]Type](possibleArguments.Clone())
                candidateArguments[i] = candidate
                let pinned = if pinnedParameters != nil {
                    HashSet[int32](pinnedParameters)
                } else {
                    HashSet[int32]()
                }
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
                let pinned = if pinnedParameters != nil {
                    HashSet[int32](pinnedParameters)
                } else {
                    HashSet[int32]()
                }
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

    private func ExtensionReceiverConstraintRoot(parents[]int32, index int32) int32 {
        var root = index
        while parents[root] != root {
            root = parents[root]
        }
        return root
    }

    private func ExtensionReceiverConstraintParameterParents(parameters[]Type, arguments[]Type)[]int32 {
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
        parameters[]Type,
        arguments[]Type,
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
            let other = if upper.IsArray {
                constraint
            } else {
                upper
            }
            return other.FullName is "System.Object" or "System.Array"
        }
        let Definition = func (type Type) Type {
            return if type.IsGenericType {
                type.GetGenericTypeDefinition()
            } else {
                type
            }
        }
        let Match = func (type Type, definition Type) Type? {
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
            return if type.IsGenericType {
                type.GetGenericTypeDefinition()
            } else {
                type
            }
        }
        let contextObject = ResolveObjectInSameContext(type) ?? typeof(object)
        let enumerable = contextObject.Assembly.GetType("System.Collections.Generic.IEnumerable`1")
        if enumerable == nil {
            return nil
        }
        // Reuse a same-context metadata slot for the array element equation.
        let element = enumerable.GetGenericArguments()[0]
        return if type.IsSZArray {
            element.MakeArrayType()
        } else {
            element.MakeArrayType(type.GetArrayRank())
        }
    }

    private func CreateExtensionReceiverRefinementQuery(
        parameters[]Type,
        arguments[]Type,
        receiverTerms IReadOnlyList[(Type, Type, bool)],
        choices IReadOnlyDictionary[(Type, Type), Type],
        refinements Dictionary[HashSet[(int32, Type, Type, Type, bool)], bool]
    ) Func[Type, []Type, IReadOnlyList[(Type, Type, bool)], bool] {
        return func (owner Type, prototypeSlots[]Type, terms IReadOnlyList[(Type, Type, bool)]) bool {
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
                (i int32) -> parameters[i] == owner || terms.Any(
                    (term(Type, Type, bool)) -> MentionsGenericParameter(term.Item2, parameters[i])
                )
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
            if choices.Values.All((selected Type) -> !selected.ContainsGenericParameters) && terms.All(
                (term(Type, Type, bool)) -> !term.Item2.ContainsGenericParameters
            ) &&
                component.All(
                (i int32) -> parameters[i] == arguments[i] && parameters[i].GetGenericParameterConstraints().All(
                    (constraint Type) -> !constraint.ContainsGenericParameters || constraint.IsGenericParameter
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
                        slotAttributes && candidate.GetGenericParameterConstraints().All(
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
            let projectedTerms = terms.Select(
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
                    let contract = if bound.ContainsGenericParameters {
                        bound
                    } else {
                        other
                    }
                    let family = if bound.ContainsGenericParameters {
                        other
                    } else {
                        bound
                    }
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
                    let family = if bound.IsInterface {
                        other
                    } else {
                        bound
                    }
                    let contract = if bound.IsInterface {
                        bound
                    } else {
                        other
                    }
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
                if !bound.IsGenericType || !other.IsGenericType || !ClrTypeUtilities.IsDelegateType(bound) ||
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
            let cacheable = refine == nil && terms.All(
                (term(Type, Type, bool)) -> !term.Item2.ContainsGenericParameters
            )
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
        parameters[]Type,
        arguments[]Type,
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
        if source.IsArray && target.IsArray && source.GetArrayRank() == target.GetArrayRank() &&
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
        let tupleElements = tupleElementConversions && !exact && definition.FullName?.StartsWith(
            "System.ValueTuple`",
            StringComparison.Ordinal
        ) == true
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

    private func SubstituteExtensionReceiverTerm(type Type, parameters[]Type, arguments[]Type) Type {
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
        parameters[]Type,
        arguments[]Type,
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
        parameters[]Type,
        arguments[]Type,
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
                    if source.IsValueType && index >= fixedLowerCount && !upper.Any(
                        (bound Type) -> ClrTypeUtilities.AreSame(bound, source)
                    ) {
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
        parameters[]Type,
        arguments[]Type,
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
        parameters[]Type,
        arguments[]Type,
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
                parameter.GetGenericParameterConstraints().Concat(
                    upperBounds.Where((bound Type) -> bound.IsGenericParameter)
                )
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
            if requiresValue && lowerBounds.Any(
                (lower Type) -> !lower.IsValueType || NullableLifting.IsValueTypeNullableClr(lower)
            ) {
                return false
            }
            for var lowerIndex = 0; lowerIndex < lowerBounds.Count; lowerIndex++ {
                let lower = lowerBounds[lowerIndex]
                if lowerIndex >= fixedLowerCount && lower.IsGenericType && lower.FullName?.StartsWith(
                    "System.ValueTuple`",
                    StringComparison.Ordinal
                ) == true {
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
                        !OpenExtensionReceiverStandardShapeMayApply(lower, upper) && !GetReceiverInferenceCarriers(
                            lower
                        ).Any(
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
                upperBounds.Where(
                    (upper Type) -> !upper.ContainsGenericParameters || upper.IsInterface || upper.IsArray
                )
                    .ToList(),
                refinements,
                refine
            ) {
                return false
            }
            let exact = closed.FirstOrDefault(
                (upper Type) -> !InferenceBoundMayRefine(upper) || lowerBounds.Any(
                    (lower Type) -> ClrTypeUtilities.AreSame(lower, upper)
                )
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
                    if !lowerCompatible || closed.Any(
                        (upper Type) -> !IsExtensionReceiverBoundPromotion(upper, candidate)
                    ) {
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
                let finitePromotionDomain = (requiresValue || requiresConstructor) && lowerBounds.Any(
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
            if !ExtensionReceiverParameterIsOpen(parameters, arguments, i) || !inferred.TryGetValue(
                parameters[i],
                out var candidate
            ) ||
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
        parameters[]Type,
        arguments[]Type,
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
                let possible = component.Select((i int32) -> ResolveExtensionReceiverEquations(arguments[i], equations))
                    .ToArray()
                let terms = receiverTerms.Select(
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

    private func ConnectExtensionReceiverTermParameters(source Type, target Type, parameters[]Type, parents[]int32) {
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
        if source.HasElementType && target.HasElementType && source.GetElementType() is {} sourceElement &&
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
        parameters[]Type,
        index int32,
        upperBounds IReadOnlyList[Type],
        slots[]Type,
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
                                positions[position].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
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
        slots[]Type,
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
            let value = if parameter == source {
                target
            } else {
                source
            }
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
        if !source.IsGenericType || !target.IsGenericType || !ClrTypeUtilities.AreSame(
            source.GetGenericTypeDefinition(),
            target.GetGenericTypeDefinition()
        ) {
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

    private func NormalizeExtensionReceiverArguments(parameters[]Type, arguments[]Type)[]Type {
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

    private func ExtensionReceiverParameterIsOpen(parameters[]Type, arguments[]Type, index int32) bool ->
    arguments[index] == parameters[index]

    private func ExtensionReceiverParameterAttributes(
        parameters[]Type,
        arguments[]Type,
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
        parameters[]Type,
        arguments[]Type,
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
        typeArguments[]Type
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
        return if closedReceiver.ContainsGenericParameters {
            receiverClr is {} source && OpenExtensionReceiverStandardShapeMayApply(source, closedReceiver)
        } else {
            (
                ClassifyImplicit(closedReceiver, receiverClr) != ImplicitConversionKind.None ||
                    Conversion.ClassifyNonStructural(receiver, ClrNullability.GetParameterTypeSymbol(parameter))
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
        for name in NumericWideningLattice.WideningTargets(type.FullName).OrderBy(
            (name string) -> name,
            StringComparer.Ordinal
        ) {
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

    private func IsFuncOrActionDelegateSymbol(type TypeSymbol) bool {
        if type is FunctionTypeSymbol {
            return true
        }
        if type.ClrType is not{} clr {
            return false
        }
        let def = if clr.IsGenericType && !clr.IsGenericTypeDefinition {
            clr.GetGenericTypeDefinition()
        } else {
            clr
        }
        return def.Namespace == "System" &&
            (
            def.Name == "Action" || def.Name.StartsWith("Action`", StringComparison.Ordinal) || def.Name.StartsWith(
                "Func`",
                StringComparison.Ordinal
            )
        )
    }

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

    private func GetSymbolicGenericTypeArguments(sym TypeSymbol, clr Type) ImmutableArray[TypeSymbol] {
        if sym is ImportedTypeSymbol imp && !imp.TypeArguments.IsDefaultOrEmpty {
            return imp.TypeArguments
        }
        let clrArgs = clr.GetGenericArguments()
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
        for arg in clrArgs {
            builder.Add(TypeSymbol.FromClrTypeWithoutNullability(arg, NullabilityFreeReason.IdentityComparison))
        }
        return builder.MoveToImmutable()
    }

    private func AreSameOpenDelegateVarianceCompatible(source TypeSymbol, target TypeSymbol) bool {
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) {
            return true
        }
        if source is DelegateTypeSymbol || target is DelegateTypeSymbol {
            return Conversion.IsVarianceArgumentCompatible(source, target, allowPlatformNilCheck: true)
        }
        if source.ClrType is not{} srcClr ||
            target.ClrType is not{} dstClr ||
            !srcClr.IsGenericType ||
            !dstClr.IsGenericType {
            return false
        }
        let srcOpen = srcClr.GetGenericTypeDefinition()
        let dstOpen = dstClr.GetGenericTypeDefinition()
        if !ClrTypeUtilities.AreSame(srcOpen, dstOpen) {
            return false
        }
        let openParams = dstOpen.GetGenericArguments()
        let srcArgs = GetSymbolicGenericTypeArguments(source, srcClr)
        let dstArgs = GetSymbolicGenericTypeArguments(target, dstClr)
        if srcArgs.Length != openParams.Length || dstArgs.Length != openParams.Length {
            return false
        }
        for var k = 0; k < openParams.Length; k++ {
            let variance = openParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            let slotOk = switch variance {
                case GenericParameterAttributes.Covariant: IsRuntimeReferenceVarianceCompatible(srcArgs[k], dstArgs[k])
                case GenericParameterAttributes.Contravariant: IsRuntimeReferenceVarianceCompatible(
                    dstArgs[k],
                    srcArgs[k]
                )
                default: TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(srcArgs[k], dstArgs[k])
            }
            if !slotOk {
                return false
            }
        }
        return true
    }

    private func DoesDelegateSatisfyConcreteDelegateConstraint(
        boundSym TypeSymbol,
        knownDelegateType TypeSymbol?,
        deferredLambdaParameterCount int32,
        deferredLambdaExplicitParameterTypes ImmutableArray[TypeSymbol?],
        resolveDeferredNaturalDelegateType(() -> TypeSymbol?)?,
        hasNonNoneLambdaParameterRefKinds bool = false
    ) bool {
        if boundSym.ClrType is {} boundClr &&
            (
            ClrTypeUtilities.AreSame(boundClr, typeof(Delegate)) || ClrTypeUtilities.AreSame(
                boundClr,
                typeof(MulticastDelegate)
            )
        ) {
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
            if !IsFuncOrActionDelegateSymbol(boundSym) || !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(
                boundSym,
                out var boundFn
            ) ||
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
            if !IsFuncOrActionDelegateSymbol(boundSym) || !MemberLookup.TryGetDelegateFunctionTypeFromSymbol(
                boundSym,
                out var boundFn
            ) ||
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
                for var k = 0; k < deferredLambdaExplicitParameterTypes.Length &&
                    k < boundFn.ParameterTypes.Length; k++ {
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
                                ClrTypeUtilities.IsDelegateType(stripped.ClrType) {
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
                            if stripped.ClrType is not{} boundClr {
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

    internal func CanBindSingleParamsNormalForm(
        openMethod MethodInfo,
        paramsParameter ParameterInfo,
        argClr Type?,
        explicitMethodTypeArguments[]?Type = nil
    ) bool {
        if argClr == nil {
            return true
        }
        var effectiveParamsType = paramsParameter.ParameterType
        if explicitMethodTypeArguments is {} explicitArgs &&
            explicitArgs.Length > 0 &&
            openMethod.IsGenericMethodDefinition {
            try {
                let genericParams = openMethod.GetGenericArguments()
                if genericParams.Length == explicitArgs.Length {
                    let bounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
                    for var g = 0; g < genericParams.Length; g++ {
                        bounds[genericParams[g]] = explicitArgs[g]
                    }
                    if TryCloseInferredType(effectiveParamsType, bounds, out var closedParams) && closedParams != nil {
                        effectiveParamsType = closedParams
                    }
                }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) { }
        }
        if !effectiveParamsType.ContainsGenericParameters {
            return ClassifyImplicit(effectiveParamsType, argClr) != ImplicitConversionKind.None
        }
        if !argClr.IsArray || !argClr.IsSZArray {
            return false
        }
        var p = effectiveParamsType
        var a = argClr
        while p.IsArray {
            if !a.IsArray || p.GetArrayRank() != a.GetArrayRank() || p.IsSZArray != a.IsSZArray {
                return false
            }
            p = p.GetElementType()!!
            a = a.GetElementType()!!
        }
        if p.IsGenericParameter {
            return true
        }
        if ClrTypeUtilities.SafeIsValueType(a) && p.IsInterface {
            return false
        }
        if p.IsGenericType {
            try {
                let openDef = p.GetGenericTypeDefinition()
                return MatchesPartialOpenClrConstraint(
                    a,
                    openDef,
                    openDef.GetGenericArguments(),
                    p.GetGenericArguments()
                )
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                return false
            }
        }
        return ClassifyImplicit(p, a) != ImplicitConversionKind.None
    }

    func TryInferDeferredLambdaParameterTypes(
        method MethodInfo?,
        argTypes IReadOnlyList[Type?]?,
        lambdaParameterIndices IReadOnlyList[int32]?,
        expectedArities IReadOnlyList[int32]?,
        @NotNullWhen(true) out closedLambdaParameterTypes Dictionary[int32, []Type]?,
        out inferredBounds Dictionary[Type, Type]?,
        symbolicMethodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        explicitMethodTypeArguments[]?Type = nil,
        expandedParamsArgTypes IReadOnlyList[Type]? = nil
    ) bool {
        closedLambdaParameterTypes = nil
        inferredBounds = nil
        if method == nil || argTypes == nil || lambdaParameterIndices == nil || expectedArities == nil {
            return false
        }
        var openMethod MethodInfo
        var parameters[]ParameterInfo
        try {
            openMethod = if method.IsGenericMethodDefinition {
                method
            } else {
                (
                    if method.IsGenericMethod {
                        method.GetGenericMethodDefinition()
                    } else {
                        method
                    }
                )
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
                parameters[paramsIndex].ParameterType.IsArray &&
                parameters[paramsIndex].ParameterType.GetElementType() != nil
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
                        RefCapabilities.GetParameterRefKind(parameters[i]) != RefKind.In {
                        ClrInferenceBoundKind.Exact
                    } else {
                        ClrInferenceBoundKind.Lower
                    }
                    let targetParamType = if i == paramsIndex &&
                        IsParamsArrayParameter(parameters[i]) &&
                        parameters[i].ParameterType.IsArray &&
                        !CanBindSingleParamsNormalForm(openMethod, parameters[i], arg) &&
                        parameters[i].ParameterType.GetElementType() is {} singleParamsElem {
                        singleParamsElem
                    } else {
                        parameters[i].ParameterType
                    }
                    if !UnifyForInference(targetParamType, arg, bounds, initialBoundKind, collectedBounds) {
                        return false
                    }
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    return false
                }
            }
            if hasParamsElem && expandedParamsArgTypes != nil {
                let paramsElemType = parameters[paramsIndex].ParameterType.GetElementType()!!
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
                        delegateType.IsArray &&
                        delegateType.GetElementType() is {} paramsDelegateElem {
                        delegateType = paramsDelegateElem
                    }
                    if delegateType.IsGenericType && !delegateType.IsGenericTypeDefinition && string.Equals(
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
            var symbolicBuilder[]?TypeSymbol? = nil
            for var g = 0; g < genericParams.Length; g++ {
                if refinableReturnParams != nil && refinableReturnParams.Contains(
                    genericParams[g].GenericParameterPosition
                ) &&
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
            var invokeParams[]ParameterInfo
            try {
                var delegateType = ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex])
                if IsParamsArrayParameter(parameters[paramIndex]) &&
                    delegateType.IsArray &&
                    delegateType.GetElementType() is {} paramsDelegateElem {
                    delegateType = paramsDelegateElem
                }
                // Issue #2375: mirror UnifyForInference's #2142 unwrap — a
                // deferred lambda slot whose delegate parameter is
                // `Expression<TDelegate>` (e.g. `HasOne<TRelated>(Expression<Func<TEntity, TRelated>>)`)
                // has no `Invoke` method of its own; unwrap to `TDelegate`
                // first so this closes the lambda's parameter types instead
                // of unconditionally bailing out for every expression-tree
                // deferred lambda parameter.
                if delegateType.IsGenericType && !delegateType.IsGenericTypeDefinition && string.Equals(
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
        } catch (ex Exception) when IsMetadataLoadFailure(ex) { }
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
            flags[i] = typeArgument != nil && !TypeSymbol.ContainsSameCompilationUserType(typeArgument) &&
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
        @NotNullWhen(true) out mapping[]?int32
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
        openMethod MethodInfo?,
        argCount int32,
        argumentNames IReadOnlyList[string?]?,
        isExpanded bool,
        @NotNullWhen(true) out mapping[]?int32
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
        typeArgs[]?Type,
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
        var typeParams[]Type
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
            var typeConstraints[]Type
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
        typeArgs[]?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        out failedIndex int32,
        out failedConstraint Type?
    ) bool {
        failedIndex = -1
        failedConstraint = nil
        if openDefinition == nil || typeArgs == nil {
            return true
        }
        var typeParams[]Type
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
        var siblings[]Type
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
        var typeConstraints[]Type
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
        object.ReferenceEquals(source, DefaultLiteralArgumentType) || object.ReferenceEquals(source, NeverArgumentType)
    ) &&
        target.IsByRef &&
        parameter.IsIn &&
        !parameter.IsOut {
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
                    return current.ClrType is {IsClass: true, IsValueType: false}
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
            let unwrappedClass = if parameter.ClassConstraint is {} cc && cc.TryGetStatedNullableUnderlying(
                out var nullableClassUnderlying
            ) {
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
        if bound == nil ||
            bound is TypeParameterSymbol ||
            !CanCompareCandidateSymbolOnClrType(bound, constraint) ||
            bound.ClrType is not Type boundClr {
            return false
        }
        try {
            return ClrTypeUtilities.IsAssignableByName(constraint, boundClr)
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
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
            let unwrappedClass = if parameter.ClassConstraint is {} cc && cc.TryGetStatedNullableUnderlying(
                out var nullableClassUnderlying
            ) {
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
        if string.Equals(signature.Return.FullName, "System.Void", StringComparison.Ordinal) && !string.Equals(
            delegateReturn.FullName,
            "System.Void",
            StringComparison.Ordinal
        ) &&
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
        if string.Equals(methodReturn.FullName, "System.Void", StringComparison.Ordinal) && !string.Equals(
            delegateReturn.FullName,
            "System.Void",
            StringComparison.Ordinal
        ) &&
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
        if !source.IsArray || source.GetArrayRank() != 1 ||
            !target.IsInterface ||
            !target.IsGenericType ||
            target.IsGenericTypeDefinition {
            return false
        }
        var definition Type
        var targetArguments[]Type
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
            if implemented.IsGenericType && string.Equals(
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
        var targetArguments[]Type
        var parameters[]Type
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
            var candidateArguments[]Type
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

    private func AreVarianceCompatibleArguments(parameters[]Type, sourceArguments[]Type, targetArguments[]Type) bool {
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
        if targetReturn.IsValueType || sourceReturn.IsValueType || string.Equals(
            targetReturn.FullName,
            "System.Void",
            StringComparison.Ordinal
        ) ||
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
    private func IsDelegateReturnNumericWidening(target Type, source Type) bool {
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
        // The source's return type must implicitly widen to the target's return
        // type per the lossless numeric-widening lattice (directional only).
        if !IsNumericWidening(sourceReturn, targetReturn) {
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
            default {
                let _ = 0
            }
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
        if string.Equals(targetReturn.FullName, "System.Void", StringComparison.Ordinal) || string.Equals(
            sourceReturn.FullName,
            "System.Void",
            StringComparison.Ordinal
        ) {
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
                if rawCandidate is MethodInfo gmi && gmi.IsGenericMethodDefinition && gmi.GetGenericArguments()
                    .Length == explicitTypeArgs
                    .Count {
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
                                ex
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
                    var groupCleared[]?Type? = nil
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
                        let MapNamedMethodGroup = func (parameterIndex int32, delegateParameters IReadOnlyList[Type])(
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
                var typeArgs[]?Type = nil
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
                    !TryRecoverErasedTypeArguments(mi, symbolicTypeArgs, projectTypeArgument, out typeArgs) {
                    if SelectMissingConstraintBox(
                        mi,
                        rawParameters,
                        ignoredTrailingParameters,
                        argTypes,
                        expanded: false,
                        missingArgHierarchy
                    ) is {} failedNormalInferBox {
                        RecordMissingArgHierarchyFromTypes(argTypes, explicitTypeArgs, failedNormalInferBox)
                    }
                    return
                }
                if typeArgs == nil {
                    if SelectMissingConstraintBox(
                        mi,
                        rawParameters,
                        ignoredTrailingParameters,
                        argTypes,
                        expanded: false,
                        missingArgHierarchy
                    ) is {} nullNormalInferBox {
                        RecordMissingArgHierarchyFromTypes(argTypes, explicitTypeArgs, nullNormalInferBox)
                    }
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
                        RejectConstraintFailureOrThrowCompilerInvariant(mi, typeArgs, recoveredSymbols, ex)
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
            var mapping[]?int32 = nil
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
                let paramIndex = if mapping != nil {
                    mapping[i]
                } else {
                    i
                }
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
                if symbolicArgumentConversionClassifier?(
                    i,
                    paramTypes[i],
                    parameters[paramIndex],
                    resolvedTypeArgSymbols
                ) is {} symbolicConversion {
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
                            ok = false
                            break
                        }
                        conv = ImplicitConversionKind.ContainerNullabilityMismatch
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
                if conv != ImplicitConversionKind.None &&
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
                        !paramTypes[i].IsByRef || RefCapabilities.GetParameterRefKind(
                            parameters[paramIndex]
                        ) == RefKind.In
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
                        !paramTypes[i].IsByRef || RefCapabilities.GetParameterRefKind(
                            parameters[paramIndex]
                        ) == RefKind.In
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
                    } else {
                        if missingArgHierarchy != nil &&
                            argTypes[i] is {} failedArgType &&
                            HasHierarchyLoadFailure(failedArgType) {
                            missingArgHierarchy.Record(failedArgType)
                        }
                        ok = false
                        break
                    }
                }
                if conv != ImplicitConversionKind.None {
                    let delegateFit = delegateArgumentCheck?(i, paramTypes[i])
                    if delegateFit == ImplicitConversionKind.None &&
                        !IsErasedGenericParameterSlot(rawCandidate, paramIndex, explicitTypeArgIsGenuine) {
                        ok = false
                        break
                    }
                    if delegateFit == ImplicitConversionKind.DelegateRefKindMismatch {
                        conv = ImplicitConversionKind.DelegateRefKindMismatch
                    }
                }
                conversions[i] = conv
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
            declaredParameter.GetElementType() is {} elementType {
            declaredParameter = elementType
        }
        declaredParameter = PeelByRef(declaredParameter) ?? declaredParameter
        if declaredParameter != nil &&
            declaredParameter.IsGenericParameter == true &&
            declaredParameter.DeclaringMethod != nil {
            let position = declaredParameter.GenericParameterPosition
            if uint32(position) < uint32(resolvedTypeArgSymbols.Length) &&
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
        var candidate = rawCandidate
        var paramTypeRewrite((Type) -> Type)? = nil
        var resolvedTypeArgSymbols = default(ImmutableArray[TypeSymbol?])
        // Issue #506 follow-up: close open generic candidates before applicability
        // classification. Explicit type arguments win; otherwise infer from the
        // supplied positional/named args (trailing positionals beyond the params
        // index unify against T).
        if explicitTypeArgs != nil {
            if rawCandidate is MethodInfo gmi && gmi.IsGenericMethodDefinition && gmi.GetGenericArguments()
                .Length == explicitTypeArgs
                .Count {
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
                            ex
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
            var typeArgs[]?Type = nil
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
                !TryRecoverErasedTypeArguments(mi, symbolicTypeArgs, projectTypeArgument, out typeArgs) {
                let rawFailedExpandedParams = rawCandidate.GetParameters()
                let rawFailedExpandedIgnored = Math.Clamp(
                    trailingParameterCountToIgnore?(rawCandidate) ?? 0,
                    0,
                    rawFailedExpandedParams.Length
                )
                if SelectMissingConstraintBox(
                    mi,
                    rawFailedExpandedParams,
                    rawFailedExpandedIgnored,
                    argTypes,
                    expanded: true,
                    missingArgHierarchy
                ) is {} failedExpandedInferBox {
                    RecordMissingArgHierarchyFromTypes(argTypes, explicitTypeArgs, failedExpandedInferBox)
                }
                return
            }
            if typeArgs == nil {
                let rawNullExpandedParams = rawCandidate.GetParameters()
                let rawNullExpandedIgnored = Math.Clamp(
                    trailingParameterCountToIgnore?(rawCandidate) ?? 0,
                    0,
                    rawNullExpandedParams.Length
                )
                if SelectMissingConstraintBox(
                    mi,
                    rawNullExpandedParams,
                    rawNullExpandedIgnored,
                    argTypes,
                    expanded: true,
                    missingArgHierarchy
                ) is {} nullExpandedInferBox {
                    RecordMissingArgHierarchyFromTypes(argTypes, explicitTypeArgs, nullExpandedInferBox)
                }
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
                    RejectConstraintFailureOrThrowCompilerInvariant(mi, typeArgs, recoveredSymbols, ex)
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
        var parameters = candidate.GetParameters()
        let ignoredTrailingParameters = Math.Clamp(
            trailingParameterCountToIgnore?(candidate) ?? 0,
            0,
            parameters.Length
        )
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
        let elementType Type? = parameters[paramsIndex].ParameterType.GetElementType()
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
                mapping[i] = if i < paramsIndex {
                    i
                } else {
                    paramsIndex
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
            if symbolicArgumentConversionClassifier?(
                i,
                target,
                parameters[slot],
                resolvedTypeArgSymbols
            ) is {} symbolicConversion {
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
                        return
                    }
                    conv = ImplicitConversionKind.ContainerNullabilityMismatch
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
            if conv != ImplicitConversionKind.None &&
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
                } else {
                    if missingArgHierarchy != nil &&
                        argTypes[i] is {} failedExpandedArgType &&
                        HasHierarchyLoadFailure(failedExpandedArgType) {
                        missingArgHierarchy.Record(failedExpandedArgType)
                    }
                    return
                }
            }
            if conv != ImplicitConversionKind.None {
                let delegateFit = delegateArgumentCheck?(i, target)
                if delegateFit == ImplicitConversionKind.None &&
                    !IsErasedGenericParameterSlot(rawCandidate, slot, explicitTypeArgIsGenuine) {
                    return
                }
                if delegateFit == ImplicitConversionKind.DelegateRefKindMismatch {
                    conv = ImplicitConversionKind.DelegateRefKindMismatch
                }
            }
            conversions[i] = conv
        }
        // When all arguments are purely positional, drop the mapping so the
        // existing ExpandParamsArguments fast path remains the canonical
        // post-resolution lowering (matches the prior signature).
        let storedMapping = if hasNamed {
            mapping
        } else {
            default([]?int32)
        }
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
        @NotNullWhen(true) out typeArgs[]?Type,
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
        let elementType Type? = parameters[paramsIndex].ParameterType.GetElementType()
        if elementType == nil {
            return false
        }
        let names = argumentNames ?? Array.Empty[string?]()
        let hasNamed = HasAnyNamedArgument(names)
        let typeParams = openMethod.GetGenericArguments()
        let bounds = Dictionary[Type, Type](GenericParameterIdentityComparer.Instance)
        let collectedBounds = ClrInferenceBounds()
        var mapping[]?int32 = nil
        if hasNamed && !TryBuildNamedArgumentMapping(parameters, argTypes.Count, names, isExpanded: true, out mapping) {
            return false
        }
        let TryGetTargetType = func (argumentIndex int32, @NotNullWhen(true) out targetType Type?) bool {
            let parameterIndex = mapping?[argumentIndex] ??
                (
                if argumentIndex < paramsIndex {
                    argumentIndex
                } else {
                    paramsIndex
                }
            )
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
        parameters[]ParameterInfo,
        call CallExpressionSyntax,
        offset int32,
        @NotNullWhen(true) out mapping[]?int32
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
        parameters[]ParameterInfo,
        argCount int32,
        argumentNames IReadOnlyList[string?],
        @NotNullWhen(true) out mapping[]?int32
    ) bool -> TryBuildNamedArgumentMapping(parameters, argCount, argumentNames, isExpanded: false, out mapping)

    private func TryBuildNamedArgumentMapping(
        parameters[]ParameterInfo,
        argCount int32,
        argumentNames IReadOnlyList[string?],
        isExpanded bool,
        @NotNullWhen(true) out mapping[]?int32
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
                (
                    if paramsIndex >= 0 && i >= paramsIndex {
                        paramsIndex
                    } else {
                        i
                    }
                )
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
        parameters[]ParameterInfo
    ) bool -> parameterName != nil &&
        OverloadResolver.ClrParameterNameMatches(
        parameterName,
        argumentName,
        parameters.Select((parameter ParameterInfo) -> parameter.Name ?? string.Empty)
    )

    /// Issue #343: returns the index of the parameter whose name matches
    /// [`name`](paramref) (ordinal comparison), or -1 when no parameter
    /// has that name.
    private func FindParameterIndex(parameters[]ParameterInfo, name string) int32 {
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
        @NotNullWhen(true) out orderedArgTypes[]?Type?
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
            ordered[i] = if filled[i] {
                perParam[i]
            } else {
                parameters[i].ParameterType
            }
        }
        orderedArgTypes = ordered
        return true
    }

    /// Issue #343: packages a per-source-index → parameter-position mapping
    /// into an (cref:ImmutableArray{Int32}) for the resolution result.
    /// Returns the default array when no named arguments were supplied.
    private func BuildMappingArray(mapping[]?int32, argumentNames IReadOnlyList[string?]?) ImmutableArray[int32] {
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
    private func TrailingParametersOptional(parameters[]ParameterInfo, suppliedCount int32) bool {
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
        trailingParameterCountToIgnore((MethodBase) -> int32)?
    ) Result[T] {
        let ignoredTrailingParameterCounts = Dictionary[MethodBase, int32]()
        let IgnoredTrailingParameterCount = func (method T) int32 {
            if !ignoredTrailingParameterCounts.TryGetValue(method, out var count) {
                count = NormalizeIgnoredTrailingParameterCount(method, trailingParameterCountToIgnore?(method) ?? 0)
                ignoredTrailingParameterCounts.Add(method, count)
            }
            return count
        }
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
                if IsAtLeastAsGoodAs(other.Conversions, other.ParamTypes, c.Conversions, c.ParamTypes, argTypes) {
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
        var pool = if nonDominated.Count > 0 {
            nonDominated
        } else {
            applicable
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
                        IgnoredTrailingParameterCount(other.Method)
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
        // `Assert.Equal(string, string)` overload for two string arguments.
        if pool.Count > 1 {
            let nonGeneric = List[
                (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ]()
            for candidate in pool {
                if !IsGenericMethod(candidate.Method) {
                    nonGeneric.Add(candidate)
                }
            }
            if nonGeneric.Count >= 1 && nonGeneric.Count < pool.Count {
                pool = nonGeneric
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
        if pool.Count > 1 {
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
        if pool.Count > 1 {
            let mostConstrained = pool.Where(
                (
                    w(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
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
                        CompareConstraintSpecificity(w.Method, o.Method) >= 0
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
                        candidate.ParamTypes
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
        let ambiguous = pool.Select(
            (
                c(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
            ) -> c.Method
        )
            .ToImmutableArray()
        return Result[T].AmbiguousResult(ambiguous)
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
        aParamTypes[]?Type,
        b MethodBase?,
        bParamTypes[]?Type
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
        let aParameters = a.GetParameters()
        let bParameters = b.GetParameters()
        if aParameters.Length != bParameters.Length {
            return false
        }
        for var i = 0; i < aParameters.Length; i++ {
            if !ClrTypeUtilities.IsSameAsCore(aParameters[i].ParameterType, bParameters[i].ParameterType, a, b) {
                return false
            }
        }
        return true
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
        mapping[]?int32,
        argIndex int32
    ) TaskLambdaDelegateShape {
        let paramIndex = if mapping != nil && argIndex < mapping.Length {
            mapping[argIndex]
        } else {
            argIndex
        }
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
        var parameters[]ParameterInfo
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
        return string.Equals(name, "Task", StringComparison.Ordinal) || string.Equals(
            name,
            "Task`1",
            StringComparison.Ordinal
        ) ||
            string.Equals(name, "ValueTask", StringComparison.Ordinal) || string.Equals(
            name,
            "ValueTask`1",
            StringComparison.Ordinal
        )
    }

    private func IsGenericMethod(method MethodBase) bool -> method is MethodInfo mi && mi.IsGenericMethod

    /// Issue #530: when multiple surviving candidates have the same parameter
    /// types but different declaring types (e.g. `Task<T>.GetAwaiter()`
    /// hiding `Task.GetAwaiter()`), keep only those declared on the
    /// most-derived type. This mirrors C#'s method-hiding semantics: a derived
    /// class method with the same signature as a base class method hides it.
    private func FilterToMostDerivedDeclaringType[T](
        pool List[(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)]
    ) List[(Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)] {
        let result = List[
            (Method T, Conversions[]ImplicitConversionKind, ParamTypes[]Type, Mapping[]?int32, IsExpanded bool)
        ](pool.Count)
        for candidate in pool {
            let declaringType Type? = (candidate.Method as MethodBase)?.DeclaringType
            if declaringType == nil {
                result.Add(candidate)
                continue
            }
            // Check if any other candidate in the pool is declared on a
            // more-derived type (i.e., a type that inherits from this one).
            var isHidden = false
            for other in pool {
                if object.ReferenceEquals(candidate.Method as MethodBase, other.Method as MethodBase) {
                    continue
                }
                let otherDeclaring Type? = (other.Method as MethodBase)?.DeclaringType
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
        a[]ImplicitConversionKind,
        paramsA[]Type,
        b[]ImplicitConversionKind,
        paramsB[]Type,
        sources IReadOnlyList[Type?]
    ) bool {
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
            let cmp = CompareConversions(a[i], paramsA[i], b[i], paramsB[i], sources[i])
            if cmp > 0 {
                return false
            }
            if cmp < 0 {
                hasStrictlyBetter = true
            }
        }
        return hasStrictlyBetter
    }

    private func IsBetterOmittedByRefPassingMode(
        candidateMethod MethodBase,
        candidateConversions[]ImplicitConversionKind,
        candidateParams[]Type,
        candidateMapping[]?int32,
        otherMethod MethodBase,
        otherConversions[]ImplicitConversionKind,
        otherParams[]Type,
        otherMapping[]?int32,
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
            if (source != nil && source.IsByRef) || object.ReferenceEquals(source, SymbolicByRefArgumentType) ||
                object.ReferenceEquals(source, InlineOutVarArgumentType) {
                continue
            }
            let candidateSlot = if candidateMapping != nil && i < candidateMapping.Length {
                candidateMapping[i]
            } else {
                i
            }
            let otherSlot = if otherMapping != nil && i < otherMapping.Length {
                otherMapping[i]
            } else {
                i
            }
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

    private func GetOmittedByRefPassingModeRank(
        parameter ParameterInfo
    ) int32 -> switch RefCapabilities.GetParameterRefKind(parameter) {
        case RefKind.None: 0
        case RefKind.In: 1
        default: 2
    }

    internal func CompareConversions(
        ka ImplicitConversionKind,
        paramA Type,
        kb ImplicitConversionKind,
        paramB Type,
        source Type?
    ) int32 {
        if ka == ImplicitConversionKind.DelegateRefKindMismatch ||
            kb == ImplicitConversionKind.DelegateRefKindMismatch ||
            ka == ImplicitConversionKind.ContainerNullabilityMismatch ||
            kb == ImplicitConversionKind.ContainerNullabilityMismatch ||
            ka == ImplicitConversionKind.UserDefinedConversionNullabilityMismatch ||
            kb == ImplicitConversionKind.UserDefinedConversionNullabilityMismatch {
            return (int32(ka)).CompareTo(int32(kb))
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
        // Issue #1150: when two candidates both convert a delegate argument by
        // numeric return-type widening, prefer the one whose delegate return is
        // the "better conversion target" for the source's return type — so a
        // uint32 selector prefers Func<T,long> over Func<T,double>/decimal,
        // mirroring C#'s preference of the closest integral target.
        if ka == ImplicitConversionKind.DelegateReturnNumericWidening {
            // A null source has no delegate return type to compare against, so
            // this tiebreak yields no preference -- the same `return 0` the
            // TryGetDelegateSignature failures below already produce.
            if source != nil && ClrLoadContext.TryGetDelegateSignature(paramA, out _, out var retA) &&
                ClrLoadContext.TryGetDelegateSignature(paramB, out _, out var retB) &&
                ClrLoadContext.TryGetDelegateSignature(source, out _, out var retSource) &&
                retA != nil &&
                retB != nil &&
                retSource != nil {
                return CompareNumericTargets(retA, retB, retSource)
            }
            return 0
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

    private func IsSystemObject(type Type) bool {
        let peeled Type? = PeelByRef(type)
        return peeled != nil && string.Equals(peeled.FullName, "System.Object", StringComparison.Ordinal)
    }

    private func PeelByRef(type Type?) Type? {
        return if type != nil && type.IsByRef == true {
            type.GetElementType()
        } else {
            type
        }
    }

    private func IsAtLeastAsSpecific(
        a MethodBase,
        b MethodBase,
        trailingParametersToIgnoreFromA int32,
        trailingParametersToIgnoreFromB int32
    ) bool {
        var a = a
        var b = b
        // Compare generic definitions rather than their inferred closed forms.
        // Closing can erase the distinction that makes one overload more
        // specific, e.g. Enumerable.Min<T>(..., Func<T, int>) versus
        // Min<T, TResult>(..., Func<T, TResult>) after TResult infers as int.
        if a is MethodInfo{IsGenericMethod: true} aGeneric {
            a = aGeneric.GetGenericMethodDefinition()
        }
        if b is MethodInfo{IsGenericMethod: true} bGeneric {
            b = bGeneric.GetGenericMethodDefinition()
        }
        var pa = a.GetParameters()
        var pb = b.GetParameters()
        if trailingParametersToIgnoreFromA > 0 {
            pa = pa[.. ^trailingParametersToIgnoreFromA]
        }
        if trailingParametersToIgnoreFromB > 0 {
            pb = pb[.. ^trailingParametersToIgnoreFromB]
        }
        // Issue #327/#321: optional-parameter omission can leave two applicable
        // candidates with different parameter counts. Compare only the shared
        // leading positions (the supplied arguments live there); trailing
        // optionals do not affect specificity.
        let shared = Math.Min(pa.Length, pb.Length)
        for var i = 0; i < shared; i++ {
            // a is "at least as specific" parameter-wise when each of its
            // parameter types is assignable to b's (i.e. a's parameter is
            // more derived or equal).
            if !IsParameterTypeAtLeastAsSpecific(pa[i].ParameterType, pb[i].ParameterType) {
                return false
            }
        }
        return true
    }

    private func IsParameterTypeAtLeastAsSpecific(candidate Type, other Type) bool {
        var candidate = candidate
        var other = other
        candidate = PeelByRef(candidate) ?? candidate
        other = PeelByRef(other) ?? other
        // C# better-member specificity treats a concrete type as more specific
        // than a method type parameter. Two type-parameter slots are tied.
        if candidate.IsGenericParameter || other.IsGenericParameter {
            return other.IsGenericParameter
        }
        if ClrTypeUtilities.AreSame(candidate, other) {
            return true
        }
        if candidate.IsArray && other.IsArray && candidate.GetArrayRank() == other.GetArrayRank() {
            let candidateElement Type? = candidate.GetElementType()
            let otherElement Type? = other.GetElementType()
            return candidateElement != nil &&
                otherElement != nil &&
                IsParameterTypeAtLeastAsSpecific(candidateElement, otherElement)
        }
        if candidate.IsGenericType && other.IsGenericType && ClrTypeUtilities.AreSame(
            candidate.GetGenericTypeDefinition(),
            other.GetGenericTypeDefinition()
        ) {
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

    private func TryRecoverErasedTypeArguments(
        openMethod MethodInfo?,
        recoveredSymbols ImmutableArray[TypeSymbol?],
        projectTypeArgument((Type) -> Type)?,
        @NotNullWhen(true) out typeArgs[]?Type
    ) bool {
        typeArgs = nil
        if openMethod == nil ||
            recoveredSymbols.IsDefaultOrEmpty ||
            recoveredSymbols.Length != openMethod.GetGenericArguments().Length || recoveredSymbols.Any(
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
        typeArgs[]?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?]),
        missingArgHierarchy MissingArgHierarchyBox? = nil,
        allowPartialUnresolvedTypeArgs bool = false,
        deferAnnotatedNullabilityChecks bool = false
    ) bool {
        if openMethod == nil || typeArgs == nil {
            return true
        }
        var typeParams[]Type
        try {
            typeParams = openMethod.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            missingArgHierarchy?.RecordMissingConstraint(openMethod)
            return false
        }
        return SatisfiesDeclaredConstraints(
            typeParams,
            typeArgs,
            typeArgSymbols,
            out _,
            out _,
            missingArgHierarchy: missingArgHierarchy,
            constraintOwnerMethod: openMethod,
            allowPartialUnresolvedTypeArgs: allowPartialUnresolvedTypeArgs,
            deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
        )
    }

    internal func SatisfiesGenericTypeConstraints(
        openType Type?,
        typeArgs[]?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
    ) bool {
        if openType == nil || typeArgs == nil || !openType.IsGenericTypeDefinition {
            return true
        }
        var typeParams[]Type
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
        methodTypeArgSymbols ImmutableArray[TypeSymbol?]
    ) bool -> SatisfiesMethodConstraintsWithReceiver(
        openDeclaringType,
        receiverTypeArgs,
        closedOrOpenMethod,
        methodTypeArgSymbols,
        out _,
        out _
    )

    internal func SatisfiesMethodConstraintsWithReceiver(
        openDeclaringType Type?,
        receiverTypeArgs ImmutableArray[TypeSymbol],
        closedOrOpenMethod MethodInfo?,
        methodTypeArgSymbols ImmutableArray[TypeSymbol?],
        out missingConstraintMethod MethodInfo?,
        out missingArgumentHierarchyType Type?
    ) bool {
        missingConstraintMethod = nil
        missingArgumentHierarchyType = nil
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
        var declaringTypeParams[]Type
        var methodTypeParams[]Type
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
            combinedClrArgs[i] = receiverTypeArgs[i]?.ClrType ?? contextObject
            combinedSymbols.Add(receiverTypeArgs[i])
        }
        for var j = 0; j < methodTypeParams.Length; j++ {
            let idx = declaringTypeParams.Length + j
            combinedParams[idx] = methodTypeParams[j]
            combinedClrArgs[idx] = effectiveMethodSymbols[j]?.ClrType ??
                (
                if j < closedMethodArgs.Length {
                    closedMethodArgs[j]
                } else {
                    contextObject
                }
            )
            combinedSymbols.Add(effectiveMethodSymbols[j])
        }
        let combinedSymbolsImmutable = combinedSymbols.MoveToImmutable()
        let probe = MissingArgHierarchyBox()
        let ok = SatisfiesDeclaredConstraints(
            combinedParams,
            NormaliseErasedTypeArgsForConstraintCheck(combinedClrArgs, combinedSymbolsImmutable),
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
        typeParams[]Type,
        typeArgs[]Type,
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
        var typeArgs = typeArgs
        var typeArgSymbols = typeArgSymbols
        if allowPartialUnresolvedTypeArgs && !typeArgSymbols.IsDefaultOrEmpty {
            TryCloseUniqueInvariantOpenTypeArgs(typeParams, ref typeArgs, ref typeArgSymbols)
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
            let unwrappedArgSymbol = if argSymbol != nil && argSymbol.TryGetReferenceNullableUnderlying(
                out var refNullableArg
            ) {
                refNullableArg
            } else {
                argSymbol
            }
            let argIsUserValueType = argSymbol != nil && IsValueTypeErasedSymbol(argSymbol)
            let argIsUserReferenceType = unwrappedArgSymbol is StructSymbol &&
                unwrappedArgSymbol.IsClass == true &&
                unwrappedArgSymbol.ClrType == nil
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
                !argIsUserValueType {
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
                if argIsValueType || argIsUserValueType {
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
                if !argIsUserValueType && argValueTypeLoadFailed {
                    missingArgHierarchy?.Record(arg)
                    return false
                }
                if !argIsUserValueType && (!argIsValueType || NullableLifting.IsValueTypeNullableClr(arg)) {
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
                if argIsValueType && !argIsUserValueType {
                    try {
                        let ctor ConstructorInfo? = arg.GetConstructor(Type.EmptyTypes)
                        if ctor != nil &&
                            ctor.IsPublic &&
                            CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(
                            ctor,
                            out _,
                            checkDeclaringType: false
                        ) {
                            return false
                        }
                    } catch (ex Exception) when IsMetadataLoadFailure(ex) { }
                } else if !argIsValueType && !argIsUserValueType {
                    let unwrappedArgSymbol = if argSymbol != nil && argSymbol.TryGetReferenceNullableUnderlying(
                        out var refNullableArg
                    ) {
                        refNullableArg
                    } else {
                        argSymbol
                    }
                    if unwrappedArgSymbol is StructSymbol{IsClass: true, ClrType: nil} userClass {
                        if userClass.IsAbstract ||
                            userClass.HasPrimaryConstructor ||
                            (
                            !userClass.EffectiveExplicitConstructors.IsDefaultOrEmpty &&
                                !userClass.EffectiveExplicitConstructors.Any(
                                (constructor ConstructorSymbol) -> constructor.Parameters.Length == 0 &&
                                    constructor.Function.Accessibility == Accessibility.Public
                            )
                        ) {
                            return false
                        }
                    } else if unwrappedArgSymbol is TypeParameterSymbol tpCtor {
                        if !TypeParameterSatisfiesDefaultConstructorConstraint(tpCtor) {
                            return false
                        }
                    } else {
                        try {
                            if arg.IsAbstract || arg.IsInterface {
                                return false
                            }
                            let ctor ConstructorInfo? = arg.GetConstructor(Type.EmptyTypes)
                            if ctor == nil ||
                                !ctor.IsPublic ||
                                CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(
                                ctor,
                                out _,
                                checkDeclaringType: false
                            ) {
                                return false
                            }
                        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                            // Conservative: a load failure means we can't disprove
                            // the constraint; keep the candidate alive.

                        }
                    }
                }
            }
            // Type-bound constraints — `where T : SomeBase`,
            // `where T : ISomething`, or a dependent bound such as
            // `where TResult : T`. Substitute the complete type-argument
            // vector before testing the constraint.
            var typeConstraints[]Type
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
                        argSymbol,
                        deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                    ) {
                        failedConstraint = openConstraint
                        return false
                    }
                    continue
                }
                let annotatedCandidate = argSymbol ?? TypeSymbol.FromClrTypeWithoutNullability(
                    arg,
                    NullabilityFreeReason.TypeStructure
                )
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
                        annotatedCandidate is TypeParameterSymbol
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
                    AnyDependentPositionIsErased(rawConstraint, typeParams, typeArgSymbols) ||
                        IsErasedForDependentCheck(argSymbol)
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
                    AnyDependentPositionIsErased(rawConstraint, typeParams, typeArgSymbols) &&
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
                // Issue #2617: a same-compilation type argument is represented by
                // `object` while imported generic methods are resolved. Check CLR
                // interface constraints against the symbol's declared interfaces
                // instead of the placeholder. This is the Oahu
                // SettingsManager.GetUserSettings[UserSettings]() shape.
                if constraint!!.IsInterface &&
                    unwrappedArgSymbol is {} interfaceSymbol &&
                    interfaceSymbol.ClrType == nil {
                    let targetExactOnClr = CanCheckSubstitutedConstraintOnClrType(
                        rawConstraint,
                        typeParams,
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
                if argIsUserValueType && !constraint!!.IsInterface {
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
                if unwrappedArgSymbol is TypeParameterSymbol{ClrType: nil} erasedBoundedParameter &&
                    !constraint!!.IsInterface &&
                    CanCheckSubstitutedConstraintOnClrType(rawConstraint, typeParams, typeArgSymbols) &&
                    TypeParameterSatisfiesClrClassBound(erasedBoundedParameter, constraint!!) {
                    continue
                }
                try {
                    if !ClrTypeUtilities.IsAssignableByName(constraint, arg) {
                        if HasHierarchyLoadFailure(arg) {
                            missingArgHierarchy?.Record(arg)
                        }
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
        rawParameters[]ParameterInfo,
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
            let p0Target = if p0.IsByRef {
                p0.GetElementType()
            } else {
                p0
            }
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
        parameters[]ParameterInfo,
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
        if missingArgHierarchy.First != nil {
            return
        }
        for argType in argTypes {
            if argType != nil && HasHierarchyLoadFailure(argType) {
                missingArgHierarchy.Record(argType)
                return
            }
        }
        if explicitTypeArgs != nil {
            for typeArg in explicitTypeArgs {
                if HasHierarchyLoadFailure(typeArg) {
                    missingArgHierarchy.Record(typeArg)
                    return
                }
            }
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
        if type.IsGenericParameter || ClrTypeUtilities.IsUnfinishedEmitType(type) ||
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
            if failed {
                HierarchyLoadFailedSentinel
            } else {
                HierarchyLoadHealthySentinel
            }
        )
        return failed
    }

    private func HasHierarchyLoadFailureCore(
        type Type,
        visited HashSet[Type],
        visitedHierarchyDefs HashSet[Type],
        depth int32
    ) bool {
        if depth >= 32 || type.IsGenericParameter || ClrTypeUtilities.IsUnfinishedEmitType(type) ||
            ClrTypeUtilities.IsTypeBuilderInstantiation(type) || !visited.Add(type) {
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
            } catch (_ NotSupportedException) { }
        }
        // Expand each open definition's base/interface closure at most once so
        // CRTP (`class SelfBag : List<SelfBag>`) and expansive recursive generics
        // (`class Node<T> : IMarker<Node<Node<T>>>`) terminate cleanly in bounded steps (#6425).
        let definition = if type.IsConstructedGenericType {
            type.GetGenericTypeDefinition()
        } else {
            type
        }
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
        } catch (_ NotSupportedException) {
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

    private func HasAllMentionedGenericParameters(type Type?, typeParams[]Type) bool {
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
        typeParams[]Type,
        typeArgs[]Type,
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
            let rowRootFlag uint8 = if hasRowFlags {
                metadataRows[constraintIndex].Flags[0]
            } else {
                uint8(0)
            }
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
        typeParams[]Type,
        typeArgs[]Type,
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
        typeArgs[]Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        failure ArgumentException
    ) {
        if !SatisfiesGenericConstraints(openMethod, typeArgs, typeArgSymbols) {
            return
        }
        let hasErasedSymbol = !typeArgSymbols.IsDefaultOrEmpty && typeArgSymbols.Any(
            (symbol TypeSymbol?) -> symbol != nil && symbol.ClrType == nil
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
        typeArgs[]Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) bool {
        var typeParameters[]Type
        try {
            typeParameters = openMethod.GetGenericArguments()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        for var i = 0; i < typeParameters.Length && i < typeArgs.Length; i++ {
            if !typeArgSymbols.IsDefaultOrEmpty && i < typeArgSymbols.Length && typeArgSymbols[i] is {ClrType: nil} {
                continue
            }
            let argument = typeArgs[i]
            if !CanConstructGenericContextProbe(typeParameters[i], argument) {
                return true
            }
            var constraints[]Type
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
                    if !constraint.ContainsGenericParameters && ClrTypeUtilities.IsAssignableByName(
                        constraint,
                        argument
                    ) &&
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
        typeParameters[]Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) bool {
        if type.IsGenericParameter {
            for var i = 0; i < typeParameters.Length && i < typeArgSymbols.Length; i++ {
                if object.ReferenceEquals(type, typeParameters[i]) && typeArgSymbols[i] is {ClrType: nil} {
                    return true
                }
            }
            return false
        }
        if type.HasElementType && type.GetElementType() is {} element {
            return DependsOnErasedTypeParameter(element, typeParameters, typeArgSymbols)
        }
        return type.IsGenericType && type.GetGenericArguments().Any(
            (argument Type) -> DependsOnErasedTypeParameter(argument, typeParameters, typeArgSymbols)
        )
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
                aggregate.ImportedBaseType?.ClrType is Type importedBase &&
                ClrTypeUtilities.IsAssignableByName(constraint, importedBase)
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
        ClrInterfaceSatisfies(candidate?.ClrType, constraint)

    private func CanCompareCandidateSymbolOnClrType(candidate TypeSymbol?, constraint Type) bool -> candidate != nil &&
        (!constraint.IsGenericType || !IsErasedForDependentCheck(candidate))

    private func ClrInterfaceSatisfies(candidate Type?, constraint Type) bool -> candidate != nil &&
        (
        ClrTypeUtilities.AreSame(candidate, constraint) || ClrTypeUtilities.ImplementsInterfaceByName(
            candidate,
            constraint
        )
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
        if constraint.IsSameAs(typeof(object)) || string.Equals(
            constraint.FullName,
            "System.ValueType",
            StringComparison.Ordinal
        ) {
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
                    if classConstraint?.ClrType != nil && string.Equals(
                        classConstraint.ClrType.FullName,
                        constraint.FullName,
                        StringComparison.Ordinal
                    ) {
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
        typeArgs[]?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    )[]Type {
        if typeArgs == nil || typeArgSymbols.IsDefaultOrEmpty || typeArgSymbols.Length != typeArgs.Length {
            return typeArgs ?? Array.Empty[Type]()
        }
        var normalised[]?Type = nil
        for var i = 0; i < typeArgs.Length; i++ {
            if typeArgSymbols[i] is not{ClrType: nil} {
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
        typeParams[]?Type,
        typeArgSymbols ImmutableArray[TypeSymbol?]
    ) bool {
        if typeArgSymbols.IsDefaultOrEmpty || typeParams == nil {
            return false
        }
        for var p = 0; p < typeParams.Length && p < typeArgSymbols.Length; p++ {
            if !MentionsGenericParameter(rawConstraint, typeParams[p]) {
                continue
            }
            if IsErasedForDependentCheck(typeArgSymbols[p]) {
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
        typeParams[]?Type,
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
            if p >= typeArgSymbols.Length || typeArgSymbols[p] == nil || IsErasedForDependentCheck(typeArgSymbols[p]) {
                return false
            }
        }
        return true
    }

    /// Issue #4041: whether [`symbol`](paramref) reaches the constraint
    /// check as a placeholder rather than as itself — a same-compilation type
    /// (no CLR type of its own) or any wrapper/construction containing one or
    /// an open type parameter.
    /// @param symbol The recovered symbolic type argument.
    /// @returns `true` when the CLR projection lost information.
    private func IsErasedForDependentCheck(symbol TypeSymbol?) bool -> symbol != nil &&
        (
        symbol.ClrType == nil || TypeSymbol.ContainsTypeParameter(symbol) || TypeSymbol.ContainsSameCompilationUserType(
            symbol
        )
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

    private func TryCloseUniqueInvariantOpenTypeArgs(
        typeParams[]Type,
        ref typeArgs[]Type,
        ref typeArgSymbols ImmutableArray[TypeSymbol?]
    ) {
        if typeParams.Length != typeArgs.Length || typeArgSymbols.Length < typeParams.Length {
            return
        }
        var hasOpen = false
        for var i = 0; i < typeArgs.Length; i++ {
            if typeArgs[i].IsGenericParameter {
                hasOpen = true
                break
            }
        }
        if !hasOpen {
            return
        }
        var clonedClr[]?Type = nil
        var clonedSyms[]?TypeSymbol? = nil
        // Finite strictly-monotone pass (at most `typeParams.Length` steps, zero branching/backtracking):
        // binds an open `U` only when an already-closed concrete parameter `T` has a UNIQUE projection
        // onto a generic constraint `C<...>` placing `U` in an invariant slot mapped to a closed concrete type.
        for var pass = 0; pass < typeParams.Length; pass++ {
            var closedAny = false
            for var i = 0; i < typeParams.Length; i++ {
                let curClr = if clonedClr != nil {
                    clonedClr[i]
                } else {
                    typeArgs[i]
                }
                if curClr.IsGenericParameter {
                    continue
                }
                let curSym = if clonedSyms != nil {
                    clonedSyms[i]
                } else {
                    typeArgSymbols[i]
                }
                if curSym == nil || curSym == TypeSymbol.Error || TypeSymbol.ContainsTypeParameter(curSym) {
                    continue
                }
                var constraints[]Type
                try {
                    constraints = typeParams[i].GetGenericParameterConstraints()
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    continue
                }
                for var c = 0; c < constraints.Length; c++ {
                    let rawConstraint = constraints[c]
                    if rawConstraint == nil ||
                        !rawConstraint.IsGenericType ||
                        !rawConstraint.ContainsGenericParameters {
                        continue
                    }
                    var openDef Type
                    var defParams[]Type
                    var rawArgs[]Type
                    try {
                        openDef = rawConstraint.GetGenericTypeDefinition()
                        defParams = openDef.GetGenericArguments()
                        rawArgs = rawConstraint.GetGenericArguments()
                    } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                        continue
                    }
                    if defParams.Length != rawArgs.Length {
                        continue
                    }
                    let activeClr = if clonedClr != nil {
                        clonedClr
                    } else {
                        typeArgs
                    }
                    var hasInvariantOpenSlot = false
                    for var k = 0; k < rawArgs.Length; k++ {
                        if (defParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask) !=
                        GenericParameterAttributes.None {
                            continue
                        }
                        if HasOpenTypeParamInExactPattern(rawArgs[k], typeParams, activeClr) {
                            hasInvariantOpenSlot = true
                            break
                        }
                    }
                    if !hasInvariantOpenSlot {
                        continue
                    }
                    var soleProj = default(ImmutableArray[TypeSymbol])
                    var projCount = 0
                    for proj in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(curSym, openDef) {
                        if proj.Length == rawArgs.Length {
                            projCount++
                            if projCount == 1 {
                                soleProj = proj
                            } else {
                                break
                            }
                        }
                    }
                    if projCount != 1 {
                        continue
                    }
                    let annConstraint = TryGetSubstitutedConstraintSymbol(
                        typeParams[i],
                        c,
                        rawConstraint,
                        typeParams,
                        activeClr,
                        if clonedSyms != nil {
                            ImmutableArray.CreateRange(clonedSyms)
                        } else {
                            typeArgSymbols
                        }
                    )
                    let annSlots = if annConstraint != nil {
                        GSharp
                            .Core
                            .CodeAnalysis
                            .Binding
                            .Binder
                            .GetClrSlotAlignedArguments(annConstraint.StripTopLevelPlatform())
                    } else {
                        default(ImmutableArray[TypeSymbol])
                    }
                    for var k = 0; k < rawArgs.Length; k++ {
                        if (defParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask) !=
                        GenericParameterAttributes.None {
                            continue
                        }
                        let annSlot TypeSymbol? = if !annSlots.IsDefaultOrEmpty && k < annSlots.Length {
                            annSlots[k]
                        } else {
                            default(TypeSymbol?)
                        }
                        TryBindUniqueExactPatternTypeArgs(
                            rawArgs[k],
                            annSlot,
                            soleProj[k],
                            typeParams,
                            typeArgs,
                            typeArgSymbols,
                            ref clonedClr,
                            ref clonedSyms,
                            ref closedAny,
                            depth: 0
                        )
                    }
                }
            }
            if !closedAny {
                break
            }
        }
        if clonedClr != nil && clonedSyms != nil {
            typeArgs = clonedClr
            typeArgSymbols = ImmutableArray.CreateRange(clonedSyms)
        }
    }

    private func HasOpenTypeParamInExactPattern(pattern Type, typeParams[]Type, activeClr[]Type, depth int32 = 0) bool {
        if depth > 512 {
            return false
        }
        if pattern.IsGenericParameter {
            let uIdx = Array.FindIndex(typeParams, (tp Type) -> ClrTypeUtilities.AreSame(tp, pattern))
            return uIdx >= 0 && activeClr[uIdx].IsGenericParameter
        }
        try {
            if pattern.IsArray && pattern.GetElementType() is {} elem {
                return HasOpenTypeParamInExactPattern(elem, typeParams, activeClr, depth + 1)
            }
            if pattern.IsGenericType && pattern.ContainsGenericParameters {
                for arg in pattern.GetGenericArguments() {
                    if HasOpenTypeParamInExactPattern(arg, typeParams, activeClr, depth + 1) {
                        return true
                    }
                }
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return false
        }
        return false
    }

    private func TryBindUniqueExactPatternTypeArgs(
        pattern Type,
        annPattern TypeSymbol?,
        actual TypeSymbol,
        typeParams[]Type,
        typeArgs[]Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        ref clonedClr[]?Type,
        ref clonedSyms[]?TypeSymbol?,
        ref closedAny bool,
        depth int32
    ) {
        if depth > 512 || actual == TypeSymbol.Error || TypeSymbol.ContainsTypeParameter(actual) {
            return
        }
        if pattern.IsGenericParameter {
            let uIdx = Array.FindIndex(typeParams, (tp Type) -> ClrTypeUtilities.AreSame(tp, pattern))
            if uIdx < 0 {
                return
            }
            let uClr = if clonedClr != nil {
                clonedClr[uIdx]
            } else {
                typeArgs[uIdx]
            }
            if !uClr.IsGenericParameter {
                return
            }
            // A nullable slot `U?` matching `T?` does not uniquely determine whether `U` is `T` or `T?` (e.g. `IPair<U?, U>`, `IBox<List<U?>>`).
            if annPattern != nil &&
                annPattern.IsStatedNullable &&
                actual.IsStatedNullable &&
                !NullableLifting.IsAnyValueTypeNullable(actual) {
                return
            }
            let boundClr = NullableLifting.GetEffectiveClrType(actual) ?? actual.ClrType ?? typeof(object)
            if clonedClr == nil {
                let newClr = [typeArgs.Length]Type
                Array.Copy(typeArgs, newClr, typeArgs.Length)
                let newSyms = [typeArgSymbols.Length]TypeSymbol?
                for var j = 0; j < typeArgSymbols.Length; j++ {
                    newSyms[j] = typeArgSymbols[j]
                }
                clonedClr = newClr
                clonedSyms = newSyms
            }
            if clonedClr is {} activeClrBuf && clonedSyms is {} activeSymsBuf {
                activeClrBuf[uIdx] = boundClr
                activeSymsBuf[uIdx] = actual
                closedAny = true
            }
            return
        }
        try {
            if pattern.IsArray {
                let unwrapped = UnwrapNullableAndPlatformForProjection(actual)
                let actualElem = TryGetMatchingArrayElementType(unwrapped, pattern)
                if actualElem == nil || pattern.GetElementType() is not{} patElem {
                    return
                }
                let annElem TypeSymbol? = if annPattern?.GetElementPositions() is {Length: 1} elemPos {
                    elemPos[0]
                } else {
                    default(TypeSymbol?)
                }
                TryBindUniqueExactPatternTypeArgs(
                    patElem,
                    annElem,
                    actualElem,
                    typeParams,
                    typeArgs,
                    typeArgSymbols,
                    ref clonedClr,
                    ref clonedSyms,
                    ref closedAny,
                    depth + 1
                )
                return
            }
            if pattern.IsGenericType && pattern.ContainsGenericParameters {
                let patDef = pattern.GetGenericTypeDefinition()
                let patFullName = patDef.FullName
                if patFullName == "System.Nullable`1" {
                    let actualBare = actual.StripTopLevelPlatform()
                    let actualUnderlying TypeSymbol? = if actualBare.TryGetValueNullableUnderlying(out var vUnder) {
                        vUnder
                    } else if actualBare.ClrType is {} vClr && NullableLifting.IsValueTypeNullableClr(vClr) {
                        TypeSymbol.FromClrTypeWithoutNullability(
                            vClr.GetGenericArguments()[0],
                            NullabilityFreeReason.TypeStructure
                        )
                    } else {
                        default(TypeSymbol?)
                    }
                    if actualUnderlying == nil {
                        return
                    }
                    let annInner TypeSymbol? = if annPattern != nil && annPattern.StripTopLevelPlatform()
                        .TryGetValueNullableUnderlying(out var expUnder) {
                        expUnder
                    } else {
                        default(TypeSymbol?)
                    }
                    TryBindUniqueExactPatternTypeArgs(
                        pattern.GetGenericArguments()[0],
                        annInner,
                        actualUnderlying,
                        typeParams,
                        typeArgs,
                        typeArgSymbols,
                        ref clonedClr,
                        ref clonedSyms,
                        ref closedAny,
                        depth + 1
                    )
                    return
                }
                if patFullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true {
                    let actualElems = FlattenSymbolicValueTupleElems(actual.StripTopLevelPlatform())
                    let patElems = FlattenClrValueTupleArgs(pattern)
                    if actualElems == nil || actualElems.Count != patElems.Count {
                        return
                    }
                    let annElems = FlattenSymbolicValueTupleElems(annPattern)
                    for var j = 0; j < patElems.Count; j++ {
                        let annChild TypeSymbol? = if annElems != nil && j < annElems.Count {
                            annElems[j]
                        } else {
                            default(TypeSymbol?)
                        }
                        TryBindUniqueExactPatternTypeArgs(
                            patElems[j],
                            annChild,
                            actualElems[j],
                            typeParams,
                            typeArgs,
                            typeArgSymbols,
                            ref clonedClr,
                            ref clonedSyms,
                            ref closedAny,
                            depth + 1
                        )
                    }
                    return
                }
                let unwrapped = UnwrapNullableAndPlatformForProjection(actual)
                if !TryExtractGenericTargetInfo(unwrapped, out var actualDefName, out var actualArgs) || !string.Equals(
                    actualDefName,
                    patFullName,
                    StringComparison.Ordinal
                ) {
                    return
                }
                let patArgs = pattern.GetGenericArguments()
                if actualArgs.IsDefaultOrEmpty || actualArgs.Length != patArgs.Length {
                    return
                }
                let annChildSlots = if annPattern != nil {
                    GSharp
                        .Core
                        .CodeAnalysis
                        .Binding
                        .Binder
                        .GetClrSlotAlignedArguments(annPattern.StripTopLevelPlatform())
                } else {
                    default(ImmutableArray[TypeSymbol])
                }
                for var j = 0; j < patArgs.Length; j++ {
                    let annChild TypeSymbol? = if !annChildSlots.IsDefaultOrEmpty && j < annChildSlots.Length {
                        annChildSlots[j]
                    } else {
                        default(TypeSymbol?)
                    }
                    TryBindUniqueExactPatternTypeArgs(
                        patArgs[j],
                        annChild,
                        actualArgs[j],
                        typeParams,
                        typeArgs,
                        typeArgSymbols,
                        ref clonedClr,
                        ref clonedSyms,
                        ref closedAny,
                        depth + 1
                    )
                }
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return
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

    private func TypeParameterSatisfiesDefaultConstructorConstraint(tp TypeParameterSymbol) bool {
        // `new()` is NOT inherited through `TDerived : TBase` when `TBase : class, new()` because a
        // derived class can omit a parameterless constructor; only value-type guarantees (`struct` /
        // `unmanaged`) forward through `TypeParameterBound` (#6388).
        return tp.HasDefaultConstructorConstraint || TypeParameterHasValueTypeConstraint(tp)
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
        typeParams[]Type,
        typeArgs[]Type,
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
        var openTargetParams[]Type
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
        if (strippedArg is SliceTypeSymbol or ArrayTypeSymbol || strippedArg.ClrType is {IsSZArray: true}) &&
            Conversion.IsArrayElementInterface(openTargetDef) &&
            expectedArgs.Length == 1 &&
            strippedArg.GetElementPositions() is {Length: 1} elemPositions {
            let variance = openTargetParams[0].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            satisfied = IsProjectedConstraintArgumentCompatible(elemPositions[0], expectedArgs[0], variance)
            return true
        }
        let noAncestors = ImmutableHashSet.Create[Type](TypeIdentityComparer.Instance)
        let completed = List[TypeSymbol]()
        let stack = Stack[
            (Current TypeSymbol, Ancestors ImmutableHashSet[Type], Children[]TypeSymbol, NextIndex int32)
        ]()
        var sawAny = false
        var hasIncomplete = false
        let PushIfNeeded = func (candidate TypeSymbol?, ancestors ImmutableHashSet[Type]) {
            if candidate == nil {
                return
            }
            let candidateDef = TryGetGenericOpenDefinition(candidate) ?? UnwrapNullableAndPlatformForProjection(
                candidate
            )?.ClrType
            if candidateDef != nil && ancestors.Contains(candidateDef) {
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
            let currentOpen = TryGetGenericOpenDefinition(current)
            let currentDef = currentOpen ?? UnwrapNullableAndPlatformForProjection(current)?.ClrType
            if frame.NextIndex < 0 {
                if currentOpen != nil && SameOpenDefinitionName(currentOpen, openTargetDef) {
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
                let childAncestors = if currentDef != nil {
                    ancestors.Add(currentDef)
                } else {
                    ancestors
                }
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
        typeParams[]Type,
        typeArgs[]Type,
        typeArgSymbols ImmutableArray[TypeSymbol?],
        arg Type,
        argSymbol TypeSymbol?,
        deferAnnotatedNullabilityChecks bool = false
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
        var openTargetParams[]Type
        var substitutedArgs[]Type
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
            expectedArgs,
            deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
        )
    }

    private func MatchesPartialOpenSymbolicConstraint(
        candidateSymbol TypeSymbol,
        openTargetDef Type,
        openTargetParams[]Type,
        substitutedArgs[]Type,
        expectedArgs ImmutableArray[TypeSymbol],
        invariantContext bool = false,
        visitedTypeParams HashSet[TypeParameterSymbol]? = nil,
        depth int32 = 0,
        deferAnnotatedNullabilityChecks bool = false
    ) bool {
        let unwrapped = UnwrapNullableAndPlatformForProjection(candidateSymbol)
        let openFullName = openTargetDef.FullName
        var isSzArray = false
        let singleElement TypeSymbol? = switch unwrapped {
            case slice is SliceTypeSymbol: {
                isSzArray = true
                slice.ElementType
            }
            case arr is ArrayTypeSymbol: {
                isSzArray = true
                arr.ElementType
            }
            case metaArr is MetadataArrayTypeSymbol{IsVector: true}: {
                isSzArray = true
                metaArr.ElementType
            }
            case seq is SequenceTypeSymbol: seq.ElementType
            case asyncSeq is AsyncSequenceTypeSymbol: asyncSeq.ElementType
            case _ when unwrapped != nil &&
                unwrapped.ClrType is {IsSZArray: true} annotatedSz &&
                unwrapped.TryGetAnnotatedTypeArgumentForClrType(
                annotatedSz.GetElementType()!!,
                out var annotatedElem
            ): {
                isSzArray = true
                annotatedElem
            }
            case _ when unwrapped?.ClrType is {IsSZArray: true} clrSz && clrSz.GetElementType() is {} elemClr: {
                isSzArray = true
                TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.TypeStructure)
            }
            default: default(TypeSymbol?)
        }
        if singleElement != nil {
            let matchesInterface = if isSzArray {
                !invariantContext && IsSzArrayGenericInterfaceName(openFullName)
            } else if unwrapped is SequenceTypeSymbol {
                openFullName == "System.Collections.Generic.IEnumerable`1"
            } else if unwrapped is AsyncSequenceTypeSymbol {
                openFullName == "System.Collections.Generic.IAsyncEnumerable`1"
            } else {
                false
            }
            if substitutedArgs.Length == 1 && matchesInterface {
                let variance = if invariantContext {
                    GenericParameterAttributes.None
                } else if isSzArray {
                    GenericParameterAttributes.Covariant
                } else if openTargetParams.Length > 0 {
                    openTargetParams[0].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                } else {
                    GenericParameterAttributes.None
                }
                let expectedNode TypeSymbol? = if !expectedArgs.IsDefaultOrEmpty && expectedArgs.Length == 1 {
                    expectedArgs[0]
                } else {
                    default(TypeSymbol?)
                }
                if substitutedArgs[0].IsGenericParameter {
                    return MatchesOpenLeafTypeParameterConstraint(
                        singleElement,
                        substitutedArgs[0],
                        variance,
                        invariantContext: invariantContext || variance == GenericParameterAttributes.None,
                        checkNotNullConstraint: !deferAnnotatedNullabilityChecks &&
                            expectedNode != nil &&
                            !expectedNode.IsStatedNullable,
                        deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                    )
                }
                if substitutedArgs[0].ContainsGenericParameters {
                    return MatchesOpenGenericOrArraySlot(
                        singleElement,
                        substitutedArgs[0],
                        expectedNode,
                        variance,
                        invariantContext: invariantContext || variance == GenericParameterAttributes.None,
                        visitedTypeParams: visitedTypeParams,
                        depth: depth + 1,
                        deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                    )
                }
                if !expectedArgs.IsDefaultOrEmpty && expectedArgs.Length == 1 {
                    return IsProjectedConstraintArgumentCompatible(singleElement, expectedArgs[0], variance)
                }
                return true
            }
            return false
        }
        let noAncestors = ImmutableHashSet.Create[Type](TypeIdentityComparer.Instance)
        let completed = List[TypeSymbol]()
        let stack = Stack[
            (Current TypeSymbol, Ancestors ImmutableHashSet[Type], Children[]TypeSymbol, NextIndex int32)
        ]()
        var hasIncomplete = false
        let PushIfNeeded = func (candidate TypeSymbol?, ancestors ImmutableHashSet[Type]) {
            if candidate == nil {
                return
            }
            let candidateDef = TryGetGenericOpenDefinition(candidate) ?? UnwrapNullableAndPlatformForProjection(
                candidate
            )?.ClrType
            if candidateDef != nil && ancestors.Contains(candidateDef) {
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
            let currentOpen = TryGetGenericOpenDefinition(current)
            let currentDef = currentOpen ?? UnwrapNullableAndPlatformForProjection(current)?.ClrType
            if frame.NextIndex < 0 {
                let matchedCurrentOpen = currentOpen != nil && SameOpenDefinitionName(currentOpen, openTargetDef)
                if matchedCurrentOpen {
                    let actualArgs = GSharp.Core.CodeAnalysis.Binding.Binder.GetClrSlotAlignedArguments(current)
                    if actualArgs.IsDefaultOrEmpty || actualArgs.Length != substitutedArgs.Length {
                        hasIncomplete = true
                    } else {
                        var allMatch = true
                        for var k = 0; k < substitutedArgs.Length; k++ {
                            let variance = if invariantContext {
                                GenericParameterAttributes.None
                            } else if k < openTargetParams.Length {
                                openTargetParams[k].GenericParameterAttributes &
                                GenericParameterAttributes.VarianceMask
                            } else {
                                GenericParameterAttributes.None
                            }
                            let expectedNodeSym TypeSymbol? = if !expectedArgs.IsDefaultOrEmpty &&
                                k < expectedArgs.Length {
                                expectedArgs[k]
                            } else {
                                default(TypeSymbol?)
                            }
                            if substitutedArgs[k].IsGenericParameter {
                                if !MatchesOpenLeafTypeParameterConstraint(
                                    actualArgs[k],
                                    substitutedArgs[k],
                                    variance,
                                    invariantContext: invariantContext || variance == GenericParameterAttributes.None,
                                    checkNotNullConstraint: !deferAnnotatedNullabilityChecks &&
                                        expectedNodeSym != nil &&
                                        !expectedNodeSym.IsStatedNullable,
                                    deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                                ) {
                                    allMatch = false
                                    break
                                }
                                continue
                            }
                            if substitutedArgs[k].ContainsGenericParameters {
                                if !MatchesOpenGenericOrArraySlot(
                                    actualArgs[k],
                                    substitutedArgs[k],
                                    expectedNodeSym,
                                    variance,
                                    invariantContext: invariantContext || variance == GenericParameterAttributes.None,
                                    visitedTypeParams: visitedTypeParams,
                                    depth: depth + 1,
                                    deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                                ) {
                                    allMatch = false
                                    break
                                }
                                continue
                            }
                            if !expectedArgs.IsDefaultOrEmpty && k < expectedArgs.Length {
                                if !IsProjectedConstraintArgumentCompatible(actualArgs[k], expectedArgs[k], variance) {
                                    allMatch = false
                                    break
                                }
                            } else if !IsErasedForDependentCheck(actualArgs[k]) &&
                                actualArgs[k].ClrType is {} actualClr &&
                                !MatchesClosedClrConstraintArgument(actualClr, substitutedArgs[k], variance) {
                                allMatch = false
                                break
                            }
                        }
                        if allMatch {
                            return true
                        }
                    }
                }
                if invariantContext {
                    continue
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
                if !matchedCurrentOpen && children.Length == 0 && MemberLookup.GetProjectionReceiverImportedType(
                    current
                ) == nil &&
                    !IsErasedForDependentCheck(current) &&
                    current.ClrType is {} concreteClr &&
                    !ClrTypeUtilities.AreSame(concreteClr, typeof(object)) &&
                    MatchesPartialOpenClrConstraint(concreteClr, openTargetDef, openTargetParams, substitutedArgs) {
                    return true
                }
                stack.Push((current, ancestors, children, 0))
            } else if frame.NextIndex < frame.Children.Length {
                let child = frame.Children[frame.NextIndex]
                stack.Push((current, ancestors, frame.Children, frame.NextIndex + 1))
                let childAncestors = if currentDef != nil {
                    ancestors.Add(currentDef)
                } else {
                    ancestors
                }
                PushIfNeeded(child, childAncestors)
            } else if !hasIncomplete {
                completed.Add(current)
            }
        }
        return hasIncomplete
    }

    private func IsKnownValueTypeForVariance(sym TypeSymbol) bool {
        let stripped = PlatformTypeSymbol.StripTopLevel(sym)
        if stripped.IsStatedNullable {
            return NullableLifting.IsAnyValueTypeNullable(stripped)
        }
        if stripped is TypeParameterSymbol tp {
            return TypeParameterHasValueTypeConstraint(tp)
        }
        return !GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(stripped)
    }

    private func FlattenClrValueTupleArgs(tupleClr Type) List[Type] {
        let result = List[Type]()
        var cur = tupleClr
        while cur.IsGenericType &&
            cur.GetGenericTypeDefinition().FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) ==
        true {
            let args = cur.GetGenericArguments()
            if args.Length == 8 &&
                args[7].IsGenericType &&
                args[7]
                .GetGenericTypeDefinition()
                .FullName
                ?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true {
                for var i = 0; i < 7; i++ {
                    result.Add(args[i])
                }
                cur = args[7]
            } else {
                for a in args {
                    result.Add(a)
                }
                break
            }
        }
        return result
    }

    private func FlattenSymbolicValueTupleElems(sym TypeSymbol?) List[TypeSymbol]? {
        if sym == nil {
            return nil
        }
        let stripped = PlatformTypeSymbol.StripTopLevel(sym)
        if stripped is TupleTypeSymbol tupleSym {
            let list = List[TypeSymbol](tupleSym.ElementTypes.Length)
            for e in tupleSym.ElementTypes {
                list.Add(e)
            }
            return list
        }
        if TryGetGenericOpenDefinition(stripped) is {} openDef && openDef.FullName?.StartsWith(
            "System.ValueTuple`",
            StringComparison.Ordinal
        ) == true {
            let result = List[TypeSymbol]()
            var cur = stripped
            while TryGetGenericOpenDefinition(cur) is {} curDef && curDef.FullName?.StartsWith(
                "System.ValueTuple`",
                StringComparison.Ordinal
            ) == true {
                let args = GSharp.Core.CodeAnalysis.Binding.Binder.GetClrSlotAlignedArguments(cur)
                if args.IsDefaultOrEmpty {
                    return nil
                }
                if args.Length == 8 &&
                    TryGetGenericOpenDefinition(PlatformTypeSymbol.StripTopLevel(args[7])) is {} rDef &&
                    rDef.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true {
                    for var i = 0; i < 7; i++ {
                        result.Add(args[i])
                    }
                    cur = PlatformTypeSymbol.StripTopLevel(args[7])
                } else {
                    for a in args {
                        result.Add(a)
                    }
                    break
                }
            }
            return result
        }
        return nil
    }

    private func MatchesOpenGenericOrArraySlot(
        actualSym TypeSymbol,
        expectedOpenClr Type,
        expectedAnnotatedSym TypeSymbol?,
        variance GenericParameterAttributes,
        invariantContext bool = false,
        visitedTypeParams HashSet[TypeParameterSymbol]? = nil,
        depth int32 = 0,
        deferAnnotatedNullabilityChecks bool = false
    ) bool {
        if depth > 512 {
            return true
        }
        // CLR variance conversions apply only to reference types; an open value-type slot
        // (`Nullable<U>`, `ValueTuple<..., U>`, `KeyValuePair<string, U>`, etc.) must match invariantly (#6388).
        let varMask = if invariantContext || expectedOpenClr.IsValueType {
            GenericParameterAttributes.None
        } else {
            variance & GenericParameterAttributes.VarianceMask
        }
        // Validate outer reference nullability on open generic/array nodes before descending into children (#6388).
        if expectedAnnotatedSym != nil && (expectedOpenClr.IsArray || !expectedOpenClr.IsValueType) {
            let actualBareForNull = PlatformTypeSymbol.StripTopLevel(actualSym)
            let deferTpOuterNull = actualBareForNull is TypeParameterSymbol tpNullOuter &&
                !tpNullOuter.ProvesNotNullConstraint
            if !deferTpOuterNull {
                let actualNull = actualSym.ReferenceNullability
                let expectedNull = expectedAnnotatedSym.ReferenceNullability
                if varMask == GenericParameterAttributes.None {
                    if actualNull != expectedNull {
                        return false
                    }
                } else if varMask == GenericParameterAttributes.Covariant {
                    if expectedNull == ReferenceNullabilityKind.NotNull &&
                        (
                        actualNull == ReferenceNullabilityKind.Nullable ||
                            actualNull == ReferenceNullabilityKind.Platform
                    ) {
                        return false
                    }
                } else if varMask == GenericParameterAttributes.Contravariant {
                    if actualNull == ReferenceNullabilityKind.NotNull &&
                        (
                        expectedNull == ReferenceNullabilityKind.Nullable ||
                            expectedNull == ReferenceNullabilityKind.Platform
                    ) {
                        return false
                    }
                }
            }
        }
        // CLR variance conversions are strictly reference conversions: a value type never
        // converts to or from a reference array/generic target through a variant slot (#6388).
        if (varMask == GenericParameterAttributes.Covariant || varMask == GenericParameterAttributes.Contravariant) &&
            !expectedOpenClr.IsValueType &&
            IsKnownValueTypeForVariance(actualSym) {
            return false
        }
        if expectedOpenClr.IsArray {
            let unwrapped = UnwrapNullableAndPlatformForProjection(actualSym)
            if unwrapped is TypeParameterSymbol tpArr {
                return CanTypeParameterInstantiateOpenArray(
                    tpArr,
                    expectedOpenClr,
                    expectedAnnotatedSym,
                    visitedTypeParams,
                    depth,
                    allowSupertypeInstantiation: varMask == GenericParameterAttributes.Contravariant
                )
            }
            if varMask == GenericParameterAttributes.Contravariant &&
                TryMatchNonArraySupertypeOfOpenArray(
                unwrapped,
                expectedOpenClr,
                expectedAnnotatedSym,
                visitedTypeParams,
                depth,
                out var matchedArraySupertype,
                deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
            ) {
                return matchedArraySupertype
            }
            let actualElem = TryGetMatchingArrayElementType(unwrapped, expectedOpenClr)
            // Reject non-arrays and rank mismatches BEFORE deferring an unbound element parameter `U` (#6388).
            if actualElem == nil {
                return false
            }
            let expectedElem = expectedOpenClr.GetElementType()
            if expectedElem == nil {
                return true
            }
            let elemVar = if invariantContext || varMask == GenericParameterAttributes.None {
                GenericParameterAttributes.None
            } else {
                varMask
            }
            let expectedElemSym TypeSymbol? = if expectedAnnotatedSym?.GetElementPositions() is {Length: 1} elemPos {
                elemPos[0]
            } else {
                default(TypeSymbol?)
            }
            if expectedElem.IsGenericParameter {
                return MatchesOpenLeafTypeParameterConstraint(
                    actualElem,
                    expectedElem,
                    elemVar,
                    invariantContext: invariantContext || elemVar == GenericParameterAttributes.None,
                    checkNotNullConstraint: !deferAnnotatedNullabilityChecks &&
                        expectedElemSym != nil &&
                        !expectedElemSym.IsStatedNullable,
                    deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                )
            }
            if expectedElem.ContainsGenericParameters {
                return MatchesOpenGenericOrArraySlot(
                    actualElem,
                    expectedElem,
                    expectedElemSym,
                    elemVar,
                    invariantContext: invariantContext || elemVar == GenericParameterAttributes.None,
                    visitedTypeParams: visitedTypeParams,
                    depth: depth + 1,
                    deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                )
            }
            if expectedElemSym != nil {
                return IsProjectedConstraintArgumentCompatible(actualElem, expectedElemSym, elemVar)
            }
            if !IsErasedForDependentCheck(actualElem) && actualElem.ClrType is {} actualElemClr {
                return MatchesClosedClrConstraintArgument(actualElemClr, expectedElem, elemVar)
            }
            return true
        }
        if expectedOpenClr.IsGenericType &&
            (varMask == GenericParameterAttributes.Covariant || varMask == GenericParameterAttributes.None) {
            let subDef = expectedOpenClr.GetGenericTypeDefinition()
            let subFullName = subDef.FullName
            // Structural match for `Nullable<U>`: `actualSym` must be a value-type nullable `V?` (#6388).
            if subFullName == "System.Nullable`1" {
                let actualBare = PlatformTypeSymbol.StripTopLevel(actualSym)
                if actualBare is TypeParameterSymbol tpNull {
                    return CanTypeParameterInstantiateOpenGeneric(
                        tpNull,
                        expectedOpenClr,
                        expectedAnnotatedSym,
                        subDef,
                        visitedTypeParams,
                        depth
                    )
                }
                let actualUnderlying TypeSymbol? = if actualBare.TryGetValueNullableUnderlying(out var vUnderlying) {
                    vUnderlying
                } else if actualBare.ClrType is {} vClr && NullableLifting.IsValueTypeNullableClr(vClr) {
                    TypeSymbol.FromClrTypeWithoutNullability(
                        vClr.GetGenericArguments()[0],
                        NullabilityFreeReason.TypeStructure
                    )
                } else {
                    default(TypeSymbol?)
                }
                if actualUnderlying == nil {
                    return false
                }
                let expectedInner = expectedOpenClr.GetGenericArguments()[0]
                if expectedInner.IsGenericParameter {
                    return MatchesOpenLeafTypeParameterConstraint(
                        actualUnderlying,
                        expectedInner,
                        GenericParameterAttributes.None,
                        invariantContext: true,
                        deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                    )
                }
                let expectedInnerSym TypeSymbol? = if expectedAnnotatedSym != nil &&
                    expectedAnnotatedSym.StripTopLevelPlatform().TryGetValueNullableUnderlying(out var expUnderlying) {
                    expUnderlying
                } else {
                    default(TypeSymbol?)
                }
                if expectedInner.ContainsGenericParameters {
                    return MatchesOpenGenericOrArraySlot(
                        actualUnderlying,
                        expectedInner,
                        expectedInnerSym,
                        GenericParameterAttributes.None,
                        invariantContext: true,
                        visitedTypeParams: visitedTypeParams,
                        depth: depth + 1,
                        deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                    )
                }
                if expectedInnerSym != nil {
                    return IsProjectedConstraintArgumentCompatible(
                        actualUnderlying,
                        expectedInnerSym,
                        GenericParameterAttributes.None
                    )
                }
                return true
            }
            // Structural match for `ValueTuple<...>`: must be a tuple of matching arity; validate closed elements (#6388).
            if subFullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true {
                let actualBare = PlatformTypeSymbol.StripTopLevel(actualSym)
                if actualBare is TypeParameterSymbol tpTup {
                    return CanTypeParameterInstantiateOpenGeneric(
                        tpTup,
                        expectedOpenClr,
                        expectedAnnotatedSym,
                        subDef,
                        visitedTypeParams,
                        depth
                    )
                }
                let actualElems = FlattenSymbolicValueTupleElems(actualBare)
                let expectedClrElems = FlattenClrValueTupleArgs(expectedOpenClr)
                if actualElems == nil || actualElems.Count != expectedClrElems.Count {
                    return false
                }
                let expectedSymElems = FlattenSymbolicValueTupleElems(expectedAnnotatedSym)
                for var k = 0; k < expectedClrElems.Count; k++ {
                    let expSym TypeSymbol? = if expectedSymElems != nil && k < expectedSymElems.Count {
                        expectedSymElems[k]
                    } else {
                        default(TypeSymbol?)
                    }
                    if expectedClrElems[k].IsGenericParameter {
                        if !MatchesOpenLeafTypeParameterConstraint(
                            actualElems[k],
                            expectedClrElems[k],
                            GenericParameterAttributes.None,
                            invariantContext: true,
                            checkNotNullConstraint: !deferAnnotatedNullabilityChecks &&
                                expSym != nil &&
                                !expSym.IsStatedNullable,
                            deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                        ) {
                            return false
                        }
                        continue
                    }
                    if expectedClrElems[k].ContainsGenericParameters {
                        if !MatchesOpenGenericOrArraySlot(
                            actualElems[k],
                            expectedClrElems[k],
                            expSym,
                            GenericParameterAttributes.None,
                            invariantContext: true,
                            visitedTypeParams: visitedTypeParams,
                            depth: depth + 1,
                            deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                        ) {
                            return false
                        }
                    } else if expSym != nil {
                        if !IsProjectedConstraintArgumentCompatible(
                            actualElems[k],
                            expSym,
                            GenericParameterAttributes.None
                        ) {
                            return false
                        }
                    } else if !IsErasedForDependentCheck(actualElems[k]) &&
                        actualElems[k].ClrType is {} aClr &&
                        !MatchesClosedClrConstraintArgument(
                        aClr,
                        expectedClrElems[k],
                        GenericParameterAttributes.None
                    ) {
                        return false
                    }
                }
                return true
            }
            if varMask == GenericParameterAttributes.None {
                let actualBare = if subDef.IsValueType {
                    PlatformTypeSymbol.StripTopLevel(actualSym)
                } else {
                    UnwrapNullableAndPlatformForProjection(actualSym)
                }
                if actualBare is TypeParameterSymbol tpGen {
                    return CanTypeParameterInstantiateOpenGeneric(
                        tpGen,
                        expectedOpenClr,
                        expectedAnnotatedSym,
                        subDef,
                        visitedTypeParams,
                        depth
                    )
                }
                let actualSubOpen = TryGetGenericOpenDefinition(actualSym)
                if actualSubOpen == nil || !SameOpenDefinitionName(actualSubOpen, subDef) {
                    return false
                }
            }
            let subExpectedArgs = if expectedAnnotatedSym != nil {
                GSharp
                    .Core
                    .CodeAnalysis
                    .Binding
                    .Binder
                    .GetClrSlotAlignedArguments(PlatformTypeSymbol.StripTopLevel(expectedAnnotatedSym))
            } else {
                default(ImmutableArray[TypeSymbol])
            }
            return MatchesPartialOpenSymbolicConstraint(
                actualSym,
                subDef,
                subDef.GetGenericArguments(),
                expectedOpenClr.GetGenericArguments(),
                subExpectedArgs,
                invariantContext: invariantContext || varMask == GenericParameterAttributes.None || subDef.IsValueType,
                visitedTypeParams: visitedTypeParams,
                depth: depth + 1,
                deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
            )
        }
        if expectedOpenClr.IsGenericType && varMask == GenericParameterAttributes.Contravariant {
            let unwrapped = UnwrapNullableAndPlatformForProjection(actualSym)
            if unwrapped == nil {
                return true
            }
            if unwrapped is TypeParameterSymbol tpContra {
                return CanTypeParameterInstantiateOpenGeneric(
                    tpContra,
                    expectedOpenClr,
                    expectedAnnotatedSym,
                    expectedOpenClr.GetGenericTypeDefinition(),
                    visitedTypeParams,
                    depth,
                    allowSupertypeInstantiation: true
                )
            }
            return MatchesProjectedSupertypeOfOpenGeneric(
                expectedOpenClr,
                expectedAnnotatedSym,
                unwrapped,
                visitedTypeParams,
                depth,
                deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
            )
        }
        return true
    }

    private func TryExtractGenericTargetInfo(
        unwrapped TypeSymbol?,
        out openFullName string?,
        out targetArgs ImmutableArray[TypeSymbol]
    ) bool {
        openFullName = nil
        targetArgs = default(ImmutableArray[TypeSymbol])
        if unwrapped == nil {
            return false
        }
        if unwrapped is SequenceTypeSymbol seq {
            openFullName = "System.Collections.Generic.IEnumerable`1"
            targetArgs = ImmutableArray.Create[TypeSymbol](seq.ElementType)
            return true
        }
        if unwrapped is AsyncSequenceTypeSymbol asyncSeq {
            openFullName = "System.Collections.Generic.IAsyncEnumerable`1"
            targetArgs = ImmutableArray.Create[TypeSymbol](asyncSeq.ElementType)
            return true
        }
        if TryGetGenericOpenDefinition(unwrapped) is {} openDef {
            openFullName = openDef.FullName
            targetArgs = GSharp.Core.CodeAnalysis.Binding.Binder.GetClrSlotAlignedArguments(unwrapped)
            return true
        }
        return false
    }

    private func TryMatchNonArraySupertypeOfOpenArray(
        unwrapped TypeSymbol?,
        expectedOpenClr Type,
        expectedAnnotatedSym TypeSymbol?,
        visitedTypeParams HashSet[TypeParameterSymbol]?,
        depth int32,
        out matched bool,
        deferAnnotatedNullabilityChecks bool = false
    ) bool {
        matched = false
        if unwrapped == nil {
            matched = true
            return true
        }
        if expectedOpenClr.IsSZArray &&
            TryExtractGenericTargetInfo(unwrapped, out var ifaceFullName, out var actualArgs) &&
            IsSzArrayGenericInterfaceName(ifaceFullName) {
            let expectedElem = expectedOpenClr.GetElementType()
            if expectedElem == nil || actualArgs.IsDefaultOrEmpty {
                matched = true
                return true
            }
            let expectedElemSym TypeSymbol? = if expectedAnnotatedSym?.GetElementPositions() is {Length: 1} elemPos {
                elemPos[0]
            } else {
                default(TypeSymbol?)
            }
            let actualElemSym = actualArgs[0]
            if expectedElem.IsGenericParameter {
                matched = MatchesOpenLeafTypeParameterConstraint(
                    actualElemSym,
                    expectedElem,
                    GenericParameterAttributes.Contravariant,
                    invariantContext: false,
                    checkNotNullConstraint: !deferAnnotatedNullabilityChecks &&
                        expectedElemSym != nil &&
                        !expectedElemSym.IsStatedNullable,
                    deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                )
                return true
            }
            if expectedElem.ContainsGenericParameters {
                matched = MatchesOpenGenericOrArraySlot(
                    actualElemSym,
                    expectedElem,
                    expectedElemSym,
                    GenericParameterAttributes.Contravariant,
                    invariantContext: false,
                    visitedTypeParams: visitedTypeParams,
                    depth: depth + 1,
                    deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                )
            } else if expectedElemSym != nil {
                matched = IsProjectedConstraintArgumentCompatible(
                    actualElemSym,
                    expectedElemSym,
                    GenericParameterAttributes.Contravariant
                )
            } else if !IsErasedForDependentCheck(actualElemSym) && actualElemSym.ClrType is {} aClr {
                matched = MatchesClosedClrConstraintArgument(
                    aClr,
                    expectedElem,
                    GenericParameterAttributes.Contravariant
                )
            } else {
                matched = true
            }
            return true
        }
        if unwrapped.ClrType is {IsGenericType: false} clr {
            let fn = clr.FullName
            if fn == "System.Object" ||
                fn == "System.Array" ||
                fn == "System.ICloneable" ||
                fn == "System.Collections.IStructuralComparable" ||
                fn == "System.Collections.IStructuralEquatable" ||
                fn == "System.Collections.IEnumerable" ||
                fn == "System.Collections.ICollection" ||
                fn == "System.Collections.IList" {
                matched = true
                return true
            }
        }
        return false
    }

    private func SubstituteOpenGenericParams(type Type, parameters[]Type, arguments[]Type) Type {
        if type.IsGenericParameter {
            let idx = IndexOfGenericParameter(parameters, type)
            return if idx >= 0 && idx < arguments.Length {
                arguments[idx]
            } else {
                type
            }
        }
        if type.IsArray && type.GetElementType() is {} elem {
            let subElem = SubstituteOpenGenericParams(elem, parameters, arguments)
            if subElem == elem {
                return type
            }
            let rank = type.GetArrayRank()
            return if type.IsSZArray {
                subElem.MakeArrayType()
            } else {
                subElem.MakeArrayType(rank)
            }
        }
        if type.IsGenericType && !type.IsGenericTypeDefinition {
            let args = type.GetGenericArguments()
            var changed = false
            for var i = 0; i < args.Length; i++ {
                let rewritten = SubstituteOpenGenericParams(args[i], parameters, arguments)
                if !object.ReferenceEquals(rewritten, args[i]) {
                    args[i] = rewritten
                    changed = true
                }
            }
            if changed {
                return type.GetGenericTypeDefinition().MakeGenericType(args)
            }
        }
        return type
    }

    private func MatchesProjectedSupertypeOfOpenGeneric(
        expectedOpenClr Type,
        expectedAnnotatedSym TypeSymbol?,
        targetSym TypeSymbol,
        visitedTypeParams HashSet[TypeParameterSymbol]?,
        depth int32,
        deferAnnotatedNullabilityChecks bool = false
    ) bool {
        let unwrappedTarget = UnwrapNullableAndPlatformForProjection(targetSym)
        if unwrappedTarget == nil {
            return true
        }
        if unwrappedTarget.ClrType is {} directClr && ClrTypeUtilities.AreSame(directClr, typeof(object)) {
            return true
        }
        let isGenericTarget = TryExtractGenericTargetInfo(unwrappedTarget, out var targetDefName, out var targetArgs)
        let nonGenericTargetClr Type? = if isGenericTarget {
            nil
        } else {
            unwrappedTarget.ClrType
        }
        if !isGenericTarget && nonGenericTargetClr == nil {
            return false
        }
        let subDef = if expectedOpenClr.IsGenericType {
            expectedOpenClr.GetGenericTypeDefinition()
        } else {
            expectedOpenClr
        }
        let subParams = if subDef.IsGenericTypeDefinition {
            subDef.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        let expClrArgs = if expectedOpenClr.IsGenericType {
            expectedOpenClr.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        let expSymArgs = if expectedAnnotatedSym != nil {
            GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .GetClrSlotAlignedArguments(PlatformTypeSymbol.StripTopLevel(expectedAnnotatedSym))
        } else {
            default(ImmutableArray[TypeSymbol])
        }
        let annotatedSups = if isGenericTarget && expectedAnnotatedSym != nil && targetDefName != nil {
            CollectProjectedAnnotatedSupertypes(expectedAnnotatedSym, targetDefName)
        } else {
            default(List[ImmutableArray[TypeSymbol]]?)
        }
        let MatchesSupertype = func (sup Type) bool {
            if !isGenericTarget {
                return !sup.IsGenericType && SameOpenDefinitionName(sup, nonGenericTargetClr)
            }
            if !sup.IsGenericType {
                return false
            }
            let supDef = sup.GetGenericTypeDefinition()
            if !string.Equals(supDef.FullName, targetDefName, StringComparison.Ordinal) {
                return false
            }
            let supRawArgs = sup.GetGenericArguments()
            if targetArgs.IsDefaultOrEmpty || supRawArgs.Length != targetArgs.Length {
                return true
            }
            let projClrArgs = supRawArgs.Select((a Type) -> SubstituteOpenGenericParams(a, subParams, expClrArgs))
                .ToArray()
            var matchedAnnArgs = default(ImmutableArray[TypeSymbol])
            if annotatedSups != nil && annotatedSups.Count == 1 && annotatedSups[0].Length == supRawArgs.Length {
                matchedAnnArgs = annotatedSups[0]
            } else if annotatedSups != nil && annotatedSups.Count > 1 {
                for candAnn in annotatedSups {
                    if candAnn.Length != supRawArgs.Length {
                        continue
                    }
                    var compat = true
                    for var m = 0; m < projClrArgs.Length; m++ {
                        if !AnnotatedArgMatchesProjectedClrShape(candAnn[m], projClrArgs[m]) {
                            compat = false
                            break
                        }
                    }
                    if compat {
                        matchedAnnArgs = candAnn
                        break
                    }
                }
            }
            let supParams = supDef.GetGenericArguments()
            for var k = 0; k < supRawArgs.Length; k++ {
                let rawArg = supRawArgs[k]
                let projClrArg = projClrArgs[k]
                var projSymArg TypeSymbol? = if !matchedAnnArgs.IsDefaultOrEmpty && k < matchedAnnArgs.Length {
                    matchedAnnArgs[k]
                } else {
                    default(TypeSymbol?)
                }
                if projSymArg == nil && rawArg.IsGenericParameter && !expSymArgs.IsDefaultOrEmpty {
                    let pIdx = IndexOfGenericParameter(subParams, rawArg)
                    if pIdx >= 0 && pIdx < expSymArgs.Length {
                        projSymArg = expSymArgs[pIdx]
                    }
                } else if projSymArg == nil &&
                    expectedAnnotatedSym != nil &&
                    rawArg.IsGenericType &&
                    SameOpenDefinitionName(rawArg, subDef) {
                    let selfArgs = rawArg.GetGenericArguments()
                    var isIdentitySelf = selfArgs.Length == subParams.Length
                    for var s = 0; isIdentitySelf && s < selfArgs.Length; s++ {
                        if IndexOfGenericParameter(subParams, selfArgs[s]) != s {
                            isIdentitySelf = false
                        }
                    }
                    if isIdentitySelf {
                        projSymArg = PlatformTypeSymbol.StripTopLevel(expectedAnnotatedSym)
                    }
                }
                let rawVar = if k < supParams.Length {
                    supParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                } else {
                    GenericParameterAttributes.None
                }
                let flippedVar = switch rawVar {
                    case GenericParameterAttributes.Covariant: GenericParameterAttributes.Contravariant
                    case GenericParameterAttributes.Contravariant: GenericParameterAttributes.Covariant
                    default: GenericParameterAttributes.None
                }
                let targetArg = targetArgs[k]
                if projClrArg.IsGenericParameter {
                    if !MatchesOpenLeafTypeParameterConstraint(
                        targetArg,
                        projClrArg,
                        flippedVar,
                        invariantContext: flippedVar == GenericParameterAttributes.None,
                        checkNotNullConstraint: !deferAnnotatedNullabilityChecks &&
                            projSymArg != nil &&
                            !projSymArg.IsStatedNullable,
                        deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                    ) {
                        return false
                    }
                    continue
                }
                if projClrArg.ContainsGenericParameters {
                    if !MatchesOpenGenericOrArraySlot(
                        targetArg,
                        projClrArg,
                        projSymArg,
                        flippedVar,
                        invariantContext: flippedVar == GenericParameterAttributes.None,
                        visitedTypeParams: visitedTypeParams,
                        depth: depth + 1,
                        deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks
                    ) {
                        return false
                    }
                } else if projSymArg != nil {
                    if !IsProjectedConstraintArgumentCompatible(targetArg, projSymArg, flippedVar) {
                        return false
                    }
                } else if !IsErasedForDependentCheck(targetArg) && targetArg.ClrType is {} targetArgClr {
                    if !MatchesClosedClrConstraintArgument(targetArgClr, projClrArg, flippedVar) {
                        return false
                    }
                } else if !(UnwrapNullableAndPlatformForProjection(targetArg) is TypeParameterSymbol) &&
                    (
                    flippedVar == GenericParameterAttributes.None ||
                        flippedVar == GenericParameterAttributes.Contravariant
                ) {
                    return false
                }
            }
            return true
        }
        try {
            var cur Type? = subDef
            while cur != nil {
                if MatchesSupertype(cur) {
                    return true
                }
                cur = ClrTypeUtilities.SafeGetBaseType(cur)
            }
            for iface in ClrTypeUtilities.SafeGetInterfaces(subDef) {
                if MatchesSupertype(iface) {
                    return true
                }
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
        return false
    }

    private func AnnotatedArgMatchesProjectedClrShape(annSym TypeSymbol, projClr Type) bool {
        if projClr.IsGenericParameter {
            return true
        }
        let unwrapped = UnwrapNullableAndPlatformForProjection(annSym)
        if unwrapped == nil {
            return false
        }
        if projClr.IsArray {
            if unwrapped is TypeParameterSymbol {
                return false
            }
            let annElem = TryGetMatchingArrayElementType(unwrapped, projClr)
            return annElem != nil && projClr.GetElementType() is {} pe &&
                AnnotatedArgMatchesProjectedClrShape(annElem, pe)
        }
        if projClr.IsGenericType {
            let projDef = projClr.GetGenericTypeDefinition()
            if projDef.FullName == "System.Nullable`1" {
                let annBare = PlatformTypeSymbol.StripTopLevel(annSym)
                let annUnderlying TypeSymbol? = if annBare.TryGetValueNullableUnderlying(out var vUnder) {
                    vUnder
                } else if annBare.ClrType is {} vClr && NullableLifting.IsValueTypeNullableClr(vClr) {
                    TypeSymbol.FromClrTypeWithoutNullability(
                        vClr.GetGenericArguments()[0],
                        NullabilityFreeReason.TypeStructure
                    )
                } else {
                    default(TypeSymbol?)
                }
                return annUnderlying != nil &&
                    AnnotatedArgMatchesProjectedClrShape(annUnderlying, projClr.GetGenericArguments()[0])
            }
            if projDef.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) == true {
                let annElems = FlattenSymbolicValueTupleElems(PlatformTypeSymbol.StripTopLevel(annSym))
                let projElems = FlattenClrValueTupleArgs(projClr)
                if annElems == nil || annElems.Count != projElems.Count {
                    return false
                }
                for var t = 0; t < projElems.Count; t++ {
                    if !AnnotatedArgMatchesProjectedClrShape(annElems[t], projElems[t]) {
                        return false
                    }
                }
                return true
            }
            if !TryExtractGenericTargetInfo(unwrapped, out var annDefName, out var annArgs) || !string.Equals(
                annDefName,
                projDef.FullName,
                StringComparison.Ordinal
            ) {
                return false
            }
            let projArgs = projClr.GetGenericArguments()
            if annArgs.IsDefaultOrEmpty || annArgs.Length != projArgs.Length {
                return true
            }
            for var i = 0; i < projArgs.Length; i++ {
                if !AnnotatedArgMatchesProjectedClrShape(annArgs[i], projArgs[i]) {
                    return false
                }
            }
            return true
        }
        return unwrapped.ClrType is {} annClr && ClrTypeUtilities.AreSame(annClr, projClr)
    }

    private func OpenGenericDefinitionHasPublicParameterlessConstructor(subDef Type) bool {
        if subDef.IsValueType {
            return true
        }
        if subDef.IsInterface || subDef.IsAbstract {
            return false
        }
        try {
            return subDef.GetConstructor(Type.EmptyTypes) is {IsPublic: true}
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
    }

    private func OpenValueTypeMayBeUnmanaged(openValueType Type, visitedTypes HashSet[Type]? = nil) bool {
        if openValueType.IsGenericParameter {
            let seenGp = HashSet[Type](TypeIdentityComparer.Instance)
            let stack = Stack[Type]()
            stack.Push(openValueType)
            try {
                while stack.Count > 0 {
                    let gp = stack.Pop()
                    if !seenGp.Add(gp) {
                        continue
                    }
                    if object.ReferenceEquals(gp, openValueType) &&
                        (gp.GenericParameterAttributes & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
                        return false
                    }
                    for gpBound in gp.GetGenericParameterConstraints() {
                        if gpBound.IsGenericParameter {
                            stack.Push(gpBound)
                        } else if !gpBound.IsInterface && !ClrTypeUtilities.AreSame(gpBound, typeof(object)) &&
                            !ClrTypeUtilities.AreSame(gpBound, typeof(ValueType)) && !ClrTypeUtilities.AreSame(
                            gpBound,
                            typeof(Enum)
                        ) {
                            return false
                        }
                    }
                }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                return true
            }
            return true
        }
        if openValueType.IsPointer ||
            openValueType.IsFunctionPointer ||
            openValueType.IsUnmanagedFunctionPointer ||
            openValueType.IsPrimitive ||
            openValueType.IsEnum {
            return true
        }
        if !openValueType.IsValueType {
            return false
        }
        let seen = visitedTypes ?? HashSet[Type](TypeIdentityComparer.Instance)
        if !seen.Add(openValueType) {
            return true
        }
        try {
            let fieldOwner = if openValueType.IsGenericType && !openValueType.IsGenericTypeDefinition {
                openValueType.GetGenericTypeDefinition()
            } else {
                openValueType
            }
            let ownerParams = if fieldOwner.IsGenericTypeDefinition {
                fieldOwner.GetGenericArguments()
            } else {
                Array.Empty[Type]()
            }
            let ownerArgs = if openValueType.IsGenericType && !openValueType.IsGenericTypeDefinition {
                openValueType.GetGenericArguments()
            } else {
                Array.Empty[Type]()
            }
            for field in fieldOwner.GetFields(
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
            ) {
                let rawFieldType = field.FieldType
                let fieldType = if ownerParams.Length > 0 && ownerArgs.Length == ownerParams.Length {
                    SubstituteOpenGenericParams(rawFieldType, ownerParams, ownerArgs)
                } else {
                    rawFieldType
                }
                if !OpenValueTypeMayBeUnmanaged(fieldType, seen) {
                    return false
                }
            }
            return true
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        } finally {
            seen.Remove(openValueType)
        }
    }

    private func ClassChainHasConstructibleSupertype(
        expectedOpenClr Type,
        expectedAnnotatedSym TypeSymbol?,
        subDef Type,
        upperBoundDef Type?,
        requiredClrIfaces List[TypeSymbol],
        visitedTypeParams HashSet[TypeParameterSymbol]?,
        depth int32
    ) bool {
        if subDef.IsInterface {
            return upperBoundDef == nil && requiredClrIfaces.Count == 0
        }
        let subParams = if subDef.IsGenericTypeDefinition {
            subDef.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        let expClrArgs = if expectedOpenClr.IsGenericType {
            expectedOpenClr.GetGenericArguments()
        } else {
            Array.Empty[Type]()
        }
        try {
            var cur Type? = subDef
            var curSym TypeSymbol? = expectedAnnotatedSym
            while cur != nil {
                let curDef = if cur.IsGenericType && !cur.IsGenericTypeDefinition {
                    cur.GetGenericTypeDefinition()
                } else {
                    cur
                }
                let curSubst = if object.ReferenceEquals(cur, subDef) {
                    expectedOpenClr
                } else if subParams.Length > 0 && expClrArgs.Length == subParams.Length {
                    SubstituteOpenGenericParams(cur, subParams, expClrArgs)
                } else {
                    cur
                }
                if OpenGenericDefinitionHasPublicParameterlessConstructor(curDef) {
                    var allIfaces = true
                    for reqIface in requiredClrIfaces {
                        if !MatchesProjectedSupertypeOfOpenGeneric(
                            curSubst,
                            curSym,
                            reqIface,
                            visitedTypeParams,
                            depth + 1
                        ) {
                            allIfaces = false
                            break
                        }
                    }
                    if allIfaces {
                        return true
                    }
                }
                if upperBoundDef != nil && SameOpenDefinitionName(curDef, upperBoundDef) {
                    return false
                }
                let nextCur = ClrTypeUtilities.SafeGetBaseType(cur)
                var nextSym TypeSymbol? = nil
                if nextCur != nil && curSym != nil {
                    let nextDef = if nextCur.IsGenericType && !nextCur.IsGenericTypeDefinition {
                        nextCur.GetGenericTypeDefinition()
                    } else {
                        nextCur
                    }
                    try {
                        for rel in MemberLookup.GetClrRelationshipTypeSymbols(
                            PlatformTypeSymbol.StripTopLevel(curSym)
                        ) {
                            let relDef = TryGetGenericOpenDefinition(rel) ?? UnwrapNullableAndPlatformForProjection(
                                rel
                            )?.ClrType
                            if relDef != nil && SameOpenDefinitionName(relDef, nextDef) {
                                nextSym = PlatformTypeSymbol.StripTopLevel(rel)
                                break
                            }
                        }
                    } catch (ex Exception) when IsMetadataLoadFailure(ex) ||
                        ex is System.IO.InvalidDataException ||
                        ex is System.IO.IOException ||
                        ex is BadImageFormatException ||
                        ex is NotSupportedException {
                        // Fall back to CLR-only ancestor validation when relationship annotations are unavailable.

                    }
                }
                cur = nextCur
                curSym = nextSym
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
        return false
    }

    private func CollectProjectedAnnotatedSupertypes(expectedAnnotatedSym TypeSymbol, targetDefName string) List[
        ImmutableArray[TypeSymbol]
    ] {
        let matches = List[ImmutableArray[TypeSymbol]]()
        let root = PlatformTypeSymbol.StripTopLevel(expectedAnnotatedSym)
        let queue = Queue[(TypeSymbol, ImmutableHashSet[Type])]()
        let seenSymbols = HashSet[string](StringComparer.Ordinal)
        let SymbolKey = func (sym TypeSymbol) string {
            let fullName = TryGetGenericOpenDefinition(sym)?.FullName ?? UnwrapNullableAndPlatformForProjection(sym)
                ?.ClrType
                ?.FullName ??
                ""
            return fullName + "|" + SymbolDisplay.FormatTypeWithInnerNullability(sym)
        }
        seenSymbols.Add(SymbolKey(root))
        queue.Enqueue((root, ImmutableHashSet.Create[Type](TypeIdentityComparer.Instance)))
        while queue.Count > 0 {
            let entry = queue.Dequeue()
            let cur = entry.Item1
            let ancestors = entry.Item2
            if TryExtractGenericTargetInfo(cur, out var curDefName, out var curArgs) && string.Equals(
                curDefName,
                targetDefName,
                StringComparison.Ordinal
            ) &&
                !curArgs.IsDefaultOrEmpty {
                matches.Add(curArgs)
            }
            let curDef = TryGetGenericOpenDefinition(cur) ?? UnwrapNullableAndPlatformForProjection(cur)?.ClrType
            if curDef != nil && ancestors.Contains(curDef) {
                continue
            }
            let nextAncestors = if curDef != nil {
                ancestors.Add(curDef)
            } else {
                ancestors
            }
            try {
                for rel in MemberLookup.GetClrRelationshipTypeSymbols(cur) {
                    let stripped = PlatformTypeSymbol.StripTopLevel(rel)
                    if seenSymbols.Add(SymbolKey(stripped)) {
                        queue.Enqueue((stripped, nextAncestors))
                    }
                }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) ||
                ex is System.IO.InvalidDataException ||
                ex is System.IO.IOException ||
                ex is BadImageFormatException ||
                ex is NotSupportedException {
                // Ignore incomplete metadata during annotation enrichment; CLR projection remains authoritative.

            }
        }
        return matches
    }

    private func CanTypeParameterInstantiateOpenArray(
        tp TypeParameterSymbol,
        expectedOpenClr Type,
        expectedAnnotatedSym TypeSymbol?,
        visitedTypeParams HashSet[TypeParameterSymbol]?,
        depth int32,
        allowSupertypeInstantiation bool = false
    ) bool {
        if visitedTypeParams != nil && visitedTypeParams.Contains(tp) {
            return true
        }
        if TypeParameterHasValueTypeConstraint(tp) {
            return false
        }
        let nextVisited = visitedTypeParams ?? HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
        nextVisited.Add(tp)
        try {
            for p in GSharp.Core.CodeAnalysis.Binding.Binder.EnumerateForwardedParameterChain(tp) {
                if !allowSupertypeInstantiation && object.ReferenceEquals(p, tp) && p.HasDefaultConstructorConstraint {
                    return false
                }
                if p.InterfaceConstraint != nil {
                    return false
                }
                if p.ClrInterfaceConstraint is {} clrIface {
                    if allowSupertypeInstantiation && tp.HasDefaultConstructorConstraint {
                        return false
                    }
                    if !TryMatchNonArraySupertypeOfOpenArray(
                        UnwrapNullableAndPlatformForProjection(clrIface),
                        expectedOpenClr,
                        expectedAnnotatedSym,
                        nextVisited,
                        depth + 1,
                        out var ifaceOk
                    ) ||
                        !ifaceOk {
                        return false
                    }
                }
                let classBound = UnwrapNullableAndPlatformForProjection(p.ClassConstraint)
                if classBound != nil && !(classBound is TypeParameterSymbol) {
                    if allowSupertypeInstantiation &&
                        tp.HasDefaultConstructorConstraint &&
                        (classBound.ClrType is not{} cb || !ClrTypeUtilities.AreSame(cb, typeof(object))) {
                        return false
                    }
                    if !TryMatchNonArraySupertypeOfOpenArray(
                        classBound,
                        expectedOpenClr,
                        expectedAnnotatedSym,
                        nextVisited,
                        depth + 1,
                        out var classOk
                    ) ||
                        !classOk {
                        return false
                    }
                }
            }
            return true
        } finally {
            nextVisited.Remove(tp)
        }
    }

    private func CanTypeParameterInstantiateOpenGeneric(
        tp TypeParameterSymbol,
        expectedOpenClr Type,
        expectedAnnotatedSym TypeSymbol?,
        subDef Type,
        visitedTypeParams HashSet[TypeParameterSymbol]?,
        depth int32,
        allowSupertypeInstantiation bool = false
    ) bool {
        if visitedTypeParams != nil && visitedTypeParams.Contains(tp) {
            return true
        }
        if subDef.IsValueType {
            if GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(tp) {
                return false
            }
            if subDef.FullName == "System.Nullable`1" && TypeParameterHasValueTypeConstraint(tp) {
                return false
            }
        } else if TypeParameterHasValueTypeConstraint(tp) {
            return false
        }
        let nextVisited = visitedTypeParams ?? HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
        nextVisited.Add(tp)
        try {
            var requiredClassBound Type? = nil
            var requiredClrIfaces List[TypeSymbol]? = nil
            for p in GSharp.Core.CodeAnalysis.Binding.Binder.EnumerateForwardedParameterChain(tp) {
                if subDef.IsValueType && p.HasUnmanagedConstraint && !OpenValueTypeMayBeUnmanaged(expectedOpenClr) {
                    return false
                }
                if !allowSupertypeInstantiation && object.ReferenceEquals(p, tp) &&
                    p.HasDefaultConstructorConstraint &&
                    !OpenGenericDefinitionHasPublicParameterlessConstructor(subDef) {
                    return false
                }
                if p.InterfaceConstraint != nil {
                    return false
                }
                if p.ClrInterfaceConstraint is {} clrIface {
                    if !MatchesProjectedSupertypeOfOpenGeneric(
                        expectedOpenClr,
                        expectedAnnotatedSym,
                        clrIface,
                        nextVisited,
                        depth + 1
                    ) {
                        return false
                    }
                    if allowSupertypeInstantiation && tp.HasDefaultConstructorConstraint {
                        requiredClrIfaces ??= List[TypeSymbol]()
                        requiredClrIfaces.Add(clrIface)
                    }
                }
                let classBound = UnwrapNullableAndPlatformForProjection(p.ClassConstraint)
                if classBound != nil && !(classBound is TypeParameterSymbol) {
                    if !MatchesProjectedSupertypeOfOpenGeneric(
                        expectedOpenClr,
                        expectedAnnotatedSym,
                        classBound,
                        nextVisited,
                        depth + 1
                    ) {
                        return false
                    }
                    if allowSupertypeInstantiation && tp.HasDefaultConstructorConstraint && requiredClassBound == nil {
                        let classBoundTarget = TryGetGenericOpenDefinition(classBound) ?? classBound.ClrType
                        if classBoundTarget != nil && !ClrTypeUtilities.AreSame(classBoundTarget, typeof(object)) {
                            requiredClassBound = classBoundTarget
                        }
                    }
                }
            }
            if allowSupertypeInstantiation &&
                tp.HasDefaultConstructorConstraint &&
                (requiredClassBound != nil || (requiredClrIfaces != nil && requiredClrIfaces.Count > 0)) &&
                !ClassChainHasConstructibleSupertype(
                expectedOpenClr,
                expectedAnnotatedSym,
                subDef,
                requiredClassBound,
                requiredClrIfaces ?? List[TypeSymbol](),
                nextVisited,
                depth + 1
            ) {
                return false
            }
            return true
        } finally {
            nextVisited.Remove(tp)
        }
    }

    internal func TryGetMatchingArrayElementType(unwrapped TypeSymbol?, pattern Type) TypeSymbol? {
        if unwrapped == nil {
            return nil
        }
        if pattern.IsSZArray {
            return switch unwrapped {
                case slice is SliceTypeSymbol: slice.ElementType
                case arr is ArrayTypeSymbol: arr.ElementType
                case metaArr is MetadataArrayTypeSymbol{IsVector: true}: metaArr.ElementType
                case _ when unwrapped.ClrType is {IsSZArray: true} && unwrapped.GetElementPositions() is [
                    var annotatedSzElem
                ]: annotatedSzElem
                case _ when unwrapped.ClrType is {IsSZArray: true} clrSz && clrSz.GetElementType() is {} eClr:
                TypeSymbol.FromClrTypeWithoutNullability(eClr, NullabilityFreeReason.TypeStructure)
                default: default(TypeSymbol?)
            }
        }
        let rank = pattern.GetArrayRank()
        if rank == 1 && unwrapped is MetadataArrayTypeSymbol{IsVector: false} nonVec {
            return nonVec.ElementType
        }
        if unwrapped is RectangularArrayTypeSymbol rect && rect.Rank == rank {
            return rect.ElementType
        }
        if unwrapped.ClrType is {IsArray: true, IsSZArray: false} multiClr && multiClr.GetArrayRank() == rank {
            if unwrapped.GetElementPositions() is [var annotatedNonVecElem] {
                return annotatedNonVecElem
            }
            if multiClr.GetElementType() is {} mElemClr {
                return TypeSymbol.FromClrTypeWithoutNullability(mElemClr, NullabilityFreeReason.TypeStructure)
            }
        }
        return nil
    }

    private func SameTypeSymbolAndClosedClrIgnoringRefNullability(actualArg TypeSymbol, expectedClr Type) bool {
        if IsErasedForDependentCheck(actualArg) {
            return false
        }
        let expectedSym = TypeSymbol.FromClrTypeWithoutNullability(expectedClr, NullabilityFreeReason.TypeStructure)
        return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(actualArg, expectedSym)
    }

    private func IsClosedClrTypeAssignableToTypeSymbol(closedClr Type, targetSym TypeSymbol, depth int32 = 0) bool {
        if depth > 64 {
            return true
        }
        if targetSym.StripTopLevelPlatform() is TypeParameterSymbol {
            return !closedClr.IsValueType && !IsKnownValueTypeForVariance(targetSym)
        }
        if SameTypeSymbolAndClosedClrIgnoringRefNullability(targetSym, closedClr) {
            return true
        }
        let unwrappedTarget = UnwrapNullableAndPlatformForProjection(targetSym)
        if unwrappedTarget == nil {
            return true
        }
        if unwrappedTarget == TypeSymbol.Object {
            return !closedClr.IsValueType
        }
        try {
            if !(unwrappedTarget is StructSymbol or InterfaceSymbol) &&
                !IsErasedForDependentCheck(targetSym) &&
                unwrappedTarget.ClrType is {} targetClr {
                return ClrTypeUtilities.IsAssignableByName(targetClr, closedClr)
            }
            if closedClr.IsArray && closedClr.GetElementType() is {} closedElem &&
                TryGetMatchingArrayElementType(unwrappedTarget, closedClr) is {} targetElem {
                return !closedElem.IsValueType &&
                    !IsKnownValueTypeForVariance(targetElem) &&
                    IsClosedClrTypeAssignableToTypeSymbol(closedElem, targetElem, depth + 1)
            }
            if TypeSymbol.ContainsTypeParameter(targetSym) &&
                !closedClr.IsValueType &&
                TryExtractGenericTargetInfo(unwrappedTarget, out var targetOpenName, out var targetArgs) &&
                targetOpenName != nil &&
                !targetArgs.IsDefaultOrEmpty {
                let MatchesOpenCandidate = func (cand Type) bool {
                    if !cand.IsGenericType {
                        return false
                    }
                    let candDef = cand.GetGenericTypeDefinition()
                    if !string.Equals(candDef.FullName, targetOpenName, StringComparison.Ordinal) {
                        return false
                    }
                    let candArgs = cand.GetGenericArguments()
                    if candArgs.Length != targetArgs.Length {
                        return false
                    }
                    let defParams = candDef.GetGenericArguments()
                    for var k = 0; k < candArgs.Length; k++ {
                        let slotVar = if k < defParams.Length {
                            defParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                        } else {
                            GenericParameterAttributes.None
                        }
                        if slotVar == GenericParameterAttributes.None || candArgs[k].IsValueType {
                            if !CanOpenSlotMatchClosedClr(
                                targetArgs[k],
                                candArgs[k],
                                GenericParameterAttributes.None,
                                depth + 1
                            ) {
                                return false
                            }
                        } else if slotVar == GenericParameterAttributes.Covariant {
                            if !IsClosedClrTypeAssignableToTypeSymbol(candArgs[k], targetArgs[k], depth + 1) {
                                return false
                            }
                        } else {
                            if !CanOpenSlotMatchClosedClr(
                                targetArgs[k],
                                candArgs[k],
                                GenericParameterAttributes.Covariant,
                                depth + 1
                            ) {
                                return false
                            }
                        }
                    }
                    return true
                }
                var cur Type? = closedClr
                while cur != nil {
                    if MatchesOpenCandidate(cur) {
                        return true
                    }
                    cur = ClrTypeUtilities.SafeGetBaseType(cur)
                }
                for iface in ClrTypeUtilities.SafeGetInterfaces(closedClr) {
                    if MatchesOpenCandidate(iface) {
                        return true
                    }
                }
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
        return false
    }

    private func HasConcretePublicParameterlessConstructor(sym TypeSymbol) bool {
        let unwrapped = UnwrapNullableAndPlatformForProjection(sym)
        if unwrapped == nil {
            return false
        }
        if unwrapped == TypeSymbol.Object {
            return true
        }
        if unwrapped is StructSymbol userAgg {
            if !userAgg.IsClass {
                return !NullableLifting.IsAnyValueTypeNullable(sym)
            }
            if userAgg.IsAbstract {
                return false
            }
            let ctors = userAgg.EffectiveExplicitConstructors
            if ctors.IsDefaultOrEmpty {
                return !userAgg.HasPrimaryConstructor || userAgg.PrimaryConstructorParameters.Length == 0
            }
            for ctor in ctors {
                if ctor.Parameters.Length == 0 && ctor.Function.Accessibility == Accessibility.Public {
                    return true
                }
            }
            return false
        }
        if unwrapped is TupleTypeSymbol {
            return !NullableLifting.IsAnyValueTypeNullable(sym)
        }
        if unwrapped is InterfaceSymbol ||
            unwrapped is SliceTypeSymbol or
            ArrayTypeSymbol or
            MetadataArrayTypeSymbol or
            RectangularArrayTypeSymbol {
            return false
        }
        if unwrapped is ImportedTypeSymbol imported {
            if imported.ClrType is {} importedClr && !TypeSymbol.ContainsTypeParameter(imported) {
                if importedClr.IsAbstract || importedClr.IsInterface || importedClr.IsArray {
                    return false
                }
                return GSharp.Core.CodeAnalysis.Binding.Binder.HasDefaultConstructorForConstraint(imported)
            }
            if (imported.OpenDefinition ?? imported.ClrType) is {} openOrClr {
                return OpenGenericDefinitionHasPublicParameterlessConstructor(openOrClr)
            }
            return false
        }
        if unwrapped.ClrType is {} clr && !clr.IsAbstract && !clr.IsInterface && !clr.IsArray {
            return OpenGenericDefinitionHasPublicParameterlessConstructor(clr)
        }
        return false
    }

    private func EnumerateReferenceClassSupertypes(actualArg TypeSymbol) sequence[TypeSymbol] {
        let unwrapped = UnwrapNullableAndPlatformForProjection(actualArg)
        if unwrapped == nil {
            yield break
        }
        var yieldedObject = false
        var startClrSym TypeSymbol? = nil
        if unwrapped is StructSymbol{IsClass: true} userClass {
            for current in userClass.GetHierarchy() {
                yield current
                if startClrSym == nil && current.ImportedBaseType != nil {
                    startClrSym = current.ImportedBaseType
                }
            }
        } else if unwrapped == TypeSymbol.Object {
            yieldedObject = true
            yield TypeSymbol.Object
        } else if !(unwrapped is InterfaceSymbol) &&
            !(
            unwrapped is SliceTypeSymbol or ArrayTypeSymbol or MetadataArrayTypeSymbol or RectangularArrayTypeSymbol
        ) {
            startClrSym = unwrapped
        }
        let visitedSyms = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        let visitedClr = HashSet[Type](TypeIdentityComparer.Instance)
        var cur = startClrSym
        while cur != nil {
            let curUnwrapped = UnwrapNullableAndPlatformForProjection(cur)
            if curUnwrapped == nil || !visitedSyms.Add(curUnwrapped) {
                break
            }
            let curClr Type? = curUnwrapped.ClrType ?? TryGetGenericOpenDefinition(curUnwrapped)
            if curUnwrapped == TypeSymbol.Object ||
                (curClr != nil && ClrTypeUtilities.AreSame(curClr, typeof(object))) {
                yieldedObject = true
                yield TypeSymbol.Object
                break
            }
            if curClr != nil && (curClr.IsInterface || curClr.IsArray || !visitedClr.Add(curClr)) {
                break
            }
            yield curUnwrapped
            var nextBase TypeSymbol? = nil
            for rel in MemberLookup.GetClrRelationshipTypeSymbols(curUnwrapped) {
                let relUnwrapped = UnwrapNullableAndPlatformForProjection(rel)
                if relUnwrapped != nil &&
                    (
                    relUnwrapped == TypeSymbol.Object ||
                        relUnwrapped.ClrType is {IsClass: true} ||
                        TryGetGenericOpenDefinition(relUnwrapped) is {IsClass: true}
                ) {
                    nextBase = relUnwrapped
                    break
                }
            }
            if nextBase == nil && curClr != nil {
                try {
                    if ClrTypeUtilities.SafeGetBaseType(curClr) is {} fbBase {
                        nextBase = TypeSymbol.FromClrTypeWithoutNullability(fbBase, NullabilityFreeReason.TypeStructure)
                    }
                } catch (ex Exception) when IsMetadataLoadFailure(ex) { }
            }
            cur = nextBase
        }
        if !yieldedObject {
            yield TypeSymbol.Object
        }
    }

    private func CanOpenSlotMatchClosedClr(
        actualSlot TypeSymbol,
        expectedSlotClr Type,
        slotVar GenericParameterAttributes,
        depth int32 = 0
    ) bool {
        if depth > 64 || actualSlot == TypeSymbol.Error {
            return true
        }
        let actualBare = actualSlot.StripTopLevelPlatform()
        let unwrappedActual = UnwrapNullableAndPlatformForProjection(actualSlot)
        let actualIsKnownValueType = IsKnownValueTypeForVariance(actualSlot)
        let actualIsKnownRefType = GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(unwrappedActual)
        if actualBare is TypeParameterSymbol {
            if expectedSlotClr.IsValueType {
                return !actualIsKnownRefType
            }
            return !actualIsKnownValueType
        }
        let effVar = if expectedSlotClr.IsValueType || actualIsKnownValueType {
            GenericParameterAttributes.None
        } else {
            slotVar & GenericParameterAttributes.VarianceMask
        }
        if effVar == GenericParameterAttributes.None {
            if expectedSlotClr.IsValueType {
                if actualIsKnownRefType {
                    return false
                }
            } else if actualIsKnownValueType {
                return false
            }
            if !TypeSymbol.ContainsTypeParameter(actualSlot) {
                return SameTypeSymbolAndClosedClrIgnoringRefNullability(actualSlot, expectedSlotClr)
            }
            if expectedSlotClr.IsArray {
                if expectedSlotClr.GetElementType() is {} expectedElem &&
                    TryGetMatchingArrayElementType(unwrappedActual, expectedSlotClr) is {} actualElem {
                    return CanOpenSlotMatchClosedClr(
                        actualElem,
                        expectedElem,
                        GenericParameterAttributes.None,
                        depth + 1
                    )
                }
                return false
            }
            if unwrappedActual is SliceTypeSymbol or
                ArrayTypeSymbol or
                MetadataArrayTypeSymbol or
                RectangularArrayTypeSymbol {
                return false
            }
            if FlattenSymbolicValueTupleElems(actualBare) is {} actualTupleElems {
                if !expectedSlotClr.IsGenericType ||
                    expectedSlotClr
                    .GetGenericTypeDefinition()
                    .FullName
                    ?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) != true {
                    return false
                }
                let expectedTupleElems = FlattenClrValueTupleArgs(expectedSlotClr)
                if actualTupleElems.Count != expectedTupleElems.Count {
                    return false
                }
                for var i = 0; i < actualTupleElems.Count; i++ {
                    if !CanOpenSlotMatchClosedClr(
                        actualTupleElems[i],
                        expectedTupleElems[i],
                        GenericParameterAttributes.None,
                        depth + 1
                    ) {
                        return false
                    }
                }
                return true
            }
            if NullableLifting.IsValueTypeNullableClr(expectedSlotClr) {
                if actualBare.TryGetValueNullableUnderlying(out var actualUnderlying) {
                    return CanOpenSlotMatchClosedClr(
                        actualUnderlying,
                        expectedSlotClr.GetGenericArguments()[0],
                        GenericParameterAttributes.None,
                        depth + 1
                    )
                }
                return false
            }
            if NullableLifting.IsAnyValueTypeNullable(actualBare) {
                return false
            }
            if TryGetGenericOpenDefinition(actualSlot) is {} actualOpen {
                if !expectedSlotClr.IsGenericType || !SameOpenDefinitionName(actualOpen, expectedSlotClr) {
                    return false
                }
                let actualArgs = GSharp.Core.CodeAnalysis.Binding.Binder.GetClrSlotAlignedArguments(unwrappedActual!!)
                let expectedArgs = expectedSlotClr.GetGenericArguments()
                if actualArgs.IsDefaultOrEmpty || actualArgs.Length != expectedArgs.Length {
                    return true
                }
                for var i = 0; i < actualArgs.Length; i++ {
                    if !CanOpenSlotMatchClosedClr(
                        actualArgs[i],
                        expectedArgs[i],
                        GenericParameterAttributes.None,
                        depth + 1
                    ) {
                        return false
                    }
                }
                return true
            }
            if unwrappedActual is SequenceTypeSymbol seq {
                return expectedSlotClr.IsGenericType && expectedSlotClr.GetGenericTypeDefinition()
                    .FullName == "System.Collections.Generic.IEnumerable`1" &&
                    CanOpenSlotMatchClosedClr(
                    seq.ElementType,
                    expectedSlotClr.GetGenericArguments()[0],
                    GenericParameterAttributes.None,
                    depth + 1
                )
            }
            if unwrappedActual is AsyncSequenceTypeSymbol asyncSeq {
                return expectedSlotClr.IsGenericType && expectedSlotClr.GetGenericTypeDefinition().FullName ==
                "System.Collections.Generic.IAsyncEnumerable`1" &&
                    CanOpenSlotMatchClosedClr(
                    asyncSeq.ElementType,
                    expectedSlotClr.GetGenericArguments()[0],
                    GenericParameterAttributes.None,
                    depth + 1
                )
            }
            return false
        }
        if effVar == GenericParameterAttributes.Covariant {
            return IsConcreteTypeSymbolSatisfyingClosedClrConstraint(
                actualSlot,
                expectedSlotClr,
                annotatedConstraint: nil,
                deferAnnotatedNullabilityChecks: true,
                depth: depth + 1
            )
        }
        return IsClosedClrTypeAssignableToTypeSymbol(expectedSlotClr, actualSlot, depth + 1)
    }

    private func OpenTypeSymbolMayBeUnmanaged(sym TypeSymbol?, visited HashSet[TypeSymbol]? = nil) bool {
        if sym == nil || sym == TypeSymbol.Error {
            return true
        }
        let bare = sym.StripTopLevelPlatform()
        if bare.IsStatedNullable {
            return false
        }
        if bare is TypeParameterSymbol tp {
            for p in GSharp.Core.CodeAnalysis.Binding.Binder.EnumerateForwardedParameterChain(tp) {
                if object.ReferenceEquals(p, tp) && p.HasReferenceTypeConstraint {
                    return false
                }
                if p.ClassConstraint is {} cls {
                    let unwrappedCls = UnwrapNullableAndPlatformForProjection(cls)
                    if unwrappedCls != nil &&
                        !(unwrappedCls is TypeParameterSymbol) &&
                        unwrappedCls != TypeSymbol.Object &&
                        !(unwrappedCls.ClrType is {} clsClr && ClrTypeUtilities.AreSame(clsClr, typeof(ValueType))) {
                        return false
                    }
                }
            }
            return true
        }
        if !TypeSymbol.ContainsTypeParameter(bare) {
            return GSharp.Core.CodeAnalysis.Binding.Binder.IsUnmanagedTypeForConstraint(bare)
        }
        if bare is PointerTypeSymbol or FunctionPointerTypeSymbol {
            return true
        }
        if NullableLifting.IsAnyValueTypeNullable(bare) {
            return false
        }
        let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        if !seen.Add(bare) {
            return true
        }
        try {
            if bare is TupleTypeSymbol tupleSym {
                for elem in tupleSym.ElementTypes {
                    if !OpenTypeSymbolMayBeUnmanaged(elem, seen) {
                        return false
                    }
                }
                return true
            }
            if bare is StructSymbol userStruct {
                if userStruct.IsClass {
                    return false
                }
                for field in userStruct.Fields {
                    if !OpenTypeSymbolMayBeUnmanaged(field.Type, seen) {
                        return false
                    }
                }
                return true
            }
            if bare is ImportedTypeSymbol imported {
                if FlattenSymbolicValueTupleElems(imported) is {} vtElems {
                    for elem in vtElems {
                        if !OpenTypeSymbolMayBeUnmanaged(elem, seen) {
                            return false
                        }
                    }
                    return true
                }
                let openDef = imported.OpenDefinition ?? imported.ClrType
                if openDef == nil || !openDef.IsValueType {
                    return false
                }
                try {
                    for field in openDef.GetFields(
                        BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
                    ) {
                        let fieldType = MemberLookup.GetClrFieldTypeSymbol(imported, field)
                        if !OpenTypeSymbolMayBeUnmanaged(fieldType, seen) {
                            return false
                        }
                    }
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    return true
                }
                return true
            }
            return false
        } finally {
            seen.Remove(bare)
        }
    }

    private func IsConcreteTypeSymbolSatisfyingClosedClrConstraint(
        actualArg TypeSymbol,
        constraint Type,
        annotatedConstraint TypeSymbol? = nil,
        deferAnnotatedNullabilityChecks bool = false,
        depth int32 = 0
    ) bool {
        if depth > 64 || ClrTypeUtilities.AreSame(constraint, typeof(object)) {
            return true
        }
        let unwrapped = UnwrapNullableAndPlatformForProjection(actualArg)
        if unwrapped == nil {
            return true
        }
        let hasAnnotatedGenericConstraint = !deferAnnotatedNullabilityChecks &&
            annotatedConstraint != nil &&
            constraint.IsGenericType
        try {
            if !hasAnnotatedGenericConstraint &&
                !(unwrapped is StructSymbol or InterfaceSymbol) &&
                !IsErasedForDependentCheck(actualArg) &&
                (NullableLifting.GetEffectiveClrType(actualArg) ?? unwrapped.ClrType) is {} exactClr {
                return ClrTypeUtilities.IsAssignableByName(constraint, exactClr)
            }
            if constraint.IsArray {
                if constraint.GetElementType() is {} expectedElem &&
                    TryGetMatchingArrayElementType(unwrapped, constraint) is {} actualElem {
                    if TypeSymbol.ContainsTypeParameter(actualElem) {
                        return CanOpenSlotMatchClosedClr(
                            actualElem,
                            expectedElem,
                            GenericParameterAttributes.Covariant,
                            depth + 1
                        )
                    }
                    if !deferAnnotatedNullabilityChecks &&
                        annotatedConstraint != nil &&
                        annotatedConstraint.GetElementPositions() is [var expectedAnnElem] {
                        return IsProjectedConstraintArgumentCompatible(
                            actualElem,
                            expectedAnnElem,
                            GenericParameterAttributes.Covariant
                        )
                    }
                    return SameTypeSymbolAndClosedClrIgnoringRefNullability(actualElem, expectedElem) ||
                        (
                        !IsKnownValueTypeForVariance(actualElem) &&
                            !expectedElem.IsValueType &&
                            IsConcreteTypeSymbolSatisfyingClosedClrConstraint(
                            actualElem,
                            expectedElem,
                            annotatedConstraint: nil,
                            deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks,
                            depth: depth + 1
                        )
                    )
                }
                return false
            }
            if constraint.IsGenericType {
                let openDef = constraint.GetGenericTypeDefinition()
                let constraintArgs = constraint.GetGenericArguments()
                let defParams = openDef.GetGenericArguments()
                let expectedAnnArgs = if !deferAnnotatedNullabilityChecks && annotatedConstraint != nil {
                    GSharp
                        .Core
                        .CodeAnalysis
                        .Binding
                        .Binder
                        .GetClrSlotAlignedArguments(PlatformTypeSymbol.StripTopLevel(annotatedConstraint))
                } else {
                    default(ImmutableArray[TypeSymbol])
                }
                let MatchesProjectedArgs = func (projArgs ImmutableArray[TypeSymbol]) bool {
                    if projArgs.IsDefaultOrEmpty || projArgs.Length != constraintArgs.Length {
                        return false
                    }
                    for var k = 0; k < constraintArgs.Length; k++ {
                        let slotVar = if k < defParams.Length {
                            defParams[k].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                        } else {
                            GenericParameterAttributes.None
                        }
                        let actualSlot = projArgs[k]
                        let expectedSlotClr = constraintArgs[k]
                        if TypeSymbol.ContainsTypeParameter(actualSlot) {
                            if !CanOpenSlotMatchClosedClr(actualSlot, expectedSlotClr, slotVar, depth + 1) {
                                return false
                            }
                            continue
                        }
                        if !expectedAnnArgs.IsDefaultOrEmpty && k < expectedAnnArgs.Length {
                            if IsProjectedConstraintArgumentCompatible(actualSlot, expectedAnnArgs[k], slotVar) {
                                continue
                            }
                            return false
                        }
                        if SameTypeSymbolAndClosedClrIgnoringRefNullability(actualSlot, expectedSlotClr) {
                            continue
                        }
                        if slotVar == GenericParameterAttributes.Covariant &&
                            !IsKnownValueTypeForVariance(actualSlot) &&
                            !expectedSlotClr.IsValueType &&
                            IsConcreteTypeSymbolSatisfyingClosedClrConstraint(
                            actualSlot,
                            expectedSlotClr,
                            annotatedConstraint: nil,
                            deferAnnotatedNullabilityChecks: deferAnnotatedNullabilityChecks,
                            depth: depth + 1
                        ) {
                            continue
                        }
                        if slotVar == GenericParameterAttributes.Contravariant &&
                            !IsKnownValueTypeForVariance(actualSlot) &&
                            !expectedSlotClr.IsValueType &&
                            IsClosedClrTypeAssignableToTypeSymbol(expectedSlotClr, actualSlot, depth + 1) {
                            continue
                        }
                        return false
                    }
                    return true
                }
                if unwrapped is TupleTypeSymbol {
                    if (openDef.FullName == "System.IComparable`1" || openDef.FullName == "System.IEquatable`1") &&
                        constraintArgs.Length == 1 {
                        return MatchesProjectedArgs(ImmutableArray.Create[TypeSymbol](unwrapped))
                    }
                    return false
                }
                if unwrapped is MetadataArrayTypeSymbol{IsVector: true} metaVec && Conversion.IsArrayElementInterface(
                    openDef
                ) {
                    return MatchesProjectedArgs(ImmutableArray.Create(metaVec.ElementType))
                }
                if unwrapped is SequenceTypeSymbol seq &&
                    openDef.FullName == "System.Collections.Generic.IEnumerable`1" {
                    return MatchesProjectedArgs(ImmutableArray.Create(seq.ElementType))
                }
                if unwrapped is AsyncSequenceTypeSymbol asyncSeq &&
                    openDef.FullName == "System.Collections.Generic.IAsyncEnumerable`1" {
                    return MatchesProjectedArgs(ImmutableArray.Create(asyncSeq.ElementType))
                }
                for projArgs in MemberLookup.EnumerateConstructedTypeArgumentsThroughHierarchy(unwrapped, openDef) {
                    if MatchesProjectedArgs(projArgs) {
                        return true
                    }
                }
                return false
            }
            if unwrapped is SliceTypeSymbol or
                ArrayTypeSymbol or
                MetadataArrayTypeSymbol or
                RectangularArrayTypeSymbol {
                return ClrTypeUtilities.IsAssignableByName(constraint, typeof(Array))
            }
            if unwrapped is StructSymbol userAgg {
                if constraint.IsInterface {
                    for root in EnumerateProjectedRoots(userAgg) {
                        if root.ClrType is {} rClr && ClrTypeUtilities.IsAssignableByName(constraint, rClr) {
                            return true
                        }
                    }
                    return false
                }
                if !userAgg.IsClass {
                    return ClrTypeUtilities.AreSame(constraint, typeof(ValueType))
                }
                return UserReferenceTypeErasedSymbolSatisfiesBaseConstraint(userAgg, constraint)
            }
            if unwrapped is InterfaceSymbol userIface {
                if constraint.IsInterface {
                    for root in EnumerateProjectedRoots(userIface) {
                        if root.ClrType is {} rClr && ClrTypeUtilities.IsAssignableByName(constraint, rClr) {
                            return true
                        }
                    }
                    return false
                }
                return false
            }
            if unwrapped is TupleTypeSymbol {
                return ClrTypeUtilities.AreSame(constraint, typeof(ValueType)) || ClrTypeUtilities.AreSame(
                    constraint,
                    typeof(System.Runtime.CompilerServices.ITuple)
                ) ||
                    ClrTypeUtilities.AreSame(constraint, typeof(System.Collections.IStructuralEquatable)) ||
                    ClrTypeUtilities.AreSame(constraint, typeof(System.Collections.IStructuralComparable)) ||
                    ClrTypeUtilities.AreSame(constraint, typeof(IComparable)) ||
                    constraint.FullName == "System.IValueTupleInternal"
            }
            if unwrapped is SequenceTypeSymbol {
                return ClrTypeUtilities.IsAssignableByName(constraint, typeof(System.Collections.IEnumerable))
            }
            if unwrapped is AsyncSequenceTypeSymbol {
                return false
            }
            if unwrapped is ImportedTypeSymbol importedFallback &&
                (importedFallback.OpenDefinition ?? importedFallback.ClrType) is {} importedFallbackClr {
                return ClrTypeUtilities.IsAssignableByName(constraint, importedFallbackClr)
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
        return true
    }

    private func MatchesOpenLeafTypeParameterConstraint(
        actualArg TypeSymbol,
        expectedParam Type,
        variance GenericParameterAttributes,
        invariantContext bool,
        checkNotNullConstraint bool = false,
        deferAnnotatedNullabilityChecks bool = false
    ) bool {
        if actualArg == TypeSymbol.Error || !expectedParam.IsGenericParameter {
            return true
        }
        var attrs GenericParameterAttributes
        var constraints[]Type
        try {
            attrs = expectedParam.GenericParameterAttributes & GenericParameterAttributes.SpecialConstraintMask
            constraints = expectedParam.GetGenericParameterConstraints()
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return true
        }
        var annotatedConstraints = ImmutableArray[TypeSymbol].Empty
        if !deferAnnotatedNullabilityChecks && constraints.Length > 0 {
            try {
                annotatedConstraints = ClrNullability.GetGenericParameterConstraintTypeSymbols(
                    expectedParam,
                    project: nil
                )
            } catch (Exception) {
                annotatedConstraints = ImmutableArray[TypeSymbol].Empty
            }
        }
        let GetAnnotatedConstraint = (ci int32) -> if ci < annotatedConstraints.Length &&
            annotatedConstraints[ci] != TypeSymbol.Error {
            annotatedConstraints[ci]
        } else {
            default(TypeSymbol?)
        }
        let actualBare = actualArg.StripTopLevelPlatform()
        let unwrappedActual = UnwrapNullableAndPlatformForProjection(actualArg)
        let actualIsKnownValueType = IsKnownValueTypeForVariance(actualArg)
        let actualIsKnownRefType = GSharp.Core.CodeAnalysis.Binding.Binder.IsReferenceTypeForConstraint(unwrappedActual)
        // CLR variance conversions apply only to reference types; a value-type argument forces invariant identity (#6388).
        var effVar = if invariantContext || actualIsKnownValueType {
            GenericParameterAttributes.None
        } else {
            variance & GenericParameterAttributes.VarianceMask
        }
        let isArrayActual = unwrappedActual is SliceTypeSymbol or
            ArrayTypeSymbol or
            MetadataArrayTypeSymbol or
            RectangularArrayTypeSymbol ||
            unwrappedActual?.ClrType is {IsArray: true}
        var effectiveActualArg = actualArg
        var effectiveCheckNotNull = checkNotNullConstraint
        let actualShapeClr Type? = TryGetGenericOpenDefinition(unwrappedActual) ?? unwrappedActual?.ClrType
        // In a contravariant slot against a sealed non-array reference type (e.g. `string` / `string?`),
        // `U` is forced to `unwrappedActual` (arrays stay covariant in their element type; `string <: string?` stays valid).
        if effVar == GenericParameterAttributes.Contravariant &&
            !isArrayActual &&
            !(actualBare is TypeParameterSymbol) &&
            actualShapeClr is {IsSealed: true} {
            effVar = GenericParameterAttributes.None
            effectiveActualArg = unwrappedActual!!
            effectiveCheckNotNull = false
        }
        if effVar == GenericParameterAttributes.None {
            if actualBare is TypeParameterSymbol {
                if (attrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 && actualIsKnownRefType {
                    return false
                }
                if (attrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 && actualIsKnownValueType {
                    return false
                }
                return true
            }
            if (attrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
                if !actualIsKnownValueType || NullableLifting.IsAnyValueTypeNullable(effectiveActualArg) {
                    return false
                }
                if HasDeclaredUnmanagedConstraint(expectedParam) && !OpenTypeSymbolMayBeUnmanaged(effectiveActualArg) {
                    return false
                }
            }
            if (attrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0 && !actualIsKnownRefType {
                return false
            }
            if (attrs & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
                (attrs & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 &&
                !HasConcretePublicParameterlessConstructor(effectiveActualArg) {
                return false
            }
            if effectiveCheckNotNull &&
                HasDeclaredNotNullConstraint(expectedParam) &&
                !GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesNotNullConstraint(effectiveActualArg) {
                return false
            }
            for var ci = 0; ci < constraints.Length; ci++ {
                let c = constraints[ci]
                if c.IsGenericParameter || c.ContainsGenericParameters {
                    continue
                }
                if !IsConcreteTypeSymbolSatisfyingClosedClrConstraint(
                    effectiveActualArg,
                    c,
                    GetAnnotatedConstraint(ci),
                    deferAnnotatedNullabilityChecks
                ) {
                    return false
                }
            }
            return true
        }
        if effVar == GenericParameterAttributes.Covariant {
            if (attrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
                return false
            }
            if checkNotNullConstraint &&
                HasDeclaredNotNullConstraint(expectedParam) &&
                !GSharp.Core.CodeAnalysis.Binding.Binder.SatisfiesNotNullConstraint(actualArg) {
                return false
            }
            if !(actualBare is TypeParameterSymbol) {
                if (attrs & GenericParameterAttributes.DefaultConstructorConstraint) != 0 {
                    // Only concrete non-abstract classes in `actualArg`'s class chain can jointly satisfy `new()` and all bounds.
                    for sup in EnumerateReferenceClassSupertypes(actualArg) {
                        if !HasConcretePublicParameterlessConstructor(sup) {
                            continue
                        }
                        var supSatisfiesAll = true
                        for var ci = 0; ci < constraints.Length; ci++ {
                            let c = constraints[ci]
                            if c.IsGenericParameter || c.ContainsGenericParameters {
                                continue
                            }
                            if !IsConcreteTypeSymbolSatisfyingClosedClrConstraint(
                                sup,
                                c,
                                GetAnnotatedConstraint(ci),
                                deferAnnotatedNullabilityChecks
                            ) {
                                supSatisfiesAll = false
                                break
                            }
                        }
                        if supSatisfiesAll {
                            return true
                        }
                    }
                    return false
                }
                for var ci = 0; ci < constraints.Length; ci++ {
                    let c = constraints[ci]
                    if c.IsGenericParameter || c.ContainsGenericParameters {
                        continue
                    }
                    if !IsConcreteTypeSymbolSatisfyingClosedClrConstraint(
                        actualArg,
                        c,
                        GetAnnotatedConstraint(ci),
                        deferAnnotatedNullabilityChecks
                    ) {
                        return false
                    }
                }
            }
            return true
        }
        // Contravariant (`U <: actualArg`): reference-type subtype of non-sealed (or array) `actualArg`.
        if (attrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
            return false
        }
        if !(actualBare is TypeParameterSymbol) &&
            actualShapeClr is {IsClass: true} actualClassClr &&
            !ClrTypeUtilities.AreSame(actualClassClr, typeof(object)) {
            try {
                for c in constraints {
                    if !c.IsGenericParameter && !c.ContainsGenericParameters && c.IsClass && !ClrTypeUtilities.AreSame(
                        c,
                        typeof(object)
                    ) &&
                        !ClrTypeUtilities.IsAssignableByName(actualClassClr, c) && !ClrTypeUtilities.IsAssignableByName(
                        c,
                        actualClassClr
                    ) {
                        return false
                    }
                }
            } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                return true
            }
        }
        return true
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
        openTargetParams[]Type,
        substitutedArgs[]Type
    ) bool {
        let openDefName = openTargetDef.FullName
        let MatchesCandidate = func (cand Type) bool {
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
        if stripped?.ClrType is {IsGenericType: true} clr {
            try {
                return if clr.IsGenericTypeDefinition {
                    clr
                } else {
                    clr.GetGenericTypeDefinition()
                }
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
        typeParams[]Type,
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
    private func IndexOfGenericParameter(typeParams[]?Type, parameter Type) int32 {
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
            let importedBase Type? = current.ImportedBaseType?.ClrType
            if importedBase != nil {
                if requireExactGenericCandidate &&
                    !CanCompareCandidateSymbolOnClrType(current.ImportedBaseType, constraint) {
                    return false
                }
                try {
                    return ClrTypeUtilities.IsAssignableByName(constraint, importedBase)
                } catch (ex Exception) when IsMetadataLoadFailure(ex) {
                    return true
                }
            }
        }
        return false
    }

    private func TryCloseOverUserReferenceTypePlaceholders(
        openDef MethodInfo?,
        typeArgs[]?Type,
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
            if recoveredSymbols[i] is not StructSymbol{IsClass: true, ClrType: nil} symbol {
                continue
            }
            var importedBase Type? = nil
            for current in symbol.GetHierarchy() {
                importedBase = current.ImportedBaseType?.ClrType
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
                if !type.IsAbstract && importedBase.IsAssignableFrom(type) && type.GetConstructor(Type.EmptyTypes) is {
                    IsPublic: true
                } {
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
        typeArgs[]?Type,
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
            return if elementType == nil {
                type
            } else {
                SubstituteClrType(elementType, from, to).MakeByRefType()
            }
        }
        if type.IsPointer {
            let elementType Type? = type.GetElementType()
            return if elementType == nil {
                type
            } else {
                SubstituteClrType(elementType, from, to).MakePointerType()
            }
        }
        if type.IsArray {
            let sourceElement Type? = type.GetElementType()
            if sourceElement == nil {
                return type
            }
            let element = SubstituteClrType(sourceElement, from, to)
            let rank = type.GetArrayRank()
            return if rank == 1 {
                element.MakeArrayType()
            } else {
                element.MakeArrayType(rank)
            }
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
            return if changed {
                type.GetGenericTypeDefinition().MakeGenericType(args)
            } else {
                type
            }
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
            aOpen = if ma.IsGenericMethodDefinition {
                ma
            } else {
                ma.GetGenericMethodDefinition()
            }
            bOpen = if mb.IsGenericMethodDefinition {
                mb
            } else {
                mb.GetGenericMethodDefinition()
            }
        } catch (ex Exception) when IsMetadataLoadFailure(ex) {
            return 0
        }
        var aParams[]Type
        var bParams[]Type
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
        if source.IsValueType || target.IsValueType {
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
        true && ClrTypeUtilities.AreSame(target.GetGenericTypeDefinition(), source.GetGenericTypeDefinition()) &&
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

        func HasBounds(parameter Type) bool -> Exact.ContainsKey(parameter) || Lower.ContainsKey(parameter) ||
            Upper.ContainsKey(parameter) || Sentinels.ContainsKey(parameter)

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
        if NullableLifting.IsValueTypeNullableClr(target) && ClrTypeUtilities.AreSame(
            target.GetGenericArguments()[0],
            source
        ) {
            return true
        }
        try {
            if !ClrTypeUtilities.IsTypeBuilderInstantiation(target) && !ClrTypeUtilities.IsTypeBuilderInstantiation(
                source
            ) &&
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
        } catch (InvalidOperationException) { }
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
            if !ClrTypeUtilities.IsTypeBuilderInstantiation(upper) && !ClrTypeUtilities.IsTypeBuilderInstantiation(
                candidate
            ) &&
                upper.IsAssignableFrom(candidate) {
                return true
            }
        } catch (InvalidOperationException) { }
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
        if parameterType == nil || argumentType == nil || object.ReferenceEquals(argumentType, NeverArgumentType) {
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
                if argumentType.IsByRef {
                    argumentType.GetElementType()
                } else {
                    argumentType
                },
                bounds,
                if argumentType.IsByRef {
                    ClrInferenceBoundKind.Exact
                } else {
                    boundKind
                },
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
            if argumentType.IsArray && parameterType.GetArrayRank() == argumentType.GetArrayRank() &&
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
            // overload as the unique match instead of a spurious GS0266.
            if parameterDelegateReturn != nil && argumentDelegateReturn != nil && string.Equals(
                argumentDelegateReturn.FullName,
                "System.Void",
                StringComparison.Ordinal
            ) &&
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
            if matched != nil {
                let matchedArgs = matched.GetGenericArguments()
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
        return argumentSymbol != nil && parameterSymbol != nil && ChannelTypeSymbol.TryGetChannelShape(
            argumentSymbol,
            out _,
            out _,
            out _
        ) &&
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
        var parameters[]?ParameterInfo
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
    )[]?ParameterInfo {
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
        var argumentArguments[]Type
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
        if !parameterType.ContainsGenericParameters || !ClrTypeUtilities.IsDelegateType(parameterType) ||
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
            let Project = func (candidate Type) Type? {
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
                candidate = ClrTypeUtilities
                .SafeGetBaseType(candidate) {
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
