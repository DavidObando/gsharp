// <copyright file="TypeParameterSymbol.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable

/// A generic type-parameter declared on a generic function or type (Phase 4.1 / ADR-0020).
/// At the binder level it behaves like a stand-in (cref:TypeSymbol); at call sites
/// it is substituted with a concrete type argument either from an explicit type-argument
/// list or via inference from value arguments.
class TypeParameterSymbol : TypeSymbol {
    /// Initializes a new instance of the (cref:TypeParameterSymbol) class.
    /// @param name The type-parameter name (e.g. `T`).
    /// @param ordinal The zero-based position of this parameter in its declaring list.
    /// @param constraint The constraint kind (Phase 4.1: only (cref:TypeParameterConstraint.Any); Phase 4.2
    /// widens this).
    /// @param variance The variance modifier (Phase 4.3 / ADR-0021).
    /// @param interfaceConstraint Optional sealed-interface constraint (Phase 4.2b / ADR-0020). When
    /// non-`null`, type arguments must implement this interface and the enum [`constraint`](paramref) is
    /// set to (cref:TypeParameterConstraint.Any) (the interface bound subsumes `any`).
    init(
        name string,
        ordinal int32,
        constraint TypeParameterConstraint,
        variance TypeParameterVariance,
        interfaceConstraint InterfaceSymbol? = nil
    ) : base(name) {
        Ordinal = ordinal
        Constraint = constraint
        Variance = variance
        InterfaceConstraint = interfaceConstraint
    }

    /// Gets the zero-based ordinal of this type parameter in its declaring list.
    prop Ordinal int32 {
        get;
    }

    /// Gets or sets the constraint applied to this type parameter (Phase 4.2 will add comparable /
    /// sealed-interface bounds).
    prop Constraint TypeParameterConstraint

    /// Gets the variance modifier (Phase 4.3 / ADR-0021).
    prop Variance TypeParameterVariance {
        get;
    }

    /// Gets or sets the sealed-interface constraint, if any (Phase 4.2b / ADR-0020). When non-`null`, type
    /// arguments must implement this interface. ADR-0089 allows late patching by the binder when the
    /// constraint is a self-referential constructed generic such as `[T IAdd[T]]`.
    prop InterfaceConstraint InterfaceSymbol?

    internal prop HasNullableInterfaceConstraint bool

    /// Gets or sets the imported CLR interface constraint, if any (issue #943).
    /// Holds an imported (possibly constructed-generic) CLR interface — e.g.
    /// `System.IComparable[T]` from `[T IComparable[T]]` — that a
    /// type argument must implement. Unlike (cref:InterfaceConstraint)
    /// (which models a G#-declared (cref:InterfaceSymbol)), this models a
    /// BCL / reference-assembly interface. Self-referential generic constraints
    /// (the type parameter appears in its own constraint) are supported. The
    /// emitter projects this onto a `GenericParamConstraint` metadata row
    /// and routes instance calls on the type parameter through it with a
    /// `constrained.` prefix so the IL is verifiable.
    prop ClrInterfaceConstraint TypeSymbol?

    /// Gets or sets the base-class (non-interface) constraint, if any (issue
    /// #1056). Holds the user-declared class (a (cref:StructSymbol) with
    /// (cref:StructSymbol.IsClass), possibly a constructed generic such
    /// as the self-referential `[T Box[T]]`) or an imported reference-type
    /// class that a type argument must derive from (or equal). Mirrors C#'s
    /// `where T : BaseClass`. C# permits at most one class constraint; G#'s
    /// single legacy constraint slot enforces this structurally. The emitter
    /// projects this onto a `GenericParamConstraint` metadata row and
    /// dispatches instance members declared on the base class through a normal
    /// `callvirt` on the (reference-typed) type parameter — no
    /// `constrained.` prefix is required because the bound proves `T`
    /// is a reference type.
    prop ClassConstraint TypeSymbol?

    internal prop HasNullableClassBound bool

    internal prop EffectiveClassConstraint TypeSymbol? -> if ClassConstraint is {} classBound {
        if HasNullableClassBound && !classBound.IsStatedNullable {
            cast[TypeSymbol](NullableTypeSymbol.Get(classBound))
        } else {
            classBound
        }
    } else {
        nil
    }

    /// Gets the source class that bounds this type parameter, without a stated `?`. `nil` when there is none.
    /// Code that needs only the source class reads this property and not `ClassConstraint`.
    internal prop UnwrappedClassConstraintStruct StructSymbol? -> if ClassConstraint is {} classConstraint &&
        classConstraint.TryGetStatedNullableUnderlying(out var nullableClass) {
        nullableClass as StructSymbol
    } else {
        ClassConstraint as StructSymbol
    }

