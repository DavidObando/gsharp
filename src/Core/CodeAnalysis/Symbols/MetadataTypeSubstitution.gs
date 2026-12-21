// <copyright file="MetadataTypeSubstitution.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection

/// Maps generic type parameters and generic method parameters to their replacement type symbols (ADR-0209 Q14).
/// @remarks When parameter lists are supplied, replacement matches by reference identity so shadowed or foreign type
/// parameters with the same ordinal are never substituted. When a parameter list is empty and arguments are supplied,
/// replacement matches positionally by ordinal and owner kind.
internal class MetadataTypeMap {
    internal init(
        typeParameters ImmutableArray[TypeParameterSymbol],
        typeArguments ImmutableArray[TypeSymbol],
        methodParameters ImmutableArray[TypeParameterSymbol],
        methodArguments ImmutableArray[TypeSymbol]
    ) {
        TypeParameters = if typeParameters.IsDefault {
            ImmutableArray[TypeParameterSymbol].Empty
        } else {
            typeParameters
        }
        TypeArguments = if typeArguments.IsDefault {
            ImmutableArray[TypeSymbol].Empty
        } else {
            typeArguments
        }
        MethodParameters = if methodParameters.IsDefault {
            ImmutableArray[TypeParameterSymbol].Empty
        } else {
            methodParameters
        }
        MethodArguments = if methodArguments.IsDefault {
            ImmutableArray[TypeSymbol].Empty
        } else {
            methodArguments
        }
    }

    internal prop TypeParameters ImmutableArray[TypeParameterSymbol]

    internal prop TypeArguments ImmutableArray[TypeSymbol]

    internal prop MethodParameters ImmutableArray[TypeParameterSymbol]

    internal prop MethodArguments ImmutableArray[TypeSymbol]

    internal prop IsEmpty bool -> TypeArguments.IsEmpty && MethodArguments.IsEmpty

    /// Resolves [`parameter`](paramref) through this map, or returns it unchanged when not bound.
    internal func Resolve(parameter TypeParameterSymbol) TypeSymbol {
        let ordinal = parameter.Ordinal
        if ordinal < 0 {
            return parameter
        }
        if parameter.IsMethodTypeParameter {
            if ordinal >= MethodArguments.Length {
                return parameter
            }
            if !MethodParameters.IsEmpty {
                if ordinal >= MethodParameters.Length || !object.ReferenceEquals(MethodParameters[ordinal], parameter) {
                    return parameter
                }
            }
            return MethodArguments[ordinal]
        }
        if ordinal >= TypeArguments.Length {
            return parameter
        }
        if !TypeParameters.IsEmpty {
            if ordinal >= TypeParameters.Length || !object.ReferenceEquals(TypeParameters[ordinal], parameter) {
                return parameter
            }
        }
        return TypeArguments[ordinal]
    }

    shared {
        /// An empty map that leaves every type unchanged.
        internal let Empty MetadataTypeMap = MetadataTypeMap(
            ImmutableArray[TypeParameterSymbol].Empty,
            ImmutableArray[TypeSymbol].Empty,
            ImmutableArray[TypeParameterSymbol].Empty,
            ImmutableArray[TypeSymbol].Empty
        )

        /// Builds a map for the generic type parameters of [`definition`](paramref).
        internal func ForType(
            definition MetadataTypeSymbol,
            typeArguments ImmutableArray[TypeSymbol]
        ) MetadataTypeMap -> MetadataTypeMap(
            definition.TypeParameters,
            typeArguments,
            ImmutableArray[TypeParameterSymbol].Empty,
            ImmutableArray[TypeSymbol].Empty
        )

        /// Builds a map for the declaring type and generic method parameters of [`method`](paramref).
        internal func ForMethod(
            method MetadataMethodSymbol,
            declaringTypeArguments ImmutableArray[TypeSymbol],
            methodTypeArguments ImmutableArray[TypeSymbol]
        ) MetadataTypeMap -> MetadataTypeMap(
            method.Owner.TypeParameters,
            declaringTypeArguments,
            method.GenericParameters.Parameters,
            methodTypeArguments
        )

        /// Builds a positional map for raw type and method argument lists.
        internal func Positional(
            typeArguments ImmutableArray[TypeSymbol],
            methodArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
        ) MetadataTypeMap -> MetadataTypeMap(
            ImmutableArray[TypeParameterSymbol].Empty,
            typeArguments,
            ImmutableArray[TypeParameterSymbol].Empty,
            methodArguments
        )
    }
}

