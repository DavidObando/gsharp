// <copyright file="MetadataAssignability.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.InteropServices

/// Handle-backed structural identity, transitive interface closure, generic variance, and CLR assignability
/// over imported metadata symbols (ADR-0209 §7 Q4, Q5, Q15).
/// @remarks Never invokes reflection `Type.IsAssignableFrom` or throws on open definitions or missing types.
internal shared class MetadataAssignability {
    private let SzArrayGenericInterfaceNames[]string = []string{
        "System.Collections.Generic.IList`1",
        "System.Collections.Generic.ICollection`1",
        "System.Collections.Generic.IEnumerable`1",
        "System.Collections.Generic.IReadOnlyList`1",
        "System.Collections.Generic.IReadOnlyCollection`1"
    }

    /// Strips custom modifiers, platform wrappers, lazy nullability annotations, and reference-type nullable wrappers
    /// while preserving value-type `System.Nullable<V>`.
    internal func UnwrapStructural(set ReferenceImageSet, type TypeSymbol) TypeSymbol {
        var current = type
        while true {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) &&
                !IsNonNullableValueType(set, nullableUnderlying) {
                current = nullableUnderlying
                continue
            }
            return current
        }
    }

    /// Tells whether [`type`](paramref) represents a value-type `System.Nullable<V>`, extracting `V`.
    internal func TryGetValueNullableUnderlying(
        set ReferenceImageSet,
        type TypeSymbol,
        out underlying TypeSymbol?
    ) bool {
        let stripped = StripModifiersAndPlatform(type)
        if stripped.TryGetStatedNullableUnderlying(out var inner) && IsNonNullableValueType(set, inner) {
            underlying = UnwrapStructural(set, inner)
            return true
        }
        if stripped is ConstructedMetadataTypeSymbol constructed &&
            constructed.TypeArguments.Length == 1 &&
            set.IsWellKnown(constructed.Definition.Module, constructed.Definition.Handle, SpecialType.Nullable) {
            underlying = UnwrapStructural(set, constructed.TypeArguments[0])
            return true
        }
        underlying = nil
        return false
    }

    /// Tells whether [`type`](paramref) is a value type (including `System.Nullable<V>` and `struct`-constrained type parameters).
    internal func IsValueType(set ReferenceImageSet, type TypeSymbol) bool {
        let unwrapped = UnwrapStructural(set, type)
        if TryGetValueNullableUnderlying(set, unwrapped, out _) {
            return true
        }
        return IsNonNullableValueType(set, unwrapped)
    }

    /// Tells whether [`type`](paramref) is a non-nullable value type (struct, enum, built-in primitive, tuple, or
    /// `struct`-constrained type parameter), excluding `System.Nullable<V>`, `System.ValueType`, `System.Enum`, and `System.Void`.
    internal func IsNonNullableValueType(set ReferenceImageSet, type TypeSymbol) bool {
        let unwrapped = StripModifiersAndPlatform(type)
        if unwrapped.TryGetStatedNullableUnderlying(out _) {
            return false
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            if set.IsWellKnown(constructed.Definition.Module, constructed.Definition.Handle, SpecialType.Nullable) {
                return false
            }
            return constructed.Definition.Kinds.IsValueType
        }
        if unwrapped is MetadataTypeSymbol definition {
            if set.IsWellKnown(definition.Module, definition.Handle, SpecialType.Void) {
                return false
            }
            return definition.Kinds.IsValueType
        }
        if unwrapped is TypeParameterSymbol tp {
            return TypeParameterHasValueTypeConstraint(tp)
        }
        if unwrapped is TupleTypeSymbol || unwrapped is EnumSymbol {
            return true
        }
        if unwrapped is StructSymbol sourceStruct {
            return !sourceStruct.IsClass
        }
        let special = MetadataTypeSubstitution.TryGetBuiltInSpecialType(unwrapped)
        return special != SpecialType.None &&
            special != SpecialType.Object &&
            special != SpecialType.String &&
            special != SpecialType.Void
    }

    /// Tells whether [`type`](paramref) is a by-ref-like type (`ref struct`) or a type parameter that allows ref structs.
    internal func IsByRefLike(set ReferenceImageSet, type TypeSymbol) bool {
        let unwrapped = UnwrapStructural(set, type)
        if unwrapped is MetadataTypeSymbol definition {
            return definition.IsByRefLike
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.IsByRefLike
        }
        if unwrapped is TypeParameterSymbol tp {
            return tp.AllowsByRefLike
        }
        if unwrapped is StructSymbol sourceStruct {
            return sourceStruct.IsRefStruct
        }
        return false
    }

    /// Tells whether [`type`](paramref) is known to be a reference type eligible for CLR generic and array variance.
    /// Value types, pointers, by-refs, function pointers, and unconstrained type parameters return `false`.
    internal func IsReferenceTypeForVariance(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) bool {
        let unwrapped = UnwrapStructural(set, type)
        if unwrapped is PointerTypeSymbol ||
            unwrapped is ByRefTypeSymbol ||
            unwrapped is MetadataFunctionPointerTypeSymbol ||
            unwrapped is FunctionPointerTypeSymbol ||
            unwrapped is MissingTypeSymbol ||
            object.ReferenceEquals(unwrapped, TypeSymbol.Error) || object.ReferenceEquals(unwrapped, TypeSymbol.Null) ||
            object.ReferenceEquals(unwrapped, TypeSymbol.Never) {
            return false
        }
        if MetadataTypeSubstitution.TryGetSpecialType(set, unwrapped) == SpecialType.Void {
            return false
        }
        if TryGetValueNullableUnderlying(set, unwrapped, out _) {
            return false
        }
        if unwrapped is TypeParameterSymbol tp {
            return TypeParameterProvesReferenceType(set, tp, context)
        }
        if IsNonNullableValueType(set, unwrapped) {
            return false
        }
        if unwrapped is MetadataTypeSymbol definition {
            return !definition.Kinds.IsValueType
        }
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.Kinds.IsValueType
        }
        if unwrapped is MetadataArrayTypeSymbol ||
            unwrapped is RectangularArrayTypeSymbol ||
            unwrapped is ArrayTypeSymbol ||
            unwrapped is SliceTypeSymbol ||
            unwrapped is MapTypeSymbol ||
            unwrapped is SequenceTypeSymbol ||
            unwrapped is AsyncSequenceTypeSymbol ||
            unwrapped is ChannelTypeSymbol ||
            unwrapped is FunctionTypeSymbol ||
            unwrapped is DelegateTypeSymbol ||
            unwrapped is InterfaceSymbol {
            return true
        }
        if unwrapped is StructSymbol sourceStruct {
            return sourceStruct.IsClass
        }
        let special = MetadataTypeSubstitution.TryGetBuiltInSpecialType(unwrapped)
        return special == SpecialType.Object || special == SpecialType.String
    }

    /// Tells whether [`type`](paramref) is an interface definition or constructed generic interface.
    internal func IsInterfaceType(type TypeSymbol) bool {
        if type is MetadataTypeSymbol definition {
            return definition.IsInterface
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.IsInterface
        }
        return type is InterfaceSymbol || type is SequenceTypeSymbol || type is AsyncSequenceTypeSymbol
    }

    /// Tells whether [`left`](paramref) and [`right`](paramref) denote the same CLR type structurally.
    internal func AreStructurallyEqual(
        set ReferenceImageSet,
        left TypeSymbol,
        right TypeSymbol,
        context CompilationImportContext? = nil
    ) bool {
        if object.ReferenceEquals(left, right) {
            return true
        }
        let normLeft = MetadataTypeSubstitution.NormalizeSourceLinkedType(set, left, context)
        let normRight = MetadataTypeSubstitution.NormalizeSourceLinkedType(set, right, context)
        var visits = 0
        var equalPairs HashSet[(TypeSymbol, TypeSymbol)]? = nil
        return AreStructurallyEqualNormalized(set, normLeft, normRight, context, &visits, &equalPairs)
    }

    private func AreStructurallyEqualNormalized(
        set ReferenceImageSet,
        left TypeSymbol,
        right TypeSymbol,
        context CompilationImportContext?,
        ref visits int32,
        ref equalPairs HashSet[(TypeSymbol, TypeSymbol)]?
    ) bool {
        let a = UnwrapStructural(set, left)
        let b = UnwrapStructural(set, right)
        if object.ReferenceEquals(a, b) {
            return true
        }
        if equalPairs != nil && equalPairs.Contains((a, b)) {
            return true
        }
        visits++
        if equalPairs == nil && visits > 16 {
            equalPairs = HashSet[(TypeSymbol, TypeSymbol)]()
        }
        if a is MissingTypeSymbol || b is MissingTypeSymbol {
            return false
        }
        let specialA = MetadataTypeSubstitution.TryGetSpecialType(set, a)
        let specialB = MetadataTypeSubstitution.TryGetSpecialType(set, b)
        if specialA != SpecialType.None && specialA == specialB {
            return true
        }
        let aIsNullable = TryGetValueNullableUnderlying(set, a, out var innerA)
        let bIsNullable = TryGetValueNullableUnderlying(set, b, out var innerB)
        if aIsNullable || bIsNullable {
            return aIsNullable &&
                bIsNullable &&
                AreStructurallyEqualNormalized(set, innerA!!, innerB!!, context, &visits, &equalPairs)
        }
        if a is MetadataTypeSymbol defA && b is MetadataTypeSymbol defB {
            return object.ReferenceEquals(defA.Module, defB.Module) && defA.Handle == defB.Handle
        }
        if a is ConstructedMetadataTypeSymbol conA && b is ConstructedMetadataTypeSymbol conB {
            if !AreStructurallyEqualNormalized(set, conA.Definition, conB.Definition, context, &visits, &equalPairs) ||
                conA.TypeArguments.Length != conB.TypeArguments.Length {
                return false
            }
            for var i = 0; i < conA.TypeArguments.Length; i++ {
                if !AreStructurallyEqualNormalized(
                    set,
                    conA.TypeArguments[i],
                    conB.TypeArguments[i],
                    context,
                    &visits,
                    &equalPairs
                ) {
                    return false
                }
            }
            equalPairs?.Add((a, b))
            return true
        }
        if a is MetadataArrayTypeSymbol arrA && b is MetadataArrayTypeSymbol arrB {
            return arrA.IsVector == arrB.IsVector &&
                AreStructurallyEqualNormalized(set, arrA.ElementType, arrB.ElementType, context, &visits, &equalPairs)
        }
        if a is SliceTypeSymbol sliceA && b is SliceTypeSymbol sliceB {
            return AreStructurallyEqualNormalized(
                set,
                sliceA.ElementType,
                sliceB.ElementType,
                context,
                &visits,
                &equalPairs
            )
        }
        if a is SliceTypeSymbol sliceL && b is MetadataArrayTypeSymbol arrR && arrR.IsVector {
            return AreStructurallyEqualNormalized(
                set,
                sliceL.ElementType,
                arrR.ElementType,
                context,
                &visits,
                &equalPairs
            )
        }
        if a is MetadataArrayTypeSymbol arrL && arrL.IsVector && b is SliceTypeSymbol sliceR {
            return AreStructurallyEqualNormalized(
                set,
                arrL.ElementType,
                sliceR.ElementType,
                context,
                &visits,
                &equalPairs
            )
        }
        if a is RectangularArrayTypeSymbol rectA && b is RectangularArrayTypeSymbol rectB {
            return rectA.Rank == rectB.Rank &&
                AreStructurallyEqualNormalized(set, rectA.ElementType, rectB.ElementType, context, &visits, &equalPairs)
        }
        if a is ArrayTypeSymbol fixedA && b is ArrayTypeSymbol fixedB {
            return fixedA.Length == fixedB.Length &&
                AreStructurallyEqualNormalized(
                set,
                fixedA.ElementType,
                fixedB.ElementType,
                context,
                &visits,
                &equalPairs
            )
        }
        if a is PointerTypeSymbol ptrA && b is PointerTypeSymbol ptrB {
            return AreStructurallyEqualNormalized(
                set,
                ptrA.PointeeType,
                ptrB.PointeeType,
                context,
                &visits,
                &equalPairs
            )
        }
        if a is ByRefTypeSymbol refA && b is ByRefTypeSymbol refB {
            return AreStructurallyEqualNormalized(
                set,
                refA.PointeeType,
                refB.PointeeType,
                context,
                &visits,
                &equalPairs
            )
        }
        if a is MetadataFunctionPointerTypeSymbol fpA && b is MetadataFunctionPointerTypeSymbol fpB {
            if fpA.Header.RawValue != fpB.Header.RawValue ||
                fpA.RequiredParameterCount != fpB.RequiredParameterCount ||
                fpA.ParameterTypes.Length != fpB.ParameterTypes.Length {
                return false
            }
            let convsA = fpA.UnmanagedConventions
            let convsB = fpB.UnmanagedConventions
            if convsA.Length != convsB.Length {
                return false
            }
            for var i = 0; i < convsA.Length; i++ {
                if !AreStructurallyEqualNormalized(set, convsA[i], convsB[i], context, &visits, &equalPairs) {
                    return false
                }
            }
            if !AreStructurallyEqualNormalized(set, fpA.ReturnType, fpB.ReturnType, context, &visits, &equalPairs) {
                return false
            }
            for var i = 0; i < fpA.ParameterTypes.Length; i++ {
                if !AreStructurallyEqualNormalized(
                    set,
                    fpA.ParameterTypes[i],
                    fpB.ParameterTypes[i],
                    context,
                    &visits,
                    &equalPairs
                ) {
                    return false
                }
            }
            equalPairs?.Add((a, b))
            return true
        }
        if a is FunctionPointerTypeSymbol srcFpA && b is FunctionPointerTypeSymbol srcFpB {
            return srcFpA.SignatureEquals(
                srcFpB,
                (x TypeSymbol, y TypeSymbol) -> AreStructurallyEqual(set, x, y, context)
            )
        }
        if a is FunctionPointerTypeSymbol srcFpL && b is MetadataFunctionPointerTypeSymbol metaFpR {
            return SourceAndMetadataFunctionPointersEqual(set, srcFpL, metaFpR, context)
        }
        if a is MetadataFunctionPointerTypeSymbol metaFpL && b is FunctionPointerTypeSymbol srcFpR {
            return SourceAndMetadataFunctionPointersEqual(set, srcFpR, metaFpL, context)
        }
        if a is TupleTypeSymbol tupA && b is TupleTypeSymbol tupB {
            if tupA.ElementTypes.Length != tupB.ElementTypes.Length {
                return false
            }
            for var i = 0; i < tupA.ElementTypes.Length; i++ {
                if !AreStructurallyEqualNormalized(
                    set,
                    tupA.ElementTypes[i],
                    tupB.ElementTypes[i],
                    context,
                    &visits,
                    &equalPairs
                ) {
                    return false
                }
            }
            equalPairs?.Add((a, b))
            return true
        }
        if a is TupleTypeSymbol tupL && b is ConstructedMetadataTypeSymbol conR {
            return TupleMatchesConstructedValueTuple(set, tupL, conR, context)
        }
        if a is ConstructedMetadataTypeSymbol conL && b is TupleTypeSymbol tupR {
            return TupleMatchesConstructedValueTuple(set, tupR, conL, context)
        }
        // Constructed source types (class/struct, enum, interface, delegate): compare definition identity and
        // effective enclosing/own arguments recursively, ignoring reference nullability while preserving Nullable<V>.
        if a is StructSymbol structA && b is StructSymbol structB {
            return AreSameConstructedSourceType(
                set,
                structA.Definition ?? structA,
                Conversion.GetEffectiveStructTypeArguments(structA),
                structB.Definition ?? structB,
                Conversion.GetEffectiveStructTypeArguments(structB),
                context
            )
        }
        if a is EnumSymbol enumA && b is EnumSymbol enumB {
            return AreSameConstructedSourceType(
                set,
                enumA.Definition ?? enumA,
                enumA.EnclosingTypeArguments,
                enumB.Definition ?? enumB,
                enumB.EnclosingTypeArguments,
                context
            )
        }
        if a is InterfaceSymbol ifaceA && b is InterfaceSymbol ifaceB {
            return AreSameConstructedSourceType(
                set,
                ifaceA.Definition ?? ifaceA,
                Conversion.GetEffectiveInterfaceTypeArguments(ifaceA),
                ifaceB.Definition ?? ifaceB,
                Conversion.GetEffectiveInterfaceTypeArguments(ifaceB),
                context
            )
        }
        if a is DelegateTypeSymbol delA && b is DelegateTypeSymbol delB {
            return AreSameConstructedSourceType(
                set,
                delA.Definition ?? delA,
                delA.TypeArguments,
                delB.Definition ?? delB,
                delB.TypeArguments,
                context
            )
        }
        // Project CLR-backed G# alias symbols (MapTypeSymbol, SequenceTypeSymbol, AsyncSequenceTypeSymbol,
        // ChannelTypeSymbol, FunctionTypeSymbol) to their canonical metadata constructions for structural identity.
        let projA = if MetadataTypeSubstitution.TryProjectToMetadataShape(set, a, out var pa, context) && pa != nil {
            pa
        } else {
            default(TypeSymbol?)
        }
        let projB = if MetadataTypeSubstitution.TryProjectToMetadataShape(set, b, out var pb, context) && pb != nil {
            pb
        } else {
            default(TypeSymbol?)
        }
        if projA != nil || projB != nil {
            return AreStructurallyEqual(set, projA ?? a, projB ?? b, context)
        }
        return false
    }

    private func AreSameConstructedSourceType(
        set ReferenceImageSet,
        defA TypeSymbol,
        argsA ImmutableArray[TypeSymbol],
        defB TypeSymbol,
        argsB ImmutableArray[TypeSymbol],
        context CompilationImportContext?
    ) bool {
        if !object.ReferenceEquals(defA, defB) {
            return false
        }
        let lenA = if argsA.IsDefault {
            0
        } else {
            argsA.Length
        }
        let lenB = if argsB.IsDefault {
            0
        } else {
            argsB.Length
        }
        if lenA != lenB {
            return false
        }
        for var i = 0; i < lenA; i++ {
            if !AreStructurallyEqual(set, argsA[i], argsB[i], context) {
                return false
            }
        }
        return true
    }

    private func SourceAndMetadataFunctionPointersEqual(
        set ReferenceImageSet,
        sourceFp FunctionPointerTypeSymbol,
        metaFp MetadataFunctionPointerTypeSymbol,
        context CompilationImportContext?
    ) bool {
        if metaFp.Header.IsInstance ||
            metaFp.RequiredParameterCount != metaFp.ParameterTypes.Length ||
            sourceFp.ParameterTypes.Length != metaFp.ParameterTypes.Length {
            return false
        }
        let cc = metaFp.Header.CallingConvention
        let metaConvs = metaFp.UnmanagedConventions
        if sourceFp.IsManaged {
            if cc != SignatureCallingConvention.Default || !metaConvs.IsEmpty {
                return false
            }
        } else if sourceFp.IsUnmanagedExtended {
            if cc != SignatureCallingConvention.Unmanaged || metaConvs.Length != sourceFp.UnmanagedConventions.Length {
                return false
            }
            for var i = 0; i < metaConvs.Length; i++ {
                if !CallingConventionModifierMatchesShortName(metaConvs[i], sourceFp.UnmanagedConventions[i]) {
                    return false
                }
            }
        } else {
            let expectedCc = switch sourceFp.CallingConvention {
                case CallingConvention.Cdecl: SignatureCallingConvention.CDecl
                case CallingConvention.StdCall: SignatureCallingConvention.StdCall
                case CallingConvention.ThisCall: SignatureCallingConvention.ThisCall
                case CallingConvention.FastCall: SignatureCallingConvention.FastCall
                default: SignatureCallingConvention.Default
            }
            if expectedCc == SignatureCallingConvention.Default || cc != expectedCc || !metaConvs.IsEmpty {
                return false
            }
        }
        if !AreStructurallyEqual(set, sourceFp.ReturnType, metaFp.ReturnType, context) {
            return false
        }
        for var i = 0; i < sourceFp.ParameterTypes.Length; i++ {
            if !AreStructurallyEqual(set, sourceFp.ParameterTypes[i], metaFp.ParameterTypes[i], context) {
                return false
            }
        }
        return true
    }

    private func CallingConventionModifierMatchesShortName(modifierType TypeSymbol, expectedShortName string) bool {
        const prefix = "System.Runtime.CompilerServices.CallConv"
        let key = MetadataTypeKeys.Of(modifierType)
        let separator = key.IndexOf('!')
        let fullName = if separator >= 0 {
            key.Substring(separator + 1)
        } else {
            key
        }
        return fullName.StartsWith(prefix, StringComparison.Ordinal) && string.Equals(
            fullName.Substring(prefix.Length),
            expectedShortName,
            StringComparison.Ordinal
        )
    }

    private func TupleMatchesConstructedValueTuple(
        set ReferenceImageSet,
        tuple TupleTypeSymbol,
        constructed ConstructedMetadataTypeSymbol,
        context CompilationImportContext?
    ) bool -> TupleSliceMatchesConstructedValueTuple(set, tuple.ElementTypes, 0, constructed, context)

    private func TupleSliceMatchesConstructedValueTuple(
        set ReferenceImageSet,
        elements ImmutableArray[TypeSymbol],
        startIndex int32,
        constructed ConstructedMetadataTypeSymbol,
        context CompilationImportContext?
    ) bool {
        let remaining = elements.Length - startIndex
        if remaining <= 0 {
            return false
        }
        if remaining <= 7 {
            let expectedSpecial = cast[SpecialType](cast[int32](SpecialType.ValueTuple1) + remaining - 1)
            if !set.IsWellKnown(constructed.Definition.Module, constructed.Definition.Handle, expectedSpecial) ||
                constructed.TypeArguments.Length != remaining {
                return false
            }
            for var i = 0; i < remaining; i++ {
                if !AreStructurallyEqual(set, elements[startIndex + i], constructed.TypeArguments[i], context) {
                    return false
                }
            }
            return true
        }
        if !set.IsWellKnown(constructed.Definition.Module, constructed.Definition.Handle, SpecialType.ValueTuple8) ||
            constructed.TypeArguments.Length != 8 {
            return false
        }
        for var i = 0; i < 7; i++ {
            if !AreStructurallyEqual(set, elements[startIndex + i], constructed.TypeArguments[i], context) {
                return false
            }
        }
        let restArg = UnwrapStructural(set, constructed.TypeArguments[7])
        return restArg is ConstructedMetadataTypeSymbol restCon &&
            TupleSliceMatchesConstructedValueTuple(set, elements, startIndex + 7, restCon, context)
    }

    /// Computes the transitive interface closure of [`type`](paramref) in deterministic order, substituting generic
    /// arguments along both base-class and interface inheritance edges (ADR-0209 Q5).
    internal func GetAllInterfaces(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) ImmutableArray[TypeSymbol] {
        let unwrapped = UnwrapStructural(set, MetadataTypeSubstitution.NormalizeSourceLinkedType(set, type, context))
        if unwrapped is MissingTypeSymbol ||
            unwrapped is PointerTypeSymbol ||
            unwrapped is ByRefTypeSymbol ||
            unwrapped is MetadataFunctionPointerTypeSymbol ||
            unwrapped is FunctionPointerTypeSymbol ||
            object.ReferenceEquals(unwrapped, TypeSymbol.Error) {
            return ImmutableArray[TypeSymbol].Empty
        }

        let collected = List[TypeSymbol]()
        let queue = Queue[TypeSymbol]()

        if TryGetRankOneArrayShape(unwrapped, out var rankOneElem, out var isVector) {
            if let arrayDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array)) {
                EnqueueDirectInterfaces(set, arrayDef, context, collected, queue)
            }
            if isVector {
                AddSzArrayGenericInterfaces(set, rankOneElem!!, context, collected, queue)
            }
        } else if unwrapped is RectangularArrayTypeSymbol {
            if let arrayDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array)) {
                EnqueueDirectInterfaces(set, arrayDef, context, collected, queue)
            }
        } else if TryGetValueNullableUnderlying(set, unwrapped, out _) {
            // System.Nullable<T> declares no interfaces in CLR metadata.
            if let nullableDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Nullable)) {
                EnqueueDirectInterfaces(set, nullableDef, context, collected, queue)
            }
        } else if unwrapped is TypeParameterSymbol tp {
            // Traverse direct, dependent, and base-class constraint bounds with cycle guards (ADR-0209 Q5).
            let visitedParams = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            let paramQueue = Queue[TypeParameterSymbol]()
            let visitedBases = List[TypeSymbol]()
            visitedParams.Add(tp)
            paramQueue.Enqueue(tp)
            while paramQueue.Count > 0 {
                let currentParam = paramQueue.Dequeue()
                for constraint in GetTypeParameterConstraints(set, currentParam, context) {
                    let bound = UnwrapStructural(set, constraint)
                    if bound is MissingTypeSymbol {
                        continue
                    }
                    if bound is TypeParameterSymbol depParam {
                        if visitedParams.Add(depParam) {
                            paramQueue.Enqueue(depParam)
                        }
                    } else if IsInterfaceType(bound) {
                        AddInterfaceIfNew(set, bound, context, collected, queue)
                    } else {
                        EnqueueBaseChainInterfaces(set, bound, context, visitedBases, collected, queue)
                    }
                }
            }
        } else {
            // Walk the type and its entire base-class chain, enqueuing direct interfaces at every level.
            let visitedBases = List[TypeSymbol]()
            EnqueueBaseChainInterfaces(set, unwrapped, context, visitedBases, collected, queue)
        }

        while queue.Count > 0 {
            let iface = queue.Dequeue()
            EnqueueDirectInterfaces(set, iface, context, collected, queue)
        }

        let result = ImmutableArray.CreateBuilder[TypeSymbol](collected.Count)
        for iface in collected {
            result.Add(iface)
        }
        return result.MoveToImmutable()
    }

    /// Tells whether [`source`](paramref) is structurally assignable to [`target`](paramref) under CLR rules:
    /// identity, base-class chain (Q4), transitive interface closure (Q5), generic interface/delegate variance (Q13),
    /// array covariance & SZ-array generic interfaces, `Nullable<V>` lifting (when [`allowNullableLift`](paramref)
    /// is `true`), and type-parameter bounds (ADR-0209 Q15).
    internal func IsAssignableTo(
        set ReferenceImageSet,
        source TypeSymbol,
        target TypeSymbol,
        context CompilationImportContext? = nil,
        allowNullableLift bool = true
    ) bool -> IsAssignableToCore(set, source, target, context, allowNullableLift, inProgress: nil)

    /// Returns every constraint type declared on [`parameter`](paramref), in deterministic order, normalizing any
    /// legacy `ImportedTypeSymbol` links attached to source-declared type parameters.
    internal func GetTypeParameterConstraints(
        set ReferenceImageSet,
        parameter TypeParameterSymbol,
        context CompilationImportContext? = nil
    ) ImmutableArray[TypeSymbol] {
        if !parameter.MetadataConstraintTypes.IsDefault {
            return parameter.MetadataConstraintTypes
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
        if parameter.TypeParameterBound is {} tpBound {
            builder.Add(tpBound)
        }
        if parameter.ClassConstraint is {} classBound {
            builder.Add(MetadataTypeSubstitution.NormalizeSourceLinkedType(set, classBound, context))
        }
        if parameter.InterfaceConstraint is {} sourceIface {
            builder.Add(sourceIface)
        }
        if parameter.ClrInterfaceConstraint is {} clrIface {
            builder.Add(MetadataTypeSubstitution.NormalizeSourceLinkedType(set, clrIface, context))
        }
        return builder.ToImmutable()
    }

    /// Returns every raw constraint type declared on [`parameter`](paramref), in deterministic order.
    internal func GetTypeParameterConstraints(parameter TypeParameterSymbol) ImmutableArray[TypeSymbol] {
        if !parameter.MetadataConstraintTypes.IsDefault {
            return parameter.MetadataConstraintTypes
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
        if parameter.TypeParameterBound is {} tpBound {
            builder.Add(tpBound)
        }
        if parameter.ClassConstraint is {} classBound {
            builder.Add(classBound)
        }
        if parameter.InterfaceConstraint is {} sourceIface {
            builder.Add(sourceIface)
        }
        if parameter.ClrInterfaceConstraint is {} clrIface {
            builder.Add(clrIface)
        }
        return builder.ToImmutable()
    }

    /// Tells whether [`parameter`](paramref) proves a non-nullable value-type constraint directly or transitively.
    internal func TypeParameterHasValueTypeConstraint(parameter TypeParameterSymbol) bool {
        let visited = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
        let queue = Queue[TypeParameterSymbol]()
        visited.Add(parameter)
        queue.Enqueue(parameter)
        while queue.Count > 0 {
            let current = queue.Dequeue()
            if current.HasValueTypeConstraint || current.HasUnmanagedConstraint {
                return true
            }
            for constraint in GetTypeParameterConstraints(current) {
                let unwrapped = MetadataModifiers.Strip(constraint)
                if unwrapped is TypeParameterSymbol bound && visited.Add(bound) {
                    queue.Enqueue(bound)
                }
            }
        }
        return false
    }

    /// Tells whether [`parameter`](paramref) proves a reference type: either its own `class` constraint, or a
    /// concrete non-universal reference base-class constraint (excluding `System.Object`, `System.ValueType`,
    /// `System.Enum`, and interfaces) directly or through dependent type-parameter bounds.
    /// @remarks A dependent bound `where U : class where T : U` does NOT prove `T` is a reference type because `U`
    /// can be `System.Object` while `T` is a value type (see `Adr0193NullabilityImportRuleTests`).
    internal func TypeParameterProvesReferenceType(
        set ReferenceImageSet,
        parameter TypeParameterSymbol,
        context CompilationImportContext? = nil
    ) bool {
        if parameter.HasReferenceTypeConstraint {
            return true
        }
        let visited = HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
        let queue = Queue[TypeParameterSymbol]()
        visited.Add(parameter)
        queue.Enqueue(parameter)
        while queue.Count > 0 {
            let current = queue.Dequeue()
            for constraint in GetTypeParameterConstraints(set, current, context) {
                let unwrapped = UnwrapStructural(set, constraint)
                if unwrapped is TypeParameterSymbol bound {
                    if visited.Add(bound) {
                        queue.Enqueue(bound)
                    }
                } else if IsNonUniversalReferenceClassConstraint(set, unwrapped) {
                    return true
                }
            }
        }
        return false
    }

    /// Tells whether [`parameter`](paramref) guarantees a public parameterless constructor: either its own `new()`
    /// constraint, or an independently proven non-nullable value-type constraint (`struct`).
    /// @remarks Does NOT inherit `new()` from a dependent `where T : U where U : new()` bound, because `T` can be a
    /// derived class without a public parameterless constructor.
    internal func TypeParameterHasDefaultConstructorConstraint(parameter TypeParameterSymbol) bool {
        if parameter.HasDefaultConstructorConstraint {
            return true
        }
        return TypeParameterHasValueTypeConstraint(parameter)
    }

    private func IsAssignableToCore(
        set ReferenceImageSet,
        rawSource TypeSymbol,
        rawTarget TypeSymbol,
        context CompilationImportContext?,
        allowNullableLift bool,
        inProgress List[(TypeSymbol, TypeSymbol)]?
    ) bool {
        var source = UnwrapStructural(set, MetadataTypeSubstitution.NormalizeSourceLinkedType(set, rawSource, context))
        var target = UnwrapStructural(set, MetadataTypeSubstitution.NormalizeSourceLinkedType(set, rawTarget, context))

        // Project CLR-backed G# alias symbols (Tuple, Map, Sequence, AsyncSequence, Channel, Function) onto their
        // canonical metadata shapes so identity, variance, base-chain, and interface closure share one path.
        if MetadataTypeSubstitution.TryProjectToMetadataShape(set, source, out var projectedSource, context) &&
            projectedSource != nil {
            source = UnwrapStructural(set, projectedSource)
        }
        if MetadataTypeSubstitution.TryProjectToMetadataShape(set, target, out var projectedTarget, context) &&
            projectedTarget != nil {
            target = UnwrapStructural(set, projectedTarget)
        }

        if AreStructurallyEqual(set, source, target, context) {
            return true
        }
        if source is MissingTypeSymbol || target is MissingTypeSymbol || object.ReferenceEquals(
            source,
            TypeSymbol.Error
        ) ||
            object.ReferenceEquals(target, TypeSymbol.Error) {
            return false
        }

        // Non-identical open generic-definition targets are never assignable targets (MLC Assignability.cs:36-39).
        if target is MetadataTypeSymbol targetOpenDef && !targetOpenDef.TypeParameters.IsEmpty {
            return false
        }
        // Open generic-definition sources normalize to their self-construction over their own type parameters
        // (MLC Assignability.cs:36-39), enabling G<> -> G<T> and covariant ICo<> -> ICo<object>.
        if source is MetadataTypeSymbol sourceOpenDef && !sourceOpenDef.TypeParameters.IsEmpty {
            if MetadataTypeSubstitution.TryConstruct(
                set,
                sourceOpenDef,
                MetadataTypeParameters.CastUp(sourceOpenDef.TypeParameters),
                out var selfConstructed,
                context
            ) &&
                selfConstructed != nil {
                source = UnwrapStructural(set, selfConstructed)
                if AreStructurallyEqual(set, source, target, context) {
                    return true
                }
            }
        }

        // Cycle guard for recursive variance, pointer/byref, and F-bounded type-parameter checks.
        if inProgress != nil {
            for pair in inProgress {
                if AreStructurallyEqual(set, pair.Item1, source, context) &&
                    AreStructurallyEqual(set, pair.Item2, target, context) {
                    return false
                }
            }
        }

        // Matching pointer-to-pointer (T* -> U*) and byref-to-byref (T& -> U&) pairs follow element compatibility
        // (including reduced signed/unsigned & enum elements), while pointer/byref/fnptr-to-object stays rejected.
        if source is PointerTypeSymbol srcPtr && target is PointerTypeSymbol tgtPtr {
            let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
            active.Add((source, target))
            let ok = IsArrayElementAssignable(set, srcPtr.PointeeType, tgtPtr.PointeeType, context, active)
            active.RemoveAt(active.Count - 1)
            return ok
        }
        if source is ByRefTypeSymbol srcRef && target is ByRefTypeSymbol tgtRef {
            let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
            active.Add((source, target))
            let ok = IsArrayElementAssignable(set, srcRef.PointeeType, tgtRef.PointeeType, context, active)
            active.RemoveAt(active.Count - 1)
            return ok
        }
        if IsNonAssignableSpecialShape(source) || IsNonAssignableSpecialShape(target) {
            return false
        }

        // System.Object is the universal supertype for interfaces, type parameters, arrays, Nullable<V>, tuples,
        // built-ins, and source types. Non-interface metadata definitions fall through to the base-class walk so a
        // synthetic base-less TypeDef (BaseType == nil) is not treated as deriving from System.Object.
        if MetadataTypeSubstitution.TryGetSpecialType(set, target) == SpecialType.Object {
            if IsInterfaceType(source) ||
                source is TypeParameterSymbol ||
                source is MetadataArrayTypeSymbol ||
                source is RectangularArrayTypeSymbol ||
                source is ArrayTypeSymbol ||
                source is TupleTypeSymbol ||
                source is StructSymbol ||
                source is EnumSymbol ||
                source is DelegateTypeSymbol ||
                source is SliceTypeSymbol ||
                source is MapTypeSymbol ||
                source is FunctionTypeSymbol ||
                TryGetValueNullableUnderlying(set, source, out _) ||
                MetadataTypeSubstitution.TryGetBuiltInSpecialType(source) != SpecialType.None {
                return true
            }
        }

        // Value-type lifting: T -> System.Nullable<T>.
        // Excluded for generic type-parameter sources (MLC Assignability.cs:43) and for generic constraint checks
        // (CoreCLR CanCastTo / typehandle.cpp:656-666).
        if allowNullableLift &&
            !(source is TypeParameterSymbol) &&
            TryGetValueNullableUnderlying(set, target, out var targetNullableUnderlying) {
            return AreStructurallyEqual(set, source, targetNullableUnderlying!!, context)
        }

        // Type-parameter source: assignable to its base-class, interface, and type-parameter constraints (transitively).
        if source is TypeParameterSymbol sourceTp {
            let targetSpecial = MetadataTypeSubstitution.TryGetSpecialType(set, target)
            if targetSpecial == SpecialType.ValueType && TypeParameterHasValueTypeConstraint(sourceTp) {
                return true
            }
            let constraints = GetTypeParameterConstraints(set, sourceTp, context)
            if constraints.IsEmpty {
                return false
            }
            let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
            active.Add((source, target))
            for constraint in constraints {
                if IsAssignableToCore(set, constraint, target, context, allowNullableLift, active) {
                    active.RemoveAt(active.Count - 1)
                    return true
                }
            }
            active.RemoveAt(active.Count - 1)
            return false
        }

        // No concrete type is assignable to an open type parameter.
        if target is TypeParameterSymbol {
            return false
        }

        // Rank-1 arrays (MetadataArrayTypeSymbol, SliceTypeSymbol, ArrayTypeSymbol): covariance, reduced-element
        // identity, T[] -> U[*], SZ-array generic interfaces (for valid generic-argument elements only), and System.Array.
        if TryGetRankOneArrayShape(source, out var sourceRankOneElem, out var sourceIsVector) {
            if TryGetRankOneArrayShape(target, out var targetRankOneElem, out var targetIsVector) &&
                (sourceIsVector || !targetIsVector) {
                let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
                active.Add((source, target))
                let ok = IsArrayElementAssignable(set, sourceRankOneElem!!, targetRankOneElem!!, context, active)
                active.RemoveAt(active.Count - 1)
                if ok {
                    return true
                }
            }
            if sourceIsVector &&
                CanBeSzArrayGenericInterfaceElement(set, sourceRankOneElem!!) &&
                target is ConstructedMetadataTypeSymbol targetIface &&
                targetIface.TypeArguments.Length == 1 &&
                IsSzArrayGenericInterface(set, targetIface.Definition) {
                let targetElem = targetIface.TypeArguments[0]
                let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
                active.Add((source, target))
                let ok = IsArrayElementAssignable(set, sourceRankOneElem!!, targetElem, context, active)
                active.RemoveAt(active.Count - 1)
                if ok {
                    return true
                }
            }
            if let arrayDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array)) {
                return IsAssignableToCore(set, arrayDef, target, context, allowNullableLift, inProgress)
            }
            return false
        }
        if source is RectangularArrayTypeSymbol sourceRect {
            if target is RectangularArrayTypeSymbol targetRect && sourceRect.Rank == targetRect.Rank {
                let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
                active.Add((source, target))
                let ok = IsArrayElementAssignable(set, sourceRect.ElementType, targetRect.ElementType, context, active)
                active.RemoveAt(active.Count - 1)
                if ok {
                    return true
                }
            }
            if let arrayDef = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array)) {
                return IsAssignableToCore(set, arrayDef, target, context, allowNullableLift, inProgress)
            }
            return false
        }

        // Generic variance on identical constructed metadata or source interface/delegate definitions.
        if TryMatchSameDefinitionVariant(set, source, target, context, inProgress) {
            return true
        }

        // Target is an interface: check transitive interface closure with variance (metadata and source interfaces).
        if IsInterfaceType(target) {
            let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
            active.Add((source, target))
            for iface in GetAllInterfaces(set, source, context) {
                if AreStructurallyEqual(set, iface, target, context) {
                    active.RemoveAt(active.Count - 1)
                    return true
                }
                if TryMatchSameDefinitionVariant(set, iface, target, context, active) {
                    active.RemoveAt(active.Count - 1)
                    return true
                }
            }
            active.RemoveAt(active.Count - 1)
            return false
        }

        // Base-class chain walk (Q4 with Q14 substitution).
        let visitedBases = List[TypeSymbol]{source}
        var current = source
        while true {
            let baseType = MetadataTypeSubstitution.GetSubstitutedBaseType(set, current, context)
            if baseType == nil || baseType is MissingTypeSymbol {
                return false
            }
            let unwrappedBase = UnwrapStructural(set, baseType)
            if AreStructurallyEqual(set, unwrappedBase, target, context) {
                return true
            }
            if ContainsStructurallyEqual(set, visitedBases, unwrappedBase, context) {
                return false
            }
            visitedBases.Add(unwrappedBase)
            current = unwrappedBase
        }
    }

    // Array-element-compatible-with (ECMA-335 III.1.8.1.2.3 & MLC Assignability.cs:242): exact identity, reduced
    // signed-integer / enum identity, or reference-type covariance (reference proof required only on source element).
    private func IsArrayElementAssignable(
        set ReferenceImageSet,
        sourceElement TypeSymbol,
        targetElement TypeSymbol,
        context CompilationImportContext?,
        inProgress List[(TypeSymbol, TypeSymbol)]
    ) bool {
        if AreStructurallyEqual(set, sourceElement, targetElement, context) {
            return true
        }
        if AreReducedArrayElementsEqual(set, sourceElement, targetElement) {
            return true
        }
        return IsReferenceTypeForVariance(set, sourceElement, context) &&
            IsAssignableToCore(set, sourceElement, targetElement, context, allowNullableLift: true, inProgress)
    }

    private func AreReducedArrayElementsEqual(set ReferenceImageSet, left TypeSymbol, right TypeSymbol) bool {
        let reducedLeft = TryGetReducedArrayElementSpecialType(set, left)
        if reducedLeft == SpecialType.None {
            return false
        }
        return reducedLeft == TryGetReducedArrayElementSpecialType(set, right)
    }

    private func TryGetReducedArrayElementSpecialType(set ReferenceImageSet, type TypeSymbol) SpecialType {
        var current = UnwrapStructural(set, type)
        if current is EnumSymbol sourceEnum {
            current = UnwrapStructural(set, sourceEnum.UnderlyingType)
        } else if MetadataTypeSubstitution.TryGetMetadataDefinition(set, current) is {} def && def.Kinds.IsEnum {
            if TryGetEnumUnderlyingType(def) is {} underlying {
                current = UnwrapStructural(set, underlying)
            } else {
                return SpecialType.None
            }
        }
        return switch MetadataTypeSubstitution.TryGetSpecialType(set, current) {
            case SpecialType.SByte, SpecialType.Byte: SpecialType.SByte
            case SpecialType.Int16, SpecialType.UInt16: SpecialType.Int16
            case SpecialType.Int32, SpecialType.UInt32: SpecialType.Int32
            case SpecialType.Int64, SpecialType.UInt64: SpecialType.Int64
            case SpecialType.IntPtr, SpecialType.UIntPtr: SpecialType.IntPtr
            default: SpecialType.None
        }
    }

    private func TryGetEnumUnderlyingType(enumDefinition MetadataTypeSymbol) TypeSymbol? {
        for field in enumDefinition.Fields {
            if (field.Flags & FieldAttributes.Static) == 0 {
                return field.FieldType
            }
        }
        return nil
    }

    private func EnqueueBaseChainInterfaces(
        set ReferenceImageSet,
        start TypeSymbol,
        context CompilationImportContext?,
        visitedBases List[TypeSymbol],
        collected List[TypeSymbol],
        queue Queue[TypeSymbol]
    ) {
        var current TypeSymbol? = start
        while current != nil {
            if ContainsStructurallyEqual(set, visitedBases, current, context) {
                break
            }
            visitedBases.Add(current)
            EnqueueDirectInterfaces(set, current, context, collected, queue)
            let next = MetadataTypeSubstitution.GetSubstitutedBaseType(set, current, context)
            if next == nil || next is MissingTypeSymbol {
                break
            }
            current = UnwrapStructural(set, next)
        }
    }

    private func TryMatchSameDefinitionVariant(
        set ReferenceImageSet,
        source TypeSymbol,
        target TypeSymbol,
        context CompilationImportContext?,
        inProgress List[(TypeSymbol, TypeSymbol)]?
    ) bool {
        if source is ConstructedMetadataTypeSymbol sourceCon &&
            target is ConstructedMetadataTypeSymbol targetCon &&
            AreStructurallyEqual(set, sourceCon.Definition, targetCon.Definition, context) {
            let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
            active.Add((source, target))
            let ok = AreGenericArgumentsVariantAssignable(set, sourceCon, targetCon, context, active)
            active.RemoveAt(active.Count - 1)
            return ok
        }
        if source is InterfaceSymbol sourceIface && target is InterfaceSymbol targetIface {
            let srcDef = sourceIface.Definition ?? sourceIface
            let tgtDef = targetIface.Definition ?? targetIface
            if object.ReferenceEquals(srcDef, tgtDef) &&
                !sourceIface.TypeArguments.IsDefaultOrEmpty &&
                !targetIface.TypeArguments.IsDefaultOrEmpty {
                if !EnclosingTypeArgumentsEqual(
                    set,
                    sourceIface.EnclosingTypeArguments,
                    targetIface.EnclosingTypeArguments,
                    context
                ) {
                    return false
                }
                let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
                active.Add((source, target))
                let ok = AreSourceTypeParametersVariantAssignable(
                    set,
                    srcDef.TypeParameters,
                    sourceIface.TypeArguments,
                    targetIface.TypeArguments,
                    context,
                    active
                )
                active.RemoveAt(active.Count - 1)
                return ok
            }
        }
        if source is DelegateTypeSymbol sourceDel && target is DelegateTypeSymbol targetDel {
            let srcDef = sourceDel.Definition ?? sourceDel
            let tgtDef = targetDel.Definition ?? targetDel
            if object.ReferenceEquals(srcDef, tgtDef) &&
                !sourceDel.TypeArguments.IsDefaultOrEmpty &&
                !targetDel.TypeArguments.IsDefaultOrEmpty {
                let active = inProgress ?? List[(TypeSymbol, TypeSymbol)]()
                active.Add((source, target))
                let ok = AreSourceTypeParametersVariantAssignable(
                    set,
                    srcDef.TypeParameters,
                    sourceDel.TypeArguments,
                    targetDel.TypeArguments,
                    context,
                    active
                )
                active.RemoveAt(active.Count - 1)
                return ok
            }
        }
        return false
    }

    private func EnclosingTypeArgumentsEqual(
        set ReferenceImageSet,
        left ImmutableArray[TypeSymbol],
        right ImmutableArray[TypeSymbol],
        context CompilationImportContext?
    ) bool {
        let leftLen = if left.IsDefault {
            0
        } else {
            left.Length
        }
        let rightLen = if right.IsDefault {
            0
        } else {
            right.Length
        }
        if leftLen != rightLen {
            return false
        }
        for var i = 0; i < leftLen; i++ {
            if !AreStructurallyEqual(set, left[i], right[i], context) {
                return false
            }
        }
        return true
    }

    // Shared variance matcher (MLC Assignability.cs:206-216): requires the reference-type proof only on the source of
    // the argument conversion (`srcArg` for covariant `out`, `tgtArg` for contravariant `in`).
    private func AreVariantPairAssignable(
        set ReferenceImageSet,
        variance TypeParameterVariance,
        srcArg TypeSymbol,
        tgtArg TypeSymbol,
        context CompilationImportContext?,
        inProgress List[(TypeSymbol, TypeSymbol)]
    ) bool {
        if AreStructurallyEqual(set, srcArg, tgtArg, context) {
            return true
        }
        if variance == TypeParameterVariance.Out {
            return IsReferenceTypeForVariance(set, srcArg, context) &&
                IsAssignableToCore(set, srcArg, tgtArg, context, allowNullableLift: true, inProgress)
        }
        if variance == TypeParameterVariance.In {
            return IsReferenceTypeForVariance(set, tgtArg, context) &&
                IsAssignableToCore(set, tgtArg, srcArg, context, allowNullableLift: true, inProgress)
        }
        return false
    }

    private func AreSourceTypeParametersVariantAssignable(
        set ReferenceImageSet,
        parameters ImmutableArray[TypeParameterSymbol],
        sourceArgs ImmutableArray[TypeSymbol],
        targetArgs ImmutableArray[TypeSymbol],
        context CompilationImportContext?,
        inProgress List[(TypeSymbol, TypeSymbol)]
    ) bool {
        if parameters.IsDefault || parameters.Length != sourceArgs.Length || parameters.Length != targetArgs.Length {
            return false
        }
        for var i = 0; i < parameters.Length; i++ {
            if !AreVariantPairAssignable(
                set,
                parameters[i].Variance,
                sourceArgs[i],
                targetArgs[i],
                context,
                inProgress
            ) {
                return false
            }
        }
        return true
    }

    private func AreGenericArgumentsVariantAssignable(
        set ReferenceImageSet,
        source ConstructedMetadataTypeSymbol,
        target ConstructedMetadataTypeSymbol,
        context CompilationImportContext?,
        inProgress List[(TypeSymbol, TypeSymbol)]
    ) bool {
        let parameters = target.Definition.GenericParameters
        if parameters.Length != target.TypeArguments.Length || parameters.Length != source.TypeArguments.Length {
            return false
        }
        for var i = 0; i < parameters.Length; i++ {
            let variance = MetadataTypeParameters.VarianceOf(parameters[i].Attributes)
            if !AreVariantPairAssignable(
                set,
                variance,
                source.TypeArguments[i],
                target.TypeArguments[i],
                context,
                inProgress
            ) {
                return false
            }
        }
        return true
    }

    private func TryGetRankOneArrayShape(type TypeSymbol, out elementType TypeSymbol?, out isVector bool) bool {
        if type is MetadataArrayTypeSymbol arr {
            elementType = arr.ElementType
            isVector = arr.IsVector
            return true
        }
        if type is SliceTypeSymbol slice {
            elementType = slice.ElementType
            isVector = true
            return true
        }
        if type is ArrayTypeSymbol fixedArr {
            elementType = fixedArr.ElementType
            isVector = true
            return true
        }
        elementType = nil
        isVector = false
        return false
    }

    // CoreCLR excludes pointers, function pointers, by-refs, void, and by-ref-like types from SZ-array generic
    // interface synthesis (RuntimeType.CoreCLR.cs:962-966).
    private func CanBeSzArrayGenericInterfaceElement(set ReferenceImageSet, elementType TypeSymbol) bool {
        let unwrapped = UnwrapStructural(set, elementType)
        if IsNonAssignableSpecialShape(unwrapped) || unwrapped is MissingTypeSymbol || object.ReferenceEquals(
            unwrapped,
            TypeSymbol.Error
        ) ||
            MetadataTypeSubstitution.TryGetSpecialType(set, unwrapped) == SpecialType.Void ||
            IsByRefLike(set, unwrapped) {
            return false
        }
        return true
    }

    private func IsSzArrayGenericInterface(set ReferenceImageSet, definition MetadataTypeSymbol) bool {
        if !definition.Module.IsCoreLibrary {
            return false
        }
        for name in SzArrayGenericInterfaceNames {
            if string.Equals(definition.FullName, name, StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    private func AddSzArrayGenericInterfaces(
        set ReferenceImageSet,
        elementType TypeSymbol,
        context CompilationImportContext?,
        collected List[TypeSymbol],
        queue Queue[TypeSymbol]
    ) {
        if !CanBeSzArrayGenericInterfaceElement(set, elementType) {
            return
        }
        for name in SzArrayGenericInterfaceNames {
            let resolved = set.TryResolveVisibleName(name, requireCoreLibrary: true)
            if resolved == nil {
                continue
            }
            let ifaceDef = set.GetTypeSymbol(resolved)
            if ifaceDef == nil || ifaceDef.TypeParameters.Length != 1 {
                continue
            }
            if MetadataTypeSubstitution.TryConstruct(
                set,
                ifaceDef,
                ImmutableArray.Create(elementType),
                out var constructed,
                context
            ) &&
                constructed != nil {
                AddInterfaceIfNew(set, constructed, context, collected, queue)
            }
        }
    }

    private func EnqueueDirectInterfaces(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext?,
        collected List[TypeSymbol],
        queue Queue[TypeSymbol]
    ) {
        for iface in MetadataTypeSubstitution.GetSubstitutedDirectInterfaces(set, type, context) {
            if iface is MissingTypeSymbol {
                continue
            }
            AddInterfaceIfNew(set, UnwrapStructural(set, iface), context, collected, queue)
        }
    }

    private func AddInterfaceIfNew(
        set ReferenceImageSet,
        iface TypeSymbol,
        context CompilationImportContext?,
        collected List[TypeSymbol],
        queue Queue[TypeSymbol]
    ) {
        if !ContainsStructurallyEqual(set, collected, iface, context) {
            collected.Add(iface)
            queue.Enqueue(iface)
        }
    }

    private func ContainsStructurallyEqual(
        set ReferenceImageSet,
        items List[TypeSymbol],
        candidate TypeSymbol,
        context CompilationImportContext?
    ) bool {
        for item in items {
            if AreStructurallyEqual(set, item, candidate, context) {
                return true
            }
        }
        return false
    }

    private func IsNonAssignableSpecialShape(type TypeSymbol) bool -> type is PointerTypeSymbol ||
        type is ByRefTypeSymbol ||
        type is MetadataFunctionPointerTypeSymbol ||
        type is FunctionPointerTypeSymbol

    private func IsNonUniversalReferenceClassConstraint(set ReferenceImageSet, type TypeSymbol) bool {
        if type is StructSymbol sourceStruct {
            return sourceStruct.IsClass
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return !constructed.Definition.IsInterface && !constructed.Definition.Kinds.IsValueType
        }
        if type is MetadataTypeSymbol definition {
            if definition.IsInterface || definition.Kinds.IsValueType {
                return false
            }
            let special = MetadataTypeSubstitution.TryGetSpecialType(set, definition)
            return special != SpecialType.Object && special != SpecialType.ValueType && special != SpecialType.Enum
        }
        return object.ReferenceEquals(type, TypeSymbol.String)
    }

    private func StripModifiersAndPlatform(type TypeSymbol) TypeSymbol {
        var current = type
        while true {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            return current
        }
    }
}