    /// Gets the imported class whose members a value of this type parameter has: the class constraint
    /// itself, or the imported base that a source class constraint inherits from. `nil` when there is none.
    internal prop ImportedClassConstraint TypeSymbol? -> if UnwrappedClassConstraintStruct is {} sourceClass {
        TypeMemberModel.GetNearestImportedBase(sourceClass)
    } else {
        ClassConstraint
    }

    /// Gets or sets the DEPENDENT bound — another type parameter this one must
    /// derive from, satisfy, or equal (issue #4043). Mirrors C#'s
    /// `where TDerived : TBase`, spelled `[TBase, TDerived TBase]` in
    /// G#. The bound may be declared on the same list (a method's or a type's
    /// own parameters) or on the ENCLOSING type when a generic method's
    /// parameter names the class's — `class Box[T] { func Accept[U T](u U) }`.
    ///
    /// Deliberately a SEPARATE slot from (cref:ClassConstraint).
    /// Roughly forty consumers read `ClassConstraint != null` as "this
    /// parameter is a reference type" (nil acceptance, boxing decisions,
    /// `callvirt` without a `constrained.` prefix). A dependent bound
    /// proves nothing of the sort — `TBase` may itself be unconstrained,
    /// so `TDerived` can be instantiated with a struct — and reusing the
    /// slot would admit `nil` at a value-type slot, which is the #4027
    /// unverifiable-`ldnull` defect one release later.
    ///
    /// The emitter projects this onto a `GenericParamConstraint`
    /// metadata row whose `TypeDefOrRefOrSpec` is a TypeSpec naming
    /// `VAR(n)` / `MVAR(n)` — the encoding Roslyn emits for the same
    /// C# shape — through the existing `TypeParameterSymbol` branch of
    /// `ImportedMemberRefFactory.GetElementTypeToken`.
    prop TypeParameterBound TypeParameterSymbol?

    /// Gets whether a dependent bound has a concrete reference-kind proof.
    prop DependentBoundProvesReferenceType bool ->
    TypeParameterBound != nil && ProvesNonUniversalReferenceConstraint

    /// Gets the single interface bound carried by this type parameter, if any —
    /// either the G# (cref:InterfaceConstraint) or the imported
    /// (cref:ClrInterfaceConstraint) (issue #943). Used by the emitter to
    /// emit the `GenericParamConstraint` row and by the binder to enforce
    /// constraint satisfaction at call sites.
    prop ConstraintInterfaceType TypeSymbol? -> if InterfaceConstraint is {} iface {
        if HasNullableInterfaceConstraint {
            cast[TypeSymbol](NullableTypeSymbol.Get(iface))
        } else {
            cast[TypeSymbol](iface)
        }
    } else {
        ClrInterfaceConstraint
    }

    /// Gets the single TypeDefOrRefOrSpec bound this type parameter projects onto
    /// a `GenericParamConstraint` metadata row — the interface bound
    /// ((cref:ConstraintInterfaceType)) or the base-class bound
    /// ((cref:ClassConstraint), issue #1056), or the dependent bound on
    /// another type parameter ((cref:TypeParameterBound), issue #4043).
    /// At most one of these is set for a given type parameter.
    prop ConstraintReferenceType TypeSymbol? -> ConstraintInterfaceType ??
        EffectiveClassConstraint ??
        (
            if TypeParameterBound is {} tpBound {
                if HasNullableClassBound {
                    cast[TypeSymbol](NullableTypeSymbol.Get(tpBound))
                } else {
                    cast[TypeSymbol](tpBound)
                }
            } else {
                default(TypeSymbol?)
            }
        )

    /// Gets or sets a value indicating whether this type parameter carries a
    /// reference-type (`class`) constraint (ADR-0097 / issue #775).
    /// Type arguments must be a reference type
    /// (`!IsValueType` at the CLR level). Maps to
    /// (cref:System.Reflection.GenericParameterAttributes.ReferenceTypeConstraint)
    /// in emitted IL.
    prop HasReferenceTypeConstraint bool

    /// Gets or sets a value indicating whether this type parameter carries a
    /// value-type (`struct`) constraint (ADR-0097 / issue #775).
    /// Type arguments must be a non-nullable value type. Maps to
    /// (cref:System.Reflection.GenericParameterAttributes.NotNullableValueTypeConstraint)
    /// in emitted IL. A `struct` constraint implies the
    /// `init()` (default-constructor) flag at the CLR level — the
    /// emitter sets both bits automatically per ECMA-335 II.10.1.7.
    prop HasValueTypeConstraint bool