/// Handle-backed generic type construction and structural signature substitution (ADR-0209 §7 Q14).
/// @remarks Never invokes reflection `MakeGenericType` or `MakeGenericMethod`, and never uses exceptions for arity
/// mismatches. Consumer-independent symbols intern on (cref:ReferenceImageSet); consumer-dependent symbols intern on
/// (cref:CompilationImportContext) when provided (ADR-0209 section 7c).
internal shared class MetadataTypeSubstitution {
    /// Returns the number of generic parameters introduced directly by [`definition`](paramref), excluding parameters
    /// inherited from enclosing types.
    internal func GetOwnGenericParameterCount(definition MetadataTypeSymbol) int32 {
        let total = definition.TypeParameters.Length
        let enclosingCount = definition.EnclosingType?.TypeParameters.Length ?? 0
        return if total > enclosingCount {
            total - enclosingCount
        } else {
            0
        }
    }

    /// Constructs a canonical generic instantiation over [`definition`](paramref) without throwing on arity mismatch.
    /// `System.Nullable`1` canonicalizes to (cref:NullableTypeSymbol) (ADR-0209 section 5).
    internal func TryConstruct(
        set ReferenceImageSet,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        out constructed TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        constructed = nil
        if definition.TypeParameters.Length == 0 ||
            typeArguments.IsDefault ||
            typeArguments.Length != definition.TypeParameters.Length {
            return false
        }
        for arg in typeArguments {
            if arg == nil {
                return false
            }
        }
        if typeArguments.Length == 1 && set.IsWellKnown(definition.Module, definition.Handle, SpecialType.Nullable) {
            constructed = NullableTypeSymbol.Get(typeArguments[0])
            return true
        }
        constructed = InternConstructed(set, context, definition, typeArguments)
        return true
    }

    /// Constructs a generic nested type by concatenating enclosing type arguments and the nested type's own arguments
    /// in CLR metadata order.
    internal func TryConstructNested(
        set ReferenceImageSet,
        enclosingTypeArguments ImmutableArray[TypeSymbol],
        nestedDefinition MetadataTypeSymbol,
        ownTypeArguments ImmutableArray[TypeSymbol],
        out constructed TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        constructed = nil
        let enclosingCount = nestedDefinition.EnclosingType?.TypeParameters.Length ?? 0
        let outerLen = if enclosingTypeArguments.IsDefault {
            0
        } else {
            enclosingTypeArguments.Length
        }
        let ownLen = if ownTypeArguments.IsDefault {
            0
        } else {
            ownTypeArguments.Length
        }
        if outerLen != enclosingCount || outerLen + ownLen != nestedDefinition.TypeParameters.Length {
            return false
        }
        let combined = ImmutableArray.CreateBuilder[TypeSymbol](outerLen + ownLen)
        if outerLen > 0 {
            combined.AddRange(enclosingTypeArguments)
        }
        if ownLen > 0 {
            combined.AddRange(ownTypeArguments)
        }
        return TryConstruct(set, nestedDefinition, combined.MoveToImmutable(), out constructed, context)
    }

    /// Substitutes generic type and method parameters structurally across [`type`](paramref).
    internal func Substitute(
        set ReferenceImageSet,
        type TypeSymbol,
        typeMap MetadataTypeMap,
        context CompilationImportContext? = nil
    ) TypeSymbol {
        if typeMap.IsEmpty {
            return type
        }
        return SubstituteCore(set, context, type, typeMap)
    }

    /// Substitutes positional type and method arguments structurally across [`type`](paramref).
    internal func Substitute(
        set ReferenceImageSet,
        type TypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        methodArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) TypeSymbol -> Substitute(set, type, MetadataTypeMap.Positional(typeArguments, methodArguments), context)

    /// Substitutes the return type and parameter types of [`method`](paramref) on a constructed declaring type and
    /// optional generic method arguments.
    internal func SubstituteMethodSignature(
        set ReferenceImageSet,
        method MetadataMethodSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        methodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        context CompilationImportContext? = nil
    ) MetadataMethodSignature {
        let signature = method.Signature
        let typeMap = MetadataTypeMap.ForMethod(method, declaringTypeArguments, methodTypeArguments)
        if typeMap.IsEmpty {
            return signature
        }
        return SubstituteSignatureCore(set, context, method.Owner.Module, signature, typeMap)
    }

    /// Substitutes the property type and index parameter types of [`property`](paramref) on a constructed declaring type.
    internal func SubstitutePropertySignature(
        set ReferenceImageSet,
        property MetadataPropertySymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil
    ) MetadataMethodSignature {
        let signature = property.Signature
        let typeMap = MetadataTypeMap.ForType(property.Owner, declaringTypeArguments)
        if typeMap.IsEmpty {
            return signature
        }
        return SubstituteSignatureCore(set, context, property.Owner.Module, signature, typeMap)
    }

    /// Substitutes the declared type of [`field`](paramref) on a constructed declaring type.
    internal func SubstituteFieldType(
        set ReferenceImageSet,
        field MetadataFieldSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil
    ) TypeSymbol -> Substitute(
        set,
        field.FieldType,
        MetadataTypeMap.ForType(field.Owner, declaringTypeArguments),
        context
    )

    /// Substitutes the handler type of [`ev`](paramref) on a constructed declaring type.
    internal func SubstituteEventHandlerType(
        set ReferenceImageSet,
        ev MetadataEventSymbol,
        declaringTypeArguments ImmutableArray[TypeSymbol],
        context CompilationImportContext? = nil
    ) TypeSymbol -> Substitute(set, ev.HandlerType, MetadataTypeMap.ForType(ev.Owner, declaringTypeArguments), context)

    /// Returns the immediate base type of [`type`](paramref) with any generic type arguments substituted (ADR-0209 Q4 + Q14).
    internal func GetSubstitutedBaseType(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) TypeSymbol? {
        let unwrapped = MetadataModifiers.Strip(type)
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            let baseType = constructed.Definition.BaseType
            if baseType == nil {
                return nil
            }
            return Substitute(
                set,
                baseType,
                MetadataTypeMap.ForType(constructed.Definition, constructed.TypeArguments),
                context
            )
        }
        if unwrapped is MetadataTypeSymbol definition {
            return definition.BaseType
        }
        if unwrapped is MetadataArrayTypeSymbol ||
            unwrapped is RectangularArrayTypeSymbol ||
            unwrapped is ArrayTypeSymbol ||
            unwrapped is SliceTypeSymbol {
            return set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array))
        }
        if unwrapped is TupleTypeSymbol || MetadataAssignability.TryGetValueNullableUnderlying(set, unwrapped, out _) {
            return set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))
        }
        if unwrapped is StructSymbol sourceStruct {
            if sourceStruct.BaseType is {} sourceBase {
                return NormalizeSourceLinkedType(set, sourceBase, context)
            }
            return if sourceStruct.IsClass {
                cast[TypeSymbol](TypeSymbol.Object)
            } else {
                set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))
            }
        }
        if unwrapped is EnumSymbol {
            return set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Enum))
        }
        if unwrapped is DelegateTypeSymbol {
            return set.GetTypeSymbol(set.WellKnown.Get(SpecialType.MulticastDelegate))
        }
        if TryProjectToMetadataShape(set, unwrapped, out var projected, context) && projected != nil {
            return GetSubstitutedBaseType(set, projected, context)
        }
        if TryGetMetadataDefinition(set, unwrapped) is {} builtInDef {
            return builtInDef.BaseType
        }
        return nil
    }

    /// Returns the direct declared interfaces of [`type`](paramref) with any generic type arguments substituted (ADR-0209 Q5 + Q14).
    internal func GetSubstitutedDirectInterfaces(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) ImmutableArray[TypeSymbol] {
        let unwrapped = MetadataModifiers.Strip(type)
        if unwrapped is ConstructedMetadataTypeSymbol constructed {
            let declared = constructed.Definition.Interfaces
            if declared.IsEmpty {
                return ImmutableArray[TypeSymbol].Empty
            }
            let typeMap = MetadataTypeMap.ForType(constructed.Definition, constructed.TypeArguments)
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](declared.Length)
            for iface in declared {
                builder.Add(Substitute(set, iface, typeMap, context))
            }
            return builder.MoveToImmutable()
        }
        if unwrapped is MetadataTypeSymbol definition {
            return definition.Interfaces
        }
        if unwrapped is StructSymbol sourceStruct {
            let sourceIfaces = sourceStruct.Interfaces
            let clrIfaces = sourceStruct.ImplementedClrInterfaces
            if sourceIfaces.IsDefaultOrEmpty && clrIfaces.IsDefaultOrEmpty {
                return ImmutableArray[TypeSymbol].Empty
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](
                (
                    if sourceIfaces.IsDefault {
                        0
                    } else {
                        sourceIfaces.Length
                    }
                ) +
                    (
                        if clrIfaces.IsDefault {
                            0
                        } else {
                            clrIfaces.Length
                        }
                    )
            )
            if !sourceIfaces.IsDefaultOrEmpty {
                for iface in sourceIfaces {
                    builder.Add(iface)
                }
            }
            if !clrIfaces.IsDefaultOrEmpty {
                for clrIface in clrIfaces {
                    builder.Add(NormalizeSourceLinkedType(set, clrIface, context))
                }
            }
            return builder.MoveToImmutable()
        }
        if unwrapped is InterfaceSymbol sourceInterface {
            let baseIfaces = sourceInterface.BaseInterfaces
            let baseClrIfaces = sourceInterface.BaseClrInterfaces
            if baseIfaces.IsDefaultOrEmpty && baseClrIfaces.IsDefaultOrEmpty {
                return ImmutableArray[TypeSymbol].Empty
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](
                (
                    if baseIfaces.IsDefault {
                        0
                    } else {
                        baseIfaces.Length
                    }
                ) +
                    (
                        if baseClrIfaces.IsDefault {
                            0
                        } else {
                            baseClrIfaces.Length
                        }
                    )
            )
            if !baseIfaces.IsDefaultOrEmpty {
                for iface in baseIfaces {
                    builder.Add(iface)
                }
            }
            if !baseClrIfaces.IsDefaultOrEmpty {
                for clrIface in baseClrIfaces {
                    builder.Add(NormalizeSourceLinkedType(set, clrIface, context))
                }
            }
            return builder.MoveToImmutable()
        }
        if TryProjectToMetadataShape(set, unwrapped, out var projectedShape, context) && projectedShape != nil {
            return GetSubstitutedDirectInterfaces(set, projectedShape, context)
        }
        if TryGetMetadataDefinition(set, unwrapped) is {} builtInDef {
            return builtInDef.Interfaces
        }
        return ImmutableArray[TypeSymbol].Empty
    }

    /// Projects a CLR-backed G# alias symbol ((cref:TupleTypeSymbol), (cref:MapTypeSymbol), (cref:SequenceTypeSymbol),
    /// (cref:AsyncSequenceTypeSymbol), (cref:ChannelTypeSymbol), or (cref:FunctionTypeSymbol)) onto its canonical
    /// handle-backed metadata symbol in [`set`](paramref), preserving compilation ownership via [`context`](paramref).
    internal func TryProjectToMetadataShape(
        set ReferenceImageSet,
        type TypeSymbol,
        out projected TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        projected = nil
        if type is TupleTypeSymbol tuple {
            return TryProjectTupleToMetadataValueTuple(set, tuple, out projected, context)
        }
        if type is MapTypeSymbol mapSym {
            projected = TryProjectMapToMetadata(
                set,
                NormalizeSourceLinkedType(set, mapSym.KeyType, context),
                NormalizeSourceLinkedType(set, mapSym.ValueType, context),
                context
            )
            return projected != nil
        }
        if type is SequenceTypeSymbol seqSym {
            projected = TryProjectSingleArgWellKnown(
                set,
                "System.Collections.Generic.IEnumerable`1",
                NormalizeSourceLinkedType(set, seqSym.ElementType, context),
                context
            )
            return projected != nil
        }
        if type is AsyncSequenceTypeSymbol asyncSeqSym {
            projected = TryProjectSingleArgWellKnown(
                set,
                "System.Collections.Generic.IAsyncEnumerable`1",
                NormalizeSourceLinkedType(set, asyncSeqSym.ElementType, context),
                context
            )
            return projected != nil
        }
        if type is ChannelTypeSymbol chanSym {
            projected = TryProjectChannelToMetadata(
                set,
                NormalizeSourceLinkedType(set, chanSym.ElementType, context),
                chanSym.Direction,
                context
            )
            return projected != nil
        }
        if type is FunctionTypeSymbol fnSym {
            let normParams = ImmutableArray.CreateBuilder[TypeSymbol](fnSym.ParameterTypes.Length)
            for p in fnSym.ParameterTypes {
                normParams.Add(NormalizeSourceLinkedType(set, p, context))
            }
            projected = TryProjectFunctionToMetadata(
                set,
                normParams.MoveToImmutable(),
                NormalizeSourceLinkedType(set, fnSym.ReturnType, context),
                context
            )
            return projected != nil
        }
        return false
    }

    /// Projects a (cref:TupleTypeSymbol) onto its canonical metadata-backed `System.ValueTuple` construction,
    /// including `TRest` nesting for 8 or more elements (ADR-0158 / ADR-0209).
    internal func TryProjectTupleToMetadataValueTuple(
        set ReferenceImageSet,
        tuple TupleTypeSymbol,
        out projected TypeSymbol?,
        context CompilationImportContext? = nil
    ) bool {
        projected = nil
        if tuple.ElementTypes.IsDefaultOrEmpty {
            return false
        }
        projected = ProjectTupleSlice(set, tuple.ElementTypes, 0, context)
        return projected != nil
    }

    private func ProjectTupleSlice(
        set ReferenceImageSet,
        elements ImmutableArray[TypeSymbol],
        startIndex int32,
        context CompilationImportContext?
    ) TypeSymbol? {
        let remaining = elements.Length - startIndex
        if remaining <= 0 {
            return nil
        }
        if remaining <= 7 {
            let special = cast[SpecialType](cast[int32](SpecialType.ValueTuple1) + remaining - 1)
            let def = set.GetTypeSymbol(set.WellKnown.Get(special))
            if def == nil {
                return nil
            }
            let args = ImmutableArray.CreateBuilder[TypeSymbol](remaining)
            for var i = 0; i < remaining; i++ {
                args.Add(elements[startIndex + i])
            }
            return if TryConstruct(set, def, args.MoveToImmutable(), out var constructed, context) {
                constructed
            } else {
                nil
            }
        }
        let rest = ProjectTupleSlice(set, elements, startIndex + 7, context)
        if rest == nil {
            return nil
        }
        let def8 = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueTuple8))
        if def8 == nil {
            return nil
        }
        let args8 = ImmutableArray.CreateBuilder[TypeSymbol](8)
        for var i = 0; i < 7; i++ {
            args8.Add(elements[startIndex + i])
        }
        args8.Add(rest)
        return if TryConstruct(set, def8, args8.MoveToImmutable(), out var constructed8, context) {
            constructed8
        } else {
            nil
        }
    }

    // Lifts legacy ImportedTypeSymbol links attached to source symbols (e.g. StructSymbol.ImportedBaseType,
    // ImplementedClrInterfaces, InterfaceSymbol.BaseClrInterfaces, or source TypeParameterSymbol constraints) into
    // handle-backed symbols in `set`, descending through nullability annotations and composite wrappers.
    internal func NormalizeSourceLinkedType(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext? = nil
    ) TypeSymbol {
        var visits = 0
        var memo Dictionary[TypeSymbol, TypeSymbol]? = nil
        return NormalizeSourceLinkedTypeCore(set, type, context, &visits, &memo)
    }

    private func NormalizeSourceLinkedTypeCore(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext?,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, TypeSymbol]?
    ) TypeSymbol {
        if memo != nil && memo.TryGetValue(type, out var cached) {
            return cached
        }
        visits++
        if memo == nil && visits > 16 {
            memo = Dictionary[TypeSymbol, TypeSymbol](ReferenceEqualityComparer.Instance)
        }
        let result = NormalizeSourceLinkedTypeUncached(set, type, context, &visits, &memo)
        if memo is {} activeMemo {
            activeMemo[type] = result
        }
        return result
    }

    private func NormalizeSourceLinkedTypeUncached(
        set ReferenceImageSet,
        type TypeSymbol,
        context CompilationImportContext?,
        ref visits int32,
        ref memo Dictionary[TypeSymbol, TypeSymbol]?
    ) TypeSymbol {
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return NormalizeSourceLinkedTypeCore(set, annotatedBase, context, &visits, &memo)
        }
        if type is ImportedTypeSymbol imported {
            return TryResolveImportedToMetadata(set, imported, context) ?? type
        }
        if type is MetadataModifiedTypeSymbol modified {
            let normUnmod = NormalizeSourceLinkedTypeCore(set, modified.Unmodified, context, &visits, &memo)
            var changed = !object.ReferenceEquals(normUnmod, modified.Unmodified)
            let mods = ImmutableArray.CreateBuilder[MetadataCustomModifier](modified.Modifiers.Length)
            for m in modified.Modifiers {
                let normMod = NormalizeSourceLinkedTypeCore(set, m.Type, context, &visits, &memo)
                if !object.ReferenceEquals(normMod, m.Type) {
                    changed = true
                }
                mods.Add(MetadataCustomModifier(normMod, m.IsRequired))
            }
            return if changed {
                InternModified(set, context, normUnmod, mods.MoveToImmutable())
            } else {
                type
            }
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let norm = NormalizeSourceLinkedTypeCore(set, nullableUnderlying, context, &visits, &memo)
            return if object.ReferenceEquals(norm, nullableUnderlying) {
                type
            } else {
                NullableTypeSymbol.Get(norm)
            }
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            let norm = NormalizeSourceLinkedTypeCore(set, platformUnderlying, context, &visits, &memo)
            return if object.ReferenceEquals(norm, platformUnderlying) {
                type
            } else {
                PlatformTypeSymbol.Get(norm)
            }
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            var changed = false
            let args = ImmutableArray.CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
            for arg in constructed.TypeArguments {
                let norm = NormalizeSourceLinkedTypeCore(set, arg, context, &visits, &memo)
                if !object.ReferenceEquals(norm, arg) {
                    changed = true
                }
                args.Add(norm)
            }
            return if changed {
                InternConstructed(set, context, constructed.Definition, args.MoveToImmutable())
            } else {
                type
            }
        }
        if type is MetadataArrayTypeSymbol arr {
            let norm = NormalizeSourceLinkedTypeCore(set, arr.ElementType, context, &visits, &memo)
            if object.ReferenceEquals(norm, arr.ElementType) {
                return type
            }
            return if arr.IsVector {
                InternArray(set, context, norm)
            } else {
                InternNonVectorArray(set, context, norm)
            }
        }
        if type is RectangularArrayTypeSymbol rect {
            let norm = NormalizeSourceLinkedTypeCore(set, rect.ElementType, context, &visits, &memo)
            return if object.ReferenceEquals(norm, rect.ElementType) {
                type
            } else {
                RectangularArrayTypeSymbol.Get(norm, rect.Rank)
            }
        }
        if type is SliceTypeSymbol slice {
            let norm = NormalizeSourceLinkedTypeCore(set, slice.ElementType, context, &visits, &memo)
            return if object.ReferenceEquals(norm, slice.ElementType) {
                type
            } else {
                InternArray(set, context, norm)
            }
        }
        if type is ArrayTypeSymbol fixedArr {
            let norm = NormalizeSourceLinkedTypeCore(set, fixedArr.ElementType, context, &visits, &memo)
            return if object.ReferenceEquals(norm, fixedArr.ElementType) {
                type
            } else {
                InternArray(set, context, norm)
            }
        }
        if type is PointerTypeSymbol ptr {
            let norm = NormalizeSourceLinkedTypeCore(set, ptr.PointeeType, context, &visits, &memo)
            return if object.ReferenceEquals(norm, ptr.PointeeType) {
                type
            } else {
                PointerTypeSymbol.Get(norm)
            }
        }
        if type is ByRefTypeSymbol byRef {
            let norm = NormalizeSourceLinkedTypeCore(set, byRef.PointeeType, context, &visits, &memo)
            return if object.ReferenceEquals(norm, byRef.PointeeType) {
                type
            } else {
                ByRefTypeSymbol.Get(norm)
            }
        }
        if type is MapTypeSymbol mapSym {
            let normK = NormalizeSourceLinkedTypeCore(set, mapSym.KeyType, context, &visits, &memo)
            let normV = NormalizeSourceLinkedTypeCore(set, mapSym.ValueType, context, &visits, &memo)
            if object.ReferenceEquals(normK, mapSym.KeyType) && object.ReferenceEquals(normV, mapSym.ValueType) {
                return type
            }
            return TryProjectMapToMetadata(set, normK, normV, context) ?? type
        }
        if type is SequenceTypeSymbol seqSym {
            let norm = NormalizeSourceLinkedTypeCore(set, seqSym.ElementType, context, &visits, &memo)
            if object.ReferenceEquals(norm, seqSym.ElementType) {
                return type
            }
            return TryProjectSingleArgWellKnown(set, "System.Collections.Generic.IEnumerable`1", norm, context) ?? type
        }
        if type is AsyncSequenceTypeSymbol asyncSeqSym {
            let norm = NormalizeSourceLinkedTypeCore(set, asyncSeqSym.ElementType, context, &visits, &memo)
            if object.ReferenceEquals(norm, asyncSeqSym.ElementType) {
                return type
            }
            return TryProjectSingleArgWellKnown(set, "System.Collections.Generic.IAsyncEnumerable`1", norm, context) ??
                type
        }
        if type is ChannelTypeSymbol chanSym {
            let norm = NormalizeSourceLinkedTypeCore(set, chanSym.ElementType, context, &visits, &memo)
            if object.ReferenceEquals(norm, chanSym.ElementType) {
                return type
            }
            return TryProjectChannelToMetadata(set, norm, chanSym.Direction, context) ?? type
        }
        if type is MetadataFunctionPointerTypeSymbol fp {
            let normReturn = NormalizeSourceLinkedTypeCore(set, fp.ReturnType, context, &visits, &memo)
            var changed = !object.ReferenceEquals(normReturn, fp.ReturnType)
            let paramsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](fp.ParameterTypes.Length)
            for p in fp.ParameterTypes {
                let normParam = NormalizeSourceLinkedTypeCore(set, p, context, &visits, &memo)
                if !object.ReferenceEquals(normParam, p) {
                    changed = true
                }
                paramsBuilder.Add(normParam)
            }
            return if changed {
                InternFunctionPointer(
                    set,
                    context,
                    fp.Header,
                    fp.RequiredParameterCount,
                    normReturn,
                    paramsBuilder.MoveToImmutable()
                )
            } else {
                type
            }
        }
        if type is FunctionPointerTypeSymbol srcFp {
            let normReturn = NormalizeSourceLinkedTypeCore(set, srcFp.ReturnType, context, &visits, &memo)
            var changed = !object.ReferenceEquals(normReturn, srcFp.ReturnType)
            let paramsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](srcFp.ParameterTypes.Length)
            for p in srcFp.ParameterTypes {
                let normParam = NormalizeSourceLinkedTypeCore(set, p, context, &visits, &memo)
                if !object.ReferenceEquals(normParam, p) {
                    changed = true
                }
                paramsBuilder.Add(normParam)
            }
            return if changed {
                srcFp.WithSignature(paramsBuilder.MoveToImmutable(), normReturn)
            } else {
                type
            }
        }
        if type is TupleTypeSymbol tuple {
            var changed = false
            let elems = ImmutableArray.CreateBuilder[TypeSymbol](tuple.ElementTypes.Length)
            for elem in tuple.ElementTypes {
                let norm = NormalizeSourceLinkedTypeCore(set, elem, context, &visits, &memo)
                if !object.ReferenceEquals(norm, elem) {
                    changed = true
                }
                elems.Add(norm)
            }
            return if changed {
                ProjectTupleSlice(set, elems.MoveToImmutable(), 0, context) ?? type
            } else {
                type
            }
        }
        return type
    }

    private func TryProjectMapToMetadata(
        set ReferenceImageSet,
        keyType TypeSymbol,
        valueType TypeSymbol,
        context CompilationImportContext?
    ) TypeSymbol? {
        let resolved = set.WellKnown.TryGet("System.Collections.Generic.Dictionary`2")
        let dictDef = if resolved != nil {
            set.GetTypeSymbol(resolved)
        } else {
            default(MetadataTypeSymbol?)
        }
        if dictDef == nil {
            return nil
        }
        return if TryConstruct(set, dictDef, ImmutableArray.Create(keyType, valueType), out var projected, context) {
            projected
        } else {
            nil
        }
    }

    private func TryProjectSingleArgWellKnown(
        set ReferenceImageSet,
        fullName string,
        elementType TypeSymbol,
        context CompilationImportContext?
    ) TypeSymbol? {
        let resolved = set.WellKnown.TryGet(fullName)
        let def = if resolved != nil {
            set.GetTypeSymbol(resolved)
        } else {
            default(MetadataTypeSymbol?)
        }
        if def == nil {
            return nil
        }
        return if TryConstruct(set, def, ImmutableArray.Create(elementType), out var projected, context) {
            projected
        } else {
            nil
        }
    }

    private func TryProjectChannelToMetadata(
        set ReferenceImageSet,
        elementType TypeSymbol,
        direction ChannelDirection,
        context CompilationImportContext?
    ) TypeSymbol? {
        let fullName = switch direction {
            case ChannelDirection.In: "System.Threading.Channels.ChannelReader`1"
            case ChannelDirection.Out: "System.Threading.Channels.ChannelWriter`1"
            default: "System.Threading.Channels.Channel`1"
        }
        let resolved = set.TryResolveVisibleName(fullName, requireCoreLibrary: false)
        let chanDef = if resolved != nil {
            set.GetTypeSymbol(resolved)
        } else {
            default(MetadataTypeSymbol?)
        }
        if chanDef == nil {
            return nil
        }
        return if TryConstruct(set, chanDef, ImmutableArray.Create(elementType), out var projected, context) {
            projected
        } else {
            nil
        }
    }

    private func TryProjectFunctionToMetadata(
        set ReferenceImageSet,
        parameterTypes ImmutableArray[TypeSymbol],
        returnType TypeSymbol,
        context CompilationImportContext?
    ) TypeSymbol? {
        let isVoid = object.ReferenceEquals(returnType, TypeSymbol.Void)
        let paramCount = parameterTypes.Length
        if isVoid {
            if paramCount > 16 {
                return nil
            }
            let actionName = if paramCount == 0 {
                "System.Action"
            } else {
                "System.Action`${paramCount}"
            }
            let resolved = set.WellKnown.TryGet(actionName)
            let actionDef = if resolved != nil {
                set.GetTypeSymbol(resolved)
            } else {
                default(MetadataTypeSymbol?)
            }
            if actionDef == nil {
                return nil
            }
            if paramCount == 0 {
                return actionDef
            }
            return if TryConstruct(set, actionDef, parameterTypes, out var projected, context) {
                projected
            } else {
                nil
            }
        }
        let arity = paramCount + 1
        if arity > 17 {
            return nil
        }
        let resolved = set.WellKnown.TryGet("System.Func`${arity}")
        let funcDef = if resolved != nil {
            set.GetTypeSymbol(resolved)
        } else {
            default(MetadataTypeSymbol?)
        }
        if funcDef == nil {
            return nil
        }
        let args = ImmutableArray.CreateBuilder[TypeSymbol](arity)
        args.AddRange(parameterTypes)
        args.Add(returnType)
        return if TryConstruct(set, funcDef, args.MoveToImmutable(), out var projected, context) {
            projected
        } else {
            nil
        }
    }

    private func TryResolveImportedToMetadata(
        set ReferenceImageSet,
        imported ImportedTypeSymbol,
        context CompilationImportContext?
    ) TypeSymbol? {
        let openClr = imported.OpenDefinition ??
            (
                if imported.Type.IsGenericType && !imported.Type.IsGenericTypeDefinition {
                    imported.Type.GetGenericTypeDefinition()
                } else {
                    imported.Type
                }
            )
        let fullName = openClr.FullName
        if fullName == nil {
            return nil
        }
        if !imported.TypeArguments.IsDefaultOrEmpty {
            let def = ResolveMetadataDefinitionByClrType(set, openClr)
            if def == nil {
                return nil
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](imported.TypeArguments.Length)
            for arg in imported.TypeArguments {
                builder.Add(NormalizeSourceLinkedType(set, arg, context))
            }
            return if TryConstruct(set, def, builder.MoveToImmutable(), out var constructed, context) {
                constructed
            } else {
                nil
            }
        }
        return TryResolveClrTypeToMetadata(set, imported.Type, context)
    }

    private func TryResolveClrTypeToMetadata(
        set ReferenceImageSet,
        clrType Type,
        context CompilationImportContext?
    ) TypeSymbol? {
        if clrType.IsByRef {
            return if clrType.GetElementType() is {} elem &&
                TryResolveClrTypeToMetadata(set, elem, context) is {} mapped {
                cast[TypeSymbol](ByRefTypeSymbol.Get(mapped))
            } else {
                nil
            }
        }
        if clrType.IsPointer {
            return if clrType.GetElementType() is {} elem &&
                TryResolveClrTypeToMetadata(set, elem, context) is {} mapped {
                cast[TypeSymbol](PointerTypeSymbol.Get(mapped))
            } else {
                nil
            }
        }
        if clrType.IsArray {
            if clrType.GetElementType() is not{} elem ||
                TryResolveClrTypeToMetadata(set, elem, context) is not{} mapped {
                return nil
            }
            let rank = clrType.GetArrayRank()
            if rank == 1 {
                return if clrType.IsSZArray {
                    InternArray(set, context, mapped)
                } else {
                    InternNonVectorArray(set, context, mapped)
                }
            }
            return RectangularArrayTypeSymbol.Get(mapped, rank)
        }
        if clrType.IsGenericType && !clrType.IsGenericTypeDefinition {
            let def = ResolveMetadataDefinitionByClrType(set, clrType.GetGenericTypeDefinition())
            if def == nil {
                return nil
            }
            let clrArgs = clrType.GetGenericArguments()
            let builder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
            for clrArg in clrArgs {
                let mapped = TryResolveClrTypeToMetadata(set, clrArg, context)
                if mapped == nil {
                    return nil
                }
                builder.Add(mapped)
            }
            return if TryConstruct(set, def, builder.MoveToImmutable(), out var constructed, context) {
                constructed
            } else {
                nil
            }
        }
        if clrType.FullName is {} fullName && MetadataTypeKeys.IsCoreLibrary(clrType.Assembly) {
            if TryGetBuiltInByFullName(fullName) is {} builtIn {
                return builtIn
            }
        }
        return ResolveMetadataDefinitionByClrType(set, clrType)
    }

    private func ResolveMetadataDefinitionByClrType(set ReferenceImageSet, clrType Type) MetadataTypeSymbol? {
        let fullName = clrType.FullName
        if fullName == nil {
            return nil
        }
        let asmName = clrType.Assembly.GetName().Name
        let resolved = (
            if asmName != nil {
                set.TryResolveNameInAssembly(asmName, fullName)
            } else {
                nil
            }
        ) ??
            set.TryResolveName(fullName)
        return if resolved != nil {
            set.GetTypeSymbol(resolved)
        } else {
            nil
        }
    }

    private func TryGetBuiltInByFullName(fullName string) TypeSymbol? -> switch fullName {
        case "System.Object": TypeSymbol.Object
        case "System.Void": TypeSymbol.Void
        case "System.Boolean": TypeSymbol.Bool
        case "System.Char": TypeSymbol.Char
        case "System.SByte": TypeSymbol.Int8
        case "System.Byte": TypeSymbol.UInt8
        case "System.Int16": TypeSymbol.Int16
        case "System.UInt16": TypeSymbol.UInt16
        case "System.Int32": TypeSymbol.Int32
        case "System.UInt32": TypeSymbol.UInt32
        case "System.Int64": TypeSymbol.Int64
        case "System.UInt64": TypeSymbol.UInt64
        case "System.IntPtr": TypeSymbol.NInt
        case "System.UIntPtr": TypeSymbol.NUInt
        case "System.Single": TypeSymbol.Float32
        case "System.Double": TypeSymbol.Float64
        case "System.Decimal": TypeSymbol.Decimal
        case "System.String": TypeSymbol.String
        default: nil
    }

    /// Maps one of the eighteen built-in canonical (cref:TypeSymbol) singletons to its (cref:SpecialType) tag.
    internal func TryGetBuiltInSpecialType(type TypeSymbol) SpecialType {
        if object.ReferenceEquals(type, TypeSymbol.Object) {
            return SpecialType.Object
        }
        if object.ReferenceEquals(type, TypeSymbol.Void) {
            return SpecialType.Void
        }
        if object.ReferenceEquals(type, TypeSymbol.Bool) {
            return SpecialType.Boolean
        }
        if object.ReferenceEquals(type, TypeSymbol.Char) {
            return SpecialType.Char
        }
        if object.ReferenceEquals(type, TypeSymbol.Int8) {
            return SpecialType.SByte
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt8) {
            return SpecialType.Byte
        }
        if object.ReferenceEquals(type, TypeSymbol.Int16) {
            return SpecialType.Int16
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt16) {
            return SpecialType.UInt16
        }
        if object.ReferenceEquals(type, TypeSymbol.Int32) {
            return SpecialType.Int32
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt32) {
            return SpecialType.UInt32
        }
        if object.ReferenceEquals(type, TypeSymbol.Int64) {
            return SpecialType.Int64
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt64) {
            return SpecialType.UInt64
        }
        if object.ReferenceEquals(type, TypeSymbol.NInt) {
            return SpecialType.IntPtr
        }
        if object.ReferenceEquals(type, TypeSymbol.NUInt) {
            return SpecialType.UIntPtr
        }
        if object.ReferenceEquals(type, TypeSymbol.Float32) {
            return SpecialType.Single
        }
        if object.ReferenceEquals(type, TypeSymbol.Float64) {
            return SpecialType.Double
        }
        if object.ReferenceEquals(type, TypeSymbol.Decimal) {
            return SpecialType.Decimal
        }
        if object.ReferenceEquals(type, TypeSymbol.String) {
            return SpecialType.String
        }
        return SpecialType.None
    }

    /// Resolves the (cref:SpecialType) tag of a built-in singleton or a core-library (cref:MetadataTypeSymbol).
    internal func TryGetSpecialType(set ReferenceImageSet, type TypeSymbol) SpecialType {
        let builtIn = TryGetBuiltInSpecialType(type)
        if builtIn != SpecialType.None {
            return builtIn
        }
        if type is not MetadataTypeSymbol definition || !definition.Module.IsCoreLibrary {
            return SpecialType.None
        }
        return switch definition.FullName {
            case "System.Object": SpecialType.Object
            case "System.Void": SpecialType.Void
            case "System.Boolean": SpecialType.Boolean
            case "System.Char": SpecialType.Char
            case "System.SByte": SpecialType.SByte
            case "System.Byte": SpecialType.Byte
            case "System.Int16": SpecialType.Int16
            case "System.UInt16": SpecialType.UInt16
            case "System.Int32": SpecialType.Int32
            case "System.UInt32": SpecialType.UInt32
            case "System.Int64": SpecialType.Int64
            case "System.UInt64": SpecialType.UInt64
            case "System.IntPtr": SpecialType.IntPtr
            case "System.UIntPtr": SpecialType.UIntPtr
            case "System.Single": SpecialType.Single
            case "System.Double": SpecialType.Double
            case "System.Decimal": SpecialType.Decimal
            case "System.String": SpecialType.String
            case "System.ValueType": SpecialType.ValueType
            case "System.Enum": SpecialType.Enum
            case "System.Delegate": SpecialType.Delegate
            case "System.MulticastDelegate": SpecialType.MulticastDelegate
            case "System.Array": SpecialType.Array
            case "System.Nullable`1": SpecialType.Nullable
            default: SpecialType.None
        }
    }

    /// Returns the (cref:MetadataTypeSymbol) backing a metadata definition, constructed type, or built-in singleton.
    internal func TryGetMetadataDefinition(set ReferenceImageSet, type TypeSymbol) MetadataTypeSymbol? {
        if type is MetadataTypeSymbol definition {
            return definition
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition
        }
        let special = TryGetBuiltInSpecialType(type)
        if special != SpecialType.None {
            return set.GetTypeSymbol(set.WellKnown.Get(special))
        }
        return nil
    }

    private func SubstituteSignatureCore(
        set ReferenceImageSet,
        context CompilationImportContext?,
        module MetadataModule,
        signature MetadataMethodSignature,
        typeMap MetadataTypeMap
    ) MetadataMethodSignature {
        let returnType = SubstituteCore(set, context, signature.ReturnType, typeMap)
        var changed = !object.ReferenceEquals(returnType, signature.ReturnType)
        let parametersBuilder = ImmutableArray.CreateBuilder[MetadataParameter](signature.Parameters.Length)
        for parameter in signature.Parameters {
            let paramType = SubstituteCore(set, context, parameter.Type, typeMap)
            if !object.ReferenceEquals(paramType, parameter.Type) {
                changed = true
                parametersBuilder.Add(
                    MetadataParameter(
                        parameter.Name,
                        parameter.Ordinal,
                        paramType,
                        parameter.Attributes,
                        module,
                        parameter.Handle
                    )
                )
            } else {
                parametersBuilder.Add(parameter)
            }
        }
        return if changed {
            MetadataMethodSignature(
                returnType,
                parametersBuilder.MoveToImmutable(),
                signature.Header,
                signature.RequiredParameterCount
            )
        } else {
            signature
        }
    }

    // Explicit-stack post-order iterative substitution so deeply nested types (e.g. >128-level jagged arrays)
    // substitute completely in O(1) CLR call-stack depth without silent truncation.
    private func SubstituteCore(
        set ReferenceImageSet,
        context CompilationImportContext?,
        root TypeSymbol,
        typeMap MetadataTypeMap
    ) TypeSymbol {
        let work = Stack[(TypeSymbol, bool)]()
        let results = Stack[TypeSymbol]()
        work.Push((root, false))

        while work.Count > 0 {
            let (node, expanded) = work.Pop()
            if !expanded {
                if node is TypeParameterSymbol parameter {
                    results.Push(typeMap.Resolve(parameter))
                } else if node is MetadataModifiedTypeSymbol modified {
                    work.Push((node, true))
                    for var i = modified.Modifiers.Length - 1; i >= 0; i-- {
                        work.Push((modified.Modifiers[i].Type, false))
                    }
                    work.Push((modified.Unmodified, false))
                } else if node.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    work.Push((node, true))
                    work.Push((nullableUnderlying, false))
                } else if node.TryGetPlatformUnderlying(out var platformUnderlying) {
                    work.Push((node, true))
                    work.Push((platformUnderlying, false))
                } else if node.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                    work.Push((node, true))
                    work.Push((annotatedBase, false))
                } else if node is ConstructedMetadataTypeSymbol constructed {
                    work.Push((node, true))
                    for var i = constructed.TypeArguments.Length - 1; i >= 0; i-- {
                        work.Push((constructed.TypeArguments[i], false))
                    }
                } else if node is MetadataArrayTypeSymbol array {
                    work.Push((node, true))
                    work.Push((array.ElementType, false))
                } else if node is RectangularArrayTypeSymbol rectangular {
                    work.Push((node, true))
                    work.Push((rectangular.ElementType, false))
                } else if node is ArrayTypeSymbol fixedArray {
                    work.Push((node, true))
                    work.Push((fixedArray.ElementType, false))
                } else if node is SliceTypeSymbol slice {
                    work.Push((node, true))
                    work.Push((slice.ElementType, false))
                } else if node is PointerTypeSymbol pointer {
                    work.Push((node, true))
                    work.Push((pointer.PointeeType, false))
                } else if node is ByRefTypeSymbol byRef {
                    work.Push((node, true))
                    work.Push((byRef.PointeeType, false))
                } else if node is PinnedTypeSymbol pinned {
                    work.Push((node, true))
                    work.Push((pinned.UnderlyingType, false))
                } else if node is MetadataFunctionPointerTypeSymbol fp {
                    work.Push((node, true))
                    for var i = fp.ParameterTypes.Length - 1; i >= 0; i-- {
                        work.Push((fp.ParameterTypes[i], false))
                    }
                    work.Push((fp.ReturnType, false))
                } else if node is FunctionPointerTypeSymbol sourceFp {
                    work.Push((node, true))
                    for var i = sourceFp.ParameterTypes.Length - 1; i >= 0; i-- {
                        work.Push((sourceFp.ParameterTypes[i], false))
                    }
                    work.Push((sourceFp.ReturnType, false))
                } else if node is TupleTypeSymbol tuple {
                    work.Push((node, true))
                    for var i = tuple.ElementTypes.Length - 1; i >= 0; i-- {
                        work.Push((tuple.ElementTypes[i], false))
                    }
                } else if node is MapTypeSymbol mapSym {
                    work.Push((node, true))
                    work.Push((mapSym.ValueType, false))
                    work.Push((mapSym.KeyType, false))
                } else if node is SequenceTypeSymbol seqSym {
                    work.Push((node, true))
                    work.Push((seqSym.ElementType, false))
                } else if node is AsyncSequenceTypeSymbol asyncSeqSym {
                    work.Push((node, true))
                    work.Push((asyncSeqSym.ElementType, false))
                } else if node is ChannelTypeSymbol chanSym {
                    work.Push((node, true))
                    work.Push((chanSym.ElementType, false))
                } else if node is FunctionTypeSymbol fnSym {
                    work.Push((node, true))
                    for var i = fnSym.ParameterTypes.Length - 1; i >= 0; i-- {
                        work.Push((fnSym.ParameterTypes[i], false))
                    }
                    work.Push((fnSym.ReturnType, false))
                } else {
                    results.Push(node)
                }
            } else {
                if node is MetadataModifiedTypeSymbol modified {
                    let modCount = modified.Modifiers.Length
                    let modTypes = [modCount]TypeSymbol
                    var changed = false
                    for var i = modCount - 1; i >= 0; i-- {
                        let subMod = results.Pop()
                        modTypes[i] = subMod
                        if !object.ReferenceEquals(subMod, modified.Modifiers[i].Type) {
                            changed = true
                        }
                    }
                    let subUnmodified = results.Pop()
                    if !object.ReferenceEquals(subUnmodified, modified.Unmodified) {
                        changed = true
                    }
                    if !changed {
                        results.Push(node)
                    } else {
                        let modifiersBuilder = ImmutableArray.CreateBuilder[MetadataCustomModifier](modCount)
                        for var i = 0; i < modCount; i++ {
                            modifiersBuilder.Add(MetadataCustomModifier(modTypes[i], modified.Modifiers[i].IsRequired))
                        }
                        results.Push(InternModified(set, context, subUnmodified, modifiersBuilder.MoveToImmutable()))
                    }
                } else if node.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, nullableUnderlying) {
                            node
                        } else {
                            NullableTypeSymbol.Get(substituted)
                        }
                    )
                } else if node.TryGetPlatformUnderlying(out var platformUnderlying) {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, platformUnderlying) {
                            node
                        } else {
                            PlatformTypeSymbol.Get(substituted)
                        }
                    )
                } else if node.TryGetNullabilityAnnotationBase(out var annotatedBase) &&
                    node.TryGetAnnotatedNullableFlags(out var annotatedFlags) {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, annotatedBase) {
                            node
                        } else {
                            cast[TypeSymbol](NullabilityAnnotatedTypeSymbol(substituted, annotatedFlags))
                        }
                    )
                } else if node is ConstructedMetadataTypeSymbol constructed {
                    let argCount = constructed.TypeArguments.Length
                    let newArgsArr = [argCount]TypeSymbol
                    var changed = false
                    for var i = argCount - 1; i >= 0; i-- {
                        let subArg = results.Pop()
                        newArgsArr[i] = subArg
                        if !object.ReferenceEquals(subArg, constructed.TypeArguments[i]) {
                            changed = true
                        }
                    }
                    if !changed {
                        results.Push(node)
                    } else {
                        let argsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](argCount)
                        for var i = 0; i < argCount; i++ {
                            argsBuilder.Add(newArgsArr[i])
                        }
                        let newArgs = argsBuilder.MoveToImmutable()
                        if newArgs.Length == 1 && set.IsWellKnown(
                            constructed.Definition.Module,
                            constructed.Definition.Handle,
                            SpecialType.Nullable
                        ) {
                            results.Push(NullableTypeSymbol.Get(newArgs[0]))
                        } else {
                            results.Push(InternConstructed(set, context, constructed.Definition, newArgs))
                        }
                    }
                } else if node is MetadataArrayTypeSymbol array {
                    let substituted = results.Pop()
                    if object.ReferenceEquals(substituted, array.ElementType) {
                        results.Push(node)
                    } else if array.IsVector {
                        results.Push(InternArray(set, context, substituted))
                    } else {
                        results.Push(InternNonVectorArray(set, context, substituted))
                    }
                } else if node is RectangularArrayTypeSymbol rectangular {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, rectangular.ElementType) {
                            node
                        } else {
                            RectangularArrayTypeSymbol.Get(substituted, rectangular.Rank)
                        }
                    )
                } else if node is ArrayTypeSymbol fixedArray {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, fixedArray.ElementType) {
                            node
                        } else {
                            // Reconstruct as handle-backed SZ array without invoking reflection-backed ArrayTypeSymbol.Get.
                            InternArray(set, context, substituted)
                        }
                    )
                } else if node is SliceTypeSymbol slice {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, slice.ElementType) {
                            node
                        } else {
                            // Reconstruct as handle-backed SZ array without invoking reflection-backed SliceTypeSymbol.Get.
                            InternArray(set, context, substituted)
                        }
                    )
                } else if node is PointerTypeSymbol pointer {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, pointer.PointeeType) {
                            node
                        } else {
                            PointerTypeSymbol.Get(substituted)
                        }
                    )
                } else if node is ByRefTypeSymbol byRef {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, byRef.PointeeType) {
                            node
                        } else {
                            ByRefTypeSymbol.Get(substituted)
                        }
                    )
                } else if node is PinnedTypeSymbol pinned {
                    let substituted = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(substituted, pinned.UnderlyingType) {
                            node
                        } else {
                            PinnedTypeSymbol(substituted)
                        }
                    )
                } else if node is MetadataFunctionPointerTypeSymbol fp {
                    let paramCount = fp.ParameterTypes.Length
                    let subParamsArr = [paramCount]TypeSymbol
                    var changed = false
                    for var i = paramCount - 1; i >= 0; i-- {
                        let subParam = results.Pop()
                        subParamsArr[i] = subParam
                        if !object.ReferenceEquals(subParam, fp.ParameterTypes[i]) {
                            changed = true
                        }
                    }
                    let subReturn = results.Pop()
                    if !object.ReferenceEquals(subReturn, fp.ReturnType) {
                        changed = true
                    }
                    if !changed {
                        results.Push(node)
                    } else {
                        let paramsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](paramCount)
                        for var i = 0; i < paramCount; i++ {
                            paramsBuilder.Add(subParamsArr[i])
                        }
                        results.Push(
                            InternFunctionPointer(
                                set,
                                context,
                                fp.Header,
                                fp.RequiredParameterCount,
                                subReturn,
                                paramsBuilder.MoveToImmutable()
                            )
                        )
                    }
                } else if node is FunctionPointerTypeSymbol sourceFp {
                    let paramCount = sourceFp.ParameterTypes.Length
                    let subParamsArr = [paramCount]TypeSymbol
                    var changed = false
                    for var i = paramCount - 1; i >= 0; i-- {
                        let subParam = results.Pop()
                        subParamsArr[i] = subParam
                        if !object.ReferenceEquals(subParam, sourceFp.ParameterTypes[i]) {
                            changed = true
                        }
                    }
                    let subReturn = results.Pop()
                    if !object.ReferenceEquals(subReturn, sourceFp.ReturnType) {
                        changed = true
                    }
                    if !changed {
                        results.Push(node)
                    } else {
                        let paramsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](paramCount)
                        for var i = 0; i < paramCount; i++ {
                            paramsBuilder.Add(subParamsArr[i])
                        }
                        results.Push(sourceFp.WithSignature(paramsBuilder.MoveToImmutable(), subReturn))
                    }
                } else if node is TupleTypeSymbol tuple {
                    let elemCount = tuple.ElementTypes.Length
                    let subElemsArr = [elemCount]TypeSymbol
                    var changed = false
                    for var i = elemCount - 1; i >= 0; i-- {
                        let subElem = results.Pop()
                        subElemsArr[i] = subElem
                        if !object.ReferenceEquals(subElem, tuple.ElementTypes[i]) {
                            changed = true
                        }
                    }
                    if !changed {
                        results.Push(node)
                    } else {
                        let elementsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](elemCount)
                        for var i = 0; i < elemCount; i++ {
                            elementsBuilder.Add(subElemsArr[i])
                        }
                        results.Push(ProjectTupleSlice(set, elementsBuilder.MoveToImmutable(), 0, context) ?? node)
                    }
                } else if node is MapTypeSymbol mapSym {
                    let subVal = results.Pop()
                    let subKey = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(subKey, mapSym.KeyType) && object.ReferenceEquals(
                            subVal,
                            mapSym.ValueType
                        ) {
                            node
                        } else {
                            TryProjectMapToMetadata(set, subKey, subVal, context) ?? node
                        }
                    )
                } else if node is SequenceTypeSymbol seqSym {
                    let subElem = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(subElem, seqSym.ElementType) {
                            node
                        } else {
                            TryProjectSingleArgWellKnown(
                                set,
                                "System.Collections.Generic.IEnumerable`1",
                                subElem,
                                context
                            ) ??
                                node
                        }
                    )
                } else if node is AsyncSequenceTypeSymbol asyncSeqSym {
                    let subElem = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(subElem, asyncSeqSym.ElementType) {
                            node
                        } else {
                            TryProjectSingleArgWellKnown(
                                set,
                                "System.Collections.Generic.IAsyncEnumerable`1",
                                subElem,
                                context
                            ) ??
                                node
                        }
                    )
                } else if node is ChannelTypeSymbol chanSym {
                    let subElem = results.Pop()
                    results.Push(
                        if object.ReferenceEquals(subElem, chanSym.ElementType) {
                            node
                        } else {
                            TryProjectChannelToMetadata(set, subElem, chanSym.Direction, context) ?? node
                        }
                    )
                } else if node is FunctionTypeSymbol fnSym {
                    let paramCount = fnSym.ParameterTypes.Length
                    let subParamsArr = [paramCount]TypeSymbol
                    var changed = false
                    for var i = paramCount - 1; i >= 0; i-- {
                        let subParam = results.Pop()
                        subParamsArr[i] = subParam
                        if !object.ReferenceEquals(subParam, fnSym.ParameterTypes[i]) {
                            changed = true
                        }
                    }
                    let subReturn = results.Pop()
                    if !object.ReferenceEquals(subReturn, fnSym.ReturnType) {
                        changed = true
                    }
                    if !changed {
                        results.Push(node)
                    } else {
                        let paramsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](paramCount)
                        for var i = 0; i < paramCount; i++ {
                            paramsBuilder.Add(subParamsArr[i])
                        }
                        results.Push(
                            TryProjectFunctionToMetadata(set, paramsBuilder.MoveToImmutable(), subReturn, context) ??
                                node
                        )
                    }
                } else {
                    results.Push(node)
                }
            }
        }
        return results.Pop()
    }

    private func InternConstructed(
        set ReferenceImageSet,
        context CompilationImportContext?,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) ConstructedMetadataTypeSymbol -> if context != nil {
        context.GetConstructed(definition, typeArguments)
    } else {
        set.GetConstructed(definition, typeArguments)
    }

    private func InternArray(
        set ReferenceImageSet,
        context CompilationImportContext?,
        elementType TypeSymbol
    ) MetadataArrayTypeSymbol -> if context != nil {
        context.GetArray(elementType)
    } else {
        set.GetArray(elementType)
    }

    private func InternNonVectorArray(
        set ReferenceImageSet,
        context CompilationImportContext?,
        elementType TypeSymbol
    ) MetadataArrayTypeSymbol -> if context != nil {
        context.GetNonVectorArray(elementType)
    } else {
        set.GetNonVectorArray(elementType)
    }

    private func InternModified(
        set ReferenceImageSet,
        context CompilationImportContext?,
        unmodified TypeSymbol,
        modifiers ImmutableArray[MetadataCustomModifier]
    ) MetadataModifiedTypeSymbol -> if context != nil {
        context.GetModified(unmodified, modifiers)
    } else {
        set.GetModified(unmodified, modifiers)
    }

    private func InternFunctionPointer(
        set ReferenceImageSet,
        context CompilationImportContext?,
        header System.Reflection.Metadata.SignatureHeader,
        requiredParameterCount int32,
        returnType TypeSymbol,
        parameterTypes ImmutableArray[TypeSymbol]
    ) MetadataFunctionPointerTypeSymbol -> if context != nil {
        context.GetFunctionPointer(header, requiredParameterCount, returnType, parameterTypes)
    } else {
        set.GetFunctionPointer(header, requiredParameterCount, returnType, parameterTypes)
    }
}
