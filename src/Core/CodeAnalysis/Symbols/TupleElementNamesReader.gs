// <copyright file="TupleElementNamesReader.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection

/// ADR-0172 Phase B: decodes
/// `System.Runtime.CompilerServices.TupleElementNamesAttribute` from an
/// imported parameter / return / field / property and applies the flattened
/// name array onto the already-mapped (cref:TypeSymbol), rebuilding
/// each tuple occurrence as a named (cref:TupleTypeSymbol). The walk
/// consumes names in the same DFS pre-order the C# compiler (and gsc's
/// emit-side `TupleElementNamesBuilder`) uses: every tuple contributes
/// its arity of entries before its element subtrees; non-tuple composites are
/// traversed transparently. Application is best-effort — a cursor/shape
/// mismatch (foreign compiler quirk) leaves the remaining tree unnamed rather
/// than failing the import.
shared class TupleElementNamesReader {
    private const TupleElementNamesAttributeFullName string = "System.Runtime.CompilerServices.TupleElementNamesAttribute"

    /// Applies any `[TupleElementNames]` metadata found on
    /// [`provider`](paramref) to [`mapped`](paramref).
    /// Returns [`mapped`](paramref) unchanged when the attribute is
    /// absent or carries no names.
    /// @param mapped The already-mapped member type symbol.
    /// @param provider The imported parameter / field / property to read the attribute from.
    /// @returns The (possibly) name-enriched type symbol.
    func ApplyNames(mapped TypeSymbol, provider ICustomAttributeProvider) TypeSymbol -> ApplyNames(
        mapped,
        provider,
        nil
    )

    internal func ApplyNames(mapped TypeSymbol, provider ICustomAttributeProvider, layoutType Type?) TypeSymbol {
        let names = TryGetNames(provider)
        return ApplyNames(mapped, names, layoutType)
    }

    internal func ApplyNames(mapped TypeSymbol, names ImmutableArray[string?], layoutType Type? = nil) TypeSymbol {
        if names.IsDefaultOrEmpty {
            return mapped
        }
        var position = 0
        return Apply(mapped, names, &position, layoutType)
    }

    private func TryGetNames(provider ICustomAttributeProvider) ImmutableArray[string?] {
        var attrs IList[CustomAttributeData]?
        try {
            attrs = switch provider {
                case member is MemberInfo: member.GetCustomAttributesData()
                case parameter is ParameterInfo: parameter.GetCustomAttributesData()
                default: default(IList[CustomAttributeData]?)
            }
        } catch (ex Exception) when ex is TypeLoadException ||
            ex is FileNotFoundException ||
            ex is BadImageFormatException {
            ClrNullability.RecordMetadataReadFailure()
            return ImmutableArray[string?].Empty
        }
        let attr CustomAttributeData? = attrs?.FirstOrDefault(
            (a CustomAttributeData) -> a.AttributeType.FullName == TupleElementNamesAttributeFullName
        )
        if attr == nil || attr.ConstructorArguments.Count != 1 {
            return ImmutableArray[string?].Empty
        }
        if attr.ConstructorArguments[0].Value is not IReadOnlyCollection[CustomAttributeTypedArgument]entries {
            return ImmutableArray[string?].Empty
        }
        return entries.Select((e CustomAttributeTypedArgument) -> cast[string?](e.Value)).ToImmutableArray()
    }

    private func Apply(
        type TypeSymbol,
        names ImmutableArray[string?],
        ref position int32,
        layoutType Type? = nil
    ) TypeSymbol {
        var type = type
        var layoutType = layoutType
        if layoutType != nil && NullableLifting.GetValueTypeNullableUnderlyingClr(layoutType) is {} nullableUnderlying {
            layoutType = nullableUnderlying
        }
        if layoutType?.IsGenericParameter == true {
            return type
        }
        // An imported generic type argument surfaces as an imported
        // `System.ValueTuple<…>` rather than a TupleTypeSymbol (issue #813 /
        // #1922 identity bridging covers the two spellings elsewhere).
        // Flatten it first so its positions line up with the name cursor.
        if !(type is TupleTypeSymbol) &&
            type is ImportedTypeSymbol importedValueTuple &&
            TryFlattenValueTuple(importedValueTuple, out var flattened) {
            type = flattened!!
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let applied = Apply(nullableUnderlying, names, &position, layoutType)
            return if object.ReferenceEquals(applied, nullableUnderlying) {
                type
            } else {
                cast[TypeSymbol](NullableTypeSymbol.Get(applied))
            }
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            let applied = Apply(platformUnderlying, names, &position, layoutType)
            return if object.ReferenceEquals(applied, platformUnderlying) {
                type
            } else {
                PlatformTypeSymbol.Get(applied)
            }
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) && type.TryGetAnnotatedNullableFlags(
            out var annotatedFlags
        ) {
            let applied = Apply(annotatedBase, names, &position, layoutType)
            return if object.ReferenceEquals(applied, annotatedBase) {
                type
            } else {
                cast[TypeSymbol](NullabilityAnnotatedTypeSymbol(applied, annotatedFlags))
            }
        }
        switch type {
            case tuple is TupleTypeSymbol {
                {
                    if position + tuple.Arity > names.Length {
                        // Shape mismatch — stop consuming, keep the subtree as-is.
                        position = names.Length
                        return tuple
                    }
                    let elementNames = ImmutableArray.CreateBuilder[string?](tuple.Arity)
                    for var i = 0; i < tuple.Arity; i++ {
                        elementNames.Add(names[position])
                        position++
                    }
                    let elementLayouts = TryGetTupleElementLayouts(layoutType, tuple.Arity)
                    let elements = ImmutableArray.CreateBuilder[TypeSymbol](tuple.Arity)
                    for var i = 0; i < tuple.Arity; i++ {
                        if i > 0 && i % 7 == 0 {
                            // Skip the unnamed positions of the synthesized Rest node.
                            position = Math.Min(names.Length, position + tuple.Arity - i)
                        }
                        let elementLayout = if elementLayouts != nil {
                            elementLayouts[i]
                        } else {
                            default(Type?)
                        }
                        elements.Add(Apply(tuple.ElementTypes[i], names, &position, elementLayout))
                    }
                    return TupleTypeSymbol.Get(elements.MoveToImmutable(), elementNames.MoveToImmutable())
                }
            }
            case pointer is PointerTypeSymbol {
                let pointeeLayout = if layoutType != nil && layoutType.IsPointer {
                    layoutType.GetElementType()
                } else {
                    default(Type?)
                }
                return PointerTypeSymbol.Get(Apply(pointer.PointeeType, names, &position, pointeeLayout))
            }
            case byRef is ByRefTypeSymbol {
                let pointeeLayout = if layoutType != nil && layoutType.IsByRef {
                    layoutType.GetElementType()
                } else {
                    default(Type?)
                }
                return ByRefTypeSymbol.Get(Apply(byRef.PointeeType, names, &position, pointeeLayout))
            }
            case pointer is FunctionPointerTypeSymbol {
                let returnLayout = if layoutType != nil && layoutType.IsFunctionPointer {
                    layoutType.GetFunctionPointerReturnType()
                } else {
                    default(Type?)
                }
                let parameterLayouts = if layoutType != nil && layoutType.IsFunctionPointer {
                    layoutType.GetFunctionPointerParameterTypes()
                } else {
                    default([]?Type)
                }
                // CLR tuple-name metadata visits the return before the parameters.
                let result = Apply(pointer.ReturnType, names, &position, returnLayout)
                let parameters = ImmutableArray.CreateBuilder[TypeSymbol](pointer.ParameterTypes.Length)
                for var i = 0; i < pointer.ParameterTypes.Length; i++ {
                    let parameterLayout = if parameterLayouts != nil && i < parameterLayouts.Length {
                        parameterLayouts[i]
                    } else {
                        default(Type?)
                    }
                    parameters.Add(Apply(pointer.ParameterTypes[i], names, &position, parameterLayout))
                }
                return pointer.WithSignature(parameters.MoveToImmutable(), result)
            }
            case array is ArrayTypeSymbol {
                {
                    let elementLayout = if layoutType != nil && layoutType.IsArray {
                        layoutType.GetElementType()
                    } else {
                        default(Type?)
                    }
                    let applied = Apply(array.ElementType, names, &position, elementLayout)
                    return if object.ReferenceEquals(applied, array.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](ArrayTypeSymbol.Get(applied, array.Length))
                    }
                }
            }
            case slice is SliceTypeSymbol {
                {
                    let elementLayout = if layoutType != nil && layoutType.IsArray {
                        layoutType.GetElementType()
                    } else {
                        default(Type?)
                    }
                    let applied = Apply(slice.ElementType, names, &position, elementLayout)
                    return if object.ReferenceEquals(applied, slice.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](SliceTypeSymbol.Get(applied))
                    }
                }
            }
            case rectangular is RectangularArrayTypeSymbol {
                {
                    let elementLayout = if layoutType != nil && layoutType.IsArray {
                        layoutType.GetElementType()
                    } else {
                        default(Type?)
                    }
                    let applied = Apply(rectangular.ElementType, names, &position, elementLayout)
                    return if object.ReferenceEquals(applied, rectangular.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](RectangularArrayTypeSymbol.Get(applied, rectangular.Rank))
                    }
                }
            }
            case map_ is MapTypeSymbol {
                {
                    let layoutArguments = TryGetGenericArguments(layoutType)
                    let keyLayout = if layoutArguments != nil && layoutArguments.Length == 2 {
                        layoutArguments[0]
                    } else {
                        default(Type?)
                    }
                    let valueLayout = if layoutArguments != nil && layoutArguments.Length == 2 {
                        layoutArguments[1]
                    } else {
                        default(Type?)
                    }
                    let key = Apply(map_.KeyType, names, &position, keyLayout)
                    let value = Apply(map_.ValueType, names, &position, valueLayout)
                    return if object.ReferenceEquals(key, map_.KeyType) && object.ReferenceEquals(
                        value,
                        map_.ValueType
                    ) {
                        type
                    } else {
                        cast[TypeSymbol](MapTypeSymbol.Get(key, value))
                    }
                }
            }
            case sequence_ is SequenceTypeSymbol {
                {
                    let layoutArguments = TryGetGenericArguments(layoutType)
                    let elementLayout = if layoutArguments != nil && layoutArguments.Length == 1 {
                        layoutArguments[0]
                    } else {
                        default(Type?)
                    }
                    let applied = Apply(sequence_.ElementType, names, &position, elementLayout)
                    return if object.ReferenceEquals(applied, sequence_.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](SequenceTypeSymbol.Get(applied))
                    }
                }
            }
            case asyncSequence is AsyncSequenceTypeSymbol {
                {
                    let layoutArguments = TryGetGenericArguments(layoutType)
                    let elementLayout = if layoutArguments != nil && layoutArguments.Length == 1 {
                        layoutArguments[0]
                    } else {
                        default(Type?)
                    }
                    let applied = Apply(asyncSequence.ElementType, names, &position, elementLayout)
                    return if object.ReferenceEquals(applied, asyncSequence.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](AsyncSequenceTypeSymbol.Get(applied))
                    }
                }
            }
            case channel is ChannelTypeSymbol {
                {
                    let layoutArguments = TryGetGenericArguments(layoutType)
                    let elementLayout = if layoutArguments != nil && layoutArguments.Length == 1 {
                        layoutArguments[0]
                    } else {
                        default(Type?)
                    }
                    let applied = Apply(channel.ElementType, names, &position, elementLayout)
                    return if object.ReferenceEquals(applied, channel.ElementType) {
                        type
                    } else {
                        cast[TypeSymbol](ChannelTypeSymbol.Get(applied, channel.Direction))
                    }
                }
            }
            case ImportedTypeSymbol{TypeArguments: {IsDefaultOrEmpty: false}} imported {
                {
                    let layoutArguments = TryGetGenericArguments(layoutType)
                    let arguments = ImmutableArray.CreateBuilder[TypeSymbol](imported.TypeArguments.Length)
                    var changed = false
                    for var i = 0; i < imported.TypeArguments.Length; i++ {
                        let argument = imported.TypeArguments[i]
                        let argumentLayout = if layoutArguments != nil && i < layoutArguments.Length {
                            layoutArguments[i]
                        } else {
                            default(Type?)
                        }
                        let applied = Apply(argument, names, &position, argumentLayout)
                        arguments.Add(applied)
                        changed |= !object.ReferenceEquals(applied, argument)
                    }
                    return if changed {
                        cast[TypeSymbol](
                            ImportedTypeSymbol.GetConstructed(
                                imported.Type,
                                imported.OpenDefinition,
                                arguments.MoveToImmutable()
                            )
                        )
                    } else {
                        type
                    }
                }
            }
            case metaArray is MetadataArrayTypeSymbol when metaArray.IsVector {
                let elementLayout = if layoutType != nil && layoutType.IsArray {
                    layoutType.GetElementType()
                } else {
                    default(Type?)
                }
                let applied = Apply(metaArray.ElementType, names, &position, elementLayout)
                return if object.ReferenceEquals(applied, metaArray.ElementType) {
                    type
                } else {
                    SliceTypeSymbol.Get(applied)
                }
            }
            case constructed is ConstructedMetadataTypeSymbol {
                {
                    if TryFlattenMetadataValueTuple(constructed, out var flattenedMetaTuple) &&
                        flattenedMetaTuple != nil {
                        return Apply(flattenedMetaTuple, names, &position, layoutType)
                    }
                    let layoutArguments = TryGetGenericArguments(layoutType)
                    let arguments = ImmutableArray.CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
                    var changed = false
                    for var i = 0; i < constructed.TypeArguments.Length; i++ {
                        let argument = constructed.TypeArguments[i]
                        let argumentLayout = if layoutArguments != nil && i < layoutArguments.Length {
                            layoutArguments[i]
                        } else {
                            default(Type?)
                        }
                        let applied = Apply(argument, names, &position, argumentLayout)
                        arguments.Add(applied)
                        changed |= !object.ReferenceEquals(applied, argument)
                    }
                    if !changed {
                        return type
                    }
                    let set = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
                    let rebuiltArgs = arguments.MoveToImmutable()
                    let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(set, constructed)
                    return if MetadataTypeSubstitution.TryConstruct(
                        set,
                        constructed.Definition,
                        rebuiltArgs,
                        out var rebuilt,
                        context
                    ) &&
                        rebuilt != nil {
                        rebuilt
                    } else {
                        type
                    }
                }
            }
            case _ when MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var arrayClr) && arrayClr.IsSZArray {
                let elementLayout = if layoutType != nil && layoutType.IsArray {
                    layoutType.GetElementType()
                } else {
                    default(Type?)
                }
                let element = type.GetElementPositions()[0]
                let applied = Apply(element, names, &position, elementLayout)
                return if object.ReferenceEquals(applied, element) {
                    type
                } else {
                    SliceTypeSymbol.Get(applied)
                }
            }
            case _ when MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var closedClr) &&
                closedClr.IsGenericType &&
                !closedClr.IsGenericTypeDefinition {
                {
                    let clrArguments = TryGetGenericArguments(closedClr)
                    if clrArguments == nil {
                        return type
                    }
                    let layoutArguments = TryGetGenericArguments(layoutType)
                    let arguments = ImmutableArray.CreateBuilder[TypeSymbol](clrArguments.Length)
                    var changed = false
                    for var i = 0; i < clrArguments.Length; i++ {
                        let clrArgument = clrArguments[i]
                        let argumentLayout = if layoutArguments != nil && i < layoutArguments.Length {
                            layoutArguments[i]
                        } else {
                            default(Type?)
                        }
                        let argumentSymbol = TypeSymbol.FromClrTypeWithoutNullability(
                            clrArgument,
                            NullabilityFreeReason.TypeStructure
                        )
                        let applied = Apply(argumentSymbol, names, &position, argumentLayout)
                        arguments.Add(applied)
                        changed |= !object.ReferenceEquals(applied, argumentSymbol)
                    }
                    return if changed {
                        cast[TypeSymbol](
                            ImportedTypeSymbol.GetConstructed(
                                closedClr,
                                closedClr.GetGenericTypeDefinition(),
                                arguments.MoveToImmutable()
                            )
                        )
                    } else {
                        type
                    }
                }
            }
            default {
                return type
            }
        }
    }

    private func TryFlattenMetadataValueTuple(
        constructed ConstructedMetadataTypeSymbol,
        out tupleTypeSymbol TupleTypeSymbol?
    ) bool {
        tupleTypeSymbol = nil
        let elementTypes = ImmutableArray.CreateBuilder[TypeSymbol]()
        if !TryCollectValueTupleElements(constructed, elementTypes, allowSingleElementRest: false) {
            return false
        }
        tupleTypeSymbol = TupleTypeSymbol.Get(elementTypes.ToImmutable())
        return true
    }

    private func TryFlattenValueTuple(imported ImportedTypeSymbol, out tupleTypeSymbol TupleTypeSymbol?) bool {
        tupleTypeSymbol = nil
        let elementTypes = ImmutableArray.CreateBuilder[TypeSymbol]()
        if !TryCollectValueTupleElements(imported, elementTypes, allowSingleElementRest: false) {
            return false
        }
        tupleTypeSymbol = TupleTypeSymbol.Get(elementTypes.ToImmutable())
        return true
    }

    private func TryCollectValueTupleElements(
        type TypeSymbol,
        elementTypes ImmutableArray[TypeSymbol].Builder,
        allowSingleElementRest bool
    ) bool {
        if type is TupleTypeSymbol tuple {
            if !allowSingleElementRest {
                return false
            }
            elementTypes.AddRange(tuple.ElementTypes)
            return true
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            if !MetadataTypeSymbolQueries.IsAuthenticatedCoreOrBclTypePrefix(
                constructed.Definition,
                "System.ValueTuple`"
            ) {
                return false
            }
            let arguments = constructed.TypeArguments
            if arguments.Length == 1 {
                if !allowSingleElementRest {
                    return false
                }
                elementTypes.Add(arguments[0])
                return true
            }
            if (arguments.Length is < 2 or > 8) {
                return false
            }
            let directCount = if arguments.Length == 8 {
                7
            } else {
                arguments.Length
            }
            for var i = 0; i < directCount; i++ {
                elementTypes.Add(arguments[i])
            }
            return arguments.Length != 8 ||
                TryCollectValueTupleElements(arguments[7], elementTypes, allowSingleElementRest: true)
        }
        if type is not ImportedTypeSymbol imported ||
            imported.Type is not{IsGenericType: true, IsGenericTypeDefinition: false} clrType {
            return false
        }
        let openDefinition = imported.OpenDefinition ?? clrType.UnderlyingSystemType.GetGenericTypeDefinition()
        if openDefinition.FullName?.StartsWith("System.ValueTuple`", StringComparison.Ordinal) != true {
            return false
        }
        if !imported.TypeArguments.IsDefaultOrEmpty {
            let arguments = imported.TypeArguments
            if arguments.Length == 1 {
                if !allowSingleElementRest {
                    return false
                }
                elementTypes.Add(arguments[0])
                return true
            }
            if (arguments.Length is < 2 or > 8) {
                return false
            }
            let directCount = if arguments.Length == 8 {
                7
            } else {
                arguments.Length
            }
            for var i = 0; i < directCount; i++ {
                elementTypes.Add(arguments[i])
            }
            return arguments.Length != 8 ||
                TryCollectValueTupleElements(arguments[7], elementTypes, allowSingleElementRest: true)
        }
        let clrArguments = TryGetGenericArguments(clrType)
        if clrArguments == nil {
            return false
        }
        if clrArguments.Length == 1 {
            if !allowSingleElementRest {
                return false
            }
            elementTypes.Add(
                TypeSymbol.FromClrTypeWithoutNullability(clrArguments[0], NullabilityFreeReason.TypeStructure)
            )
            return true
        }
        if (clrArguments.Length is < 2 or > 8) {
            return false
        }
        let clrDirectCount = if clrArguments.Length == 8 {
            7
        } else {
            clrArguments.Length
        }
        for var i = 0; i < clrDirectCount; i++ {
            elementTypes.Add(
                TypeSymbol.FromClrTypeWithoutNullability(clrArguments[i], NullabilityFreeReason.TypeStructure)
            )
        }
        return clrArguments.Length != 8 ||
            TryCollectValueTupleElements(
                TypeSymbol.FromClrTypeWithoutNullability(clrArguments[7], NullabilityFreeReason.TypeStructure),
                elementTypes,
                allowSingleElementRest: true
            )
    }

    private func TryGetGenericArguments(type Type?) []?Type {
        if type == nil || !type.IsGenericType {
            return nil
        }
        try {
            return type.GetGenericArguments()
        } catch (ex Exception) when ex is TypeLoadException ||
            ex is FileNotFoundException ||
            ex is BadImageFormatException {
            ClrNullability.RecordMetadataReadFailure()
            return nil
        }
    }

    private func TryGetTupleElementLayouts(layoutType Type?, arity int32) []?Type {
        if layoutType == nil || !layoutType.IsGenericType || arity <= 0 {
            return nil
        }
        let result = List[Type](arity)
        var current Type? = layoutType
        while current != nil && current.IsGenericType {
            let arguments = TryGetGenericArguments(current)
            if arguments == nil {
                return nil
            }
            let directCount = if arguments.Length == 8 {
                7
            } else {
                arguments.Length
            }
            for var i = 0; i < directCount; i++ {
                result.Add(arguments[i])
            }
            current = if arguments.Length == 8 {
                arguments[7]
            } else {
                default(Type?)
            }
        }
        return if result.Count == arity {
            result.ToArray()
        } else {
            default([]?Type)
        }
    }
}