    /// Gets or sets a value indicating whether this type parameter carries
    /// the default-constructor (`init()`) constraint (ADR-0097 /
    /// issue #775; spelled `new()` before issue #997). Type arguments
    /// must either be a value type or expose a
    /// public parameterless constructor. Maps to
    /// (cref:System.Reflection.GenericParameterAttributes.DefaultConstructorConstraint)
    /// in emitted IL.
    prop HasDefaultConstructorConstraint bool

    /// Gets or sets a value indicating whether this type parameter carries an
    /// `unmanaged` constraint (issue #1336). Type arguments must be an
    /// unmanaged type — a non-nullable value type whose fields are recursively
    /// unmanaged (blittable primitives, enums, pointers, or other unmanaged
    /// structs). The `unmanaged` constraint implies the value-type
    /// (`struct`) and default-constructor flags at the CLR level, and the
    /// emitter additionally projects a `GenericParamConstraint` to
    /// `System.ValueType` carrying a required custom modifier
    /// (`modreq`) of
    /// `System.Runtime.InteropServices.UnmanagedType` — the exact metadata
    /// shape C# emits for `where T : unmanaged`. That modreq is what makes
    /// a pointer to the type parameter (`*T`) and `sizeof(T)` over it
    /// verifiable.
    prop HasUnmanagedConstraint bool

    internal prop HasNullableReferenceTypeConstraint bool

    internal prop HasNotNullConstraint bool

    /// Gets or sets the class that bounds the type parameter at the same place of the overridden method, or a type
    /// parameter of a class when the chain of bounds ends there. It is `nil` when this type parameter is not one of an
    /// override, or when the overridden one has no such bound. It is never a type parameter of the override itself, so
    /// a chain of bounds that reaches it does not return to that list.
    internal prop InheritedBound TypeSymbol?

    /// Gets the next step of the chain of class bounds. The overridden method decides about an override, as in C#,
    /// where an override does not state its constraints.
    internal prop Bound TypeSymbol? -> InheritedBound ?? DeclaredBound

    /// Gets the class bound that this type parameter states itself. Every call and the emitted metadata enforce it, unlike
    /// (cref:InheritedBound).
    internal prop DeclaredBound TypeSymbol? -> ClassConstraint ?? TypeParameterBound

    /// Gets or sets whether the class bound of this type parameter is unknown because of an error or a warning that is
    /// reported elsewhere. The named constraint did not bind, it binds to a type that cannot be a constraint (GS0153),
    /// or it closes a cycle (GS0581). A check that would read the empty constraint slots as "no bound" stays silent then,
    /// as the exception test of `throw` and of a `catch` clause does.
    internal prop HasInvalidConstraint bool

    /// Gets or sets whether (cref:InheritedBound) is unknown: the overridden method has an invalid constraint, or one that
    /// needs an assembly that was not supplied, or there is no method to override.
    internal prop HasUnknownInheritedBound bool

    /// Gets or sets whether this type parameter declares `allows ref struct` (`GenericParameterAttributes.AllowByRefLike`).
    internal prop AllowsByRefLike bool

    /// Gets or sets every decoded constraint type row of a metadata-backed type parameter, in table order (ADR-0209 Q13).
    /// Remains default for source-declared type parameters.
    internal prop MetadataConstraintTypes ImmutableArray[TypeSymbol]

    internal prop ProvesNotNullConstraint bool {
        get {
            var current TypeParameterSymbol? = this
            var visited HashSet[TypeParameterSymbol]? = nil
            while current != nil {
                let p = current
                if p.HasNotNullConstraint ||
                    (p.HasReferenceTypeConstraint && !p.HasNullableReferenceTypeConstraint) ||
                    p.HasValueTypeConstraint ||
                    p.HasUnmanagedConstraint ||
                    (p.InterfaceConstraint != nil && !p.HasNullableInterfaceConstraint) ||
                    p.ClrInterfaceConstraint?.ReferenceNullability == ReferenceNullabilityKind.NotNull ||
                    (
                        !p.HasNullableClassBound &&
                            p.ClassConstraint?.ReferenceNullability == ReferenceNullabilityKind.NotNull &&
                            !(p.ClassConstraint is TypeParameterSymbol)
                    ) {
                    return true
                }
                if p.TypeParameterBound != nil && p.HasNullableClassBound {
                    break
                }
                visited ??= HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
                if !visited.Add(p) {
                    break
                }
                current = p.TypeParameterBound
            }
            return false
        }
    }

    internal prop HasNullableConstraintWithoutNotNull bool {
        get {
            if ProvesNotNullConstraint {
                return false
            }
            let chain = List[TypeParameterSymbol]{this}
            let visited = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance){this}
            for var i = 0; i < chain.Count; i++ {
                let p = chain[i]
                if p.HasNullableReferenceTypeConstraint ||
                    p.HasNullableClassBound ||
                    p.HasNullableInterfaceConstraint ||
                    p.ClassConstraint?.IsStatedNullable == true ||
                    p.ClrInterfaceConstraint?.IsStatedNullable == true {
                    return true
                }
                if p.TypeParameterBound is {} tpBound && visited.Add(tpBound) {
                    chain.Add(tpBound)
                }
                if p.ClassConstraint is TypeParameterSymbol classTp && visited.Add(classTp) {
                    chain.Add(classTp)
                }
            }
            return false
        }
    }

    internal prop ProvesNonUniversalReferenceConstraint bool {
        get {
            if HasReferenceTypeConstraint {
                return true
            }
            let chain = List[TypeParameterSymbol]{this}
            let visited = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance){this}
            for var i = 0; i < chain.Count; i++ {
                let p = chain[i]
                if IsNonUniversalReferenceClassConstraint(p.ClassConstraint) {
                    return true
                }
                if p.TypeParameterBound is {} tpBound && visited.Add(tpBound) {
                    chain.Add(tpBound)
                }
                if p.ClassConstraint is TypeParameterSymbol classTp && visited.Add(classTp) {
                    chain.Add(classTp)
                }
            }
            return false
        }
    }

    internal prop HasKnownSourceNullableKind bool ->
    NullabilityImportRule.ClassifyArgument(this) != TypeArgumentKind.Unknown

    internal prop RequiresNullableGenericParamAttribute bool -> !HasValueTypeConstraint &&
        !HasUnmanagedConstraint &&
        (
            HasNullableReferenceTypeConstraint ||
                (!HasReferenceTypeConstraint && !HasNotNullConstraint && ConstraintReferenceType == nil) ||
                HasNullableConstraintWithoutNotNull ||
                (TypeParameterBound != nil && !ProvesNotNullConstraint)
        )

    internal prop RequiresNotNullGenericParamAttribute bool -> !HasValueTypeConstraint &&
        !HasUnmanagedConstraint &&
        !RequiresNullableGenericParamAttribute &&
        (
            HasNotNullConstraint ||
                (TypeParameterBound != nil && ProvesNotNullConstraint && !ProvesNonUniversalReferenceConstraint)
        )

    /// Gets or sets a value indicating whether this type parameter is declared
    /// on a generic method (as opposed to a generic type). When
    /// `true` the emitter encodes it as
    /// `MVAR()`; when `false` as
    /// `VAR()` (ADR-0087 §3, R2).
    /// @remarks Set by the binder when the type parameter is attached to a
    /// `FunctionSymbol`. Type-type parameters keep the default
    /// `false`.
    prop IsMethodTypeParameter bool

    shared {
        internal func IsNonUniversalReferenceClassConstraint(classConstraint TypeSymbol?) bool {
            if classConstraint == nil {
                return false
            }
            let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(
                if classConstraint.TryGetStatedNullableUnderlying(out var nullableClass) {
                    nullableClass
                } else {
                    classConstraint
                }
            )
            if unwrapped == nil {
                return false
            }
            if unwrapped is StructSymbol structSym {
                return structSym.IsClass
            }
            let metaDef = switch unwrapped {
                case md is MetadataTypeSymbol: md
                case con is ConstructedMetadataTypeSymbol: con.Definition
                default: default(MetadataTypeSymbol?)
            }
            if metaDef != nil {
                if metaDef.IsInterface || metaDef.Kinds.IsValueType {
                    return false
                }
                return !MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(metaDef, "System.Object") &&
                    !MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(metaDef, "System.ValueType") &&
                    !MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclType(metaDef, "System.Enum")
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(unwrapped, out var clr) {
                return IsNonUniversalReferenceClassConstraint(clr)
            }
            return false
        }

        internal func IsNonUniversalReferenceClassConstraint(clr Type) bool ->
        !clr.IsGenericParameter &&
            ClrTypeUtilities.SafeIsClass(clr) &&
            !ClrTypeUtilities.AreSame(clr, typeof(object)) &&
            !ClrTypeUtilities.AreSame(clr, typeof(ValueType)) &&
            !ClrTypeUtilities.AreSame(clr, typeof(Enum))
    }
}
