// <copyright file="CompilationImportContext.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Concurrent
import System.Collections.Immutable
import System.Reflection.Metadata
import System.Text

/// Per-compilation partition for handle-backed import symbols (ADR-0209 sections 5, 7c, 9, 11).
/// @remarks Consumer-independent constructions and composites delegate to the shared (cref:ReferenceImageSet).
/// Any construction or composite whose arguments reach a source type, a source type parameter, or another
/// compilation-owned symbol is interned here and dies with the compilation, never reachable from the set.
internal class CompilationImportContext {
    private let constructions ConcurrentDictionary[(MetadataTypeSymbol, TypeArgsKey), ConstructedMetadataTypeSymbol] =
    ConcurrentDictionary[(MetadataTypeSymbol, TypeArgsKey), ConstructedMetadataTypeSymbol]()
    private let arrays ConcurrentDictionary[TypeSymbol, MetadataArrayTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        MetadataArrayTypeSymbol
    ]()
    private let nonVectorArrays ConcurrentDictionary[TypeSymbol, MetadataArrayTypeSymbol] = ConcurrentDictionary[
        TypeSymbol,
        MetadataArrayTypeSymbol
    ]()
    private let functionPointers ConcurrentDictionary[
        (uint8, int32, TypeArgsKey),
        MetadataFunctionPointerTypeSymbol
    ] = ConcurrentDictionary[(uint8, int32, TypeArgsKey), MetadataFunctionPointerTypeSymbol]()
    private let modifiedTypes ConcurrentDictionary[
        (TypeSymbol, TypeArgsKey, string),
        MetadataModifiedTypeSymbol
    ] = ConcurrentDictionary[(TypeSymbol, TypeArgsKey, string), MetadataModifiedTypeSymbol]()

    internal init(imageSet ReferenceImageSet, consumerAssemblyName string? = nil) {
        ImageSet = imageSet
        ConsumerAssemblyName = consumerAssemblyName
    }

    /// Gets the shared immutable reference set backing this compilation.
    internal prop ImageSet ReferenceImageSet

    /// Gets the assembly name of the compilation being built, when known.
    internal prop ConsumerAssemblyName string?

    /// Gets the interned construction of [`definition`](paramref) over [`typeArguments`](paramref).
    /// Consumer-independent constructions are interned on (cref:ImageSet); any construction reaching a
    /// compilation-owned symbol is interned in this compilation context only.
    internal func GetConstructed(
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) ConstructedMetadataTypeSymbol {
        if ImageSet.IsConsumerIndependent(definition) && AllConsumerIndependent(typeArguments) {
            return ImageSet.GetConstructed(definition, typeArguments)
        }
        return constructions.GetOrAdd(
            (definition, TypeArgsKey(typeArguments)),
            (key(MetadataTypeSymbol, TypeArgsKey)) -> ConstructedMetadataTypeSymbol(
                definition,
                typeArguments,
                isCompilationOwned: true,
                ownerCompilationContext: this
            )
        )
    }

    /// Gets the interned single-dimensional vector array (`SZARRAY`) of [`elementType`](paramref).
    internal func GetArray(elementType TypeSymbol) MetadataArrayTypeSymbol {
        if ImageSet.IsConsumerIndependent(elementType) {
            return ImageSet.GetArray(elementType)
        }
        return arrays.GetOrAdd(
            elementType,
            (key TypeSymbol) -> MetadataArrayTypeSymbol(key, true, isCompilationOwned: true)
        )
    }

    /// Gets the interned rank-one non-vector array (`ARRAY` rank 1) of [`elementType`](paramref).
    internal func GetNonVectorArray(elementType TypeSymbol) MetadataArrayTypeSymbol {
        if ImageSet.IsConsumerIndependent(elementType) {
            return ImageSet.GetNonVectorArray(elementType)
        }
        return nonVectorArrays.GetOrAdd(
            elementType,
            (key TypeSymbol) -> MetadataArrayTypeSymbol(key, false, isCompilationOwned: true)
        )
    }

    /// Gets the interned function pointer type, routed to (cref:ImageSet) when consumer-independent.
    internal func GetFunctionPointer(
        header SignatureHeader,
        requiredParameterCount int32,
        returnType TypeSymbol,
        parameterTypes ImmutableArray[TypeSymbol]
    ) MetadataFunctionPointerTypeSymbol {
        if ImageSet.IsConsumerIndependent(returnType) && AllConsumerIndependent(parameterTypes) {
            return ImageSet.GetFunctionPointer(header, requiredParameterCount, returnType, parameterTypes)
        }
        let parts = ImmutableArray.CreateBuilder[TypeSymbol](parameterTypes.Length + 1)
        parts.Add(returnType)
        parts.AddRange(parameterTypes)
        return functionPointers.GetOrAdd(
            (header.RawValue, requiredParameterCount, TypeArgsKey(parts.ToImmutable())),
            (key(uint8, int32, TypeArgsKey)) -> MetadataFunctionPointerTypeSymbol(
                header,
                requiredParameterCount,
                returnType,
                parameterTypes,
                isCompilationOwned: true
            )
        )
    }

    /// Gets the interned modified type, routed to (cref:ImageSet) when consumer-independent.
    internal func GetModified(
        unmodified TypeSymbol,
        modifiers ImmutableArray[MetadataCustomModifier]
    ) MetadataModifiedTypeSymbol {
        if ImageSet.IsConsumerIndependent(unmodified) && AllModifiersConsumerIndependent(modifiers) {
            return ImageSet.GetModified(unmodified, modifiers)
        }
        let types = ImmutableArray.CreateBuilder[TypeSymbol](modifiers.Length)
        let required = StringBuilder()
        for modifier in modifiers {
            types.Add(modifier.Type)
            required.Append(
                if modifier.IsRequired {
                    'r'
                } else {
                    'o'
                }
            )
        }
        return modifiedTypes.GetOrAdd(
            (unmodified, TypeArgsKey(types.ToImmutable()), required.ToString()),
            (key(TypeSymbol, TypeArgsKey, string)) -> MetadataModifiedTypeSymbol(
                unmodified,
                modifiers,
                isCompilationOwned: true
            )
        )
    }

    /// Substitutes the declaring type parameters of [`definition`](paramref) with [`typeArguments`](paramref)
    /// across [`type`](paramref), interning every produced composite in the table that owns its parts.
    internal func SubstituteType(
        type TypeSymbol,
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) TypeSymbol {
        if type is TypeParameterSymbol parameter {
            let ownerParams = definition.TypeParameters
            if !parameter.IsMethodTypeParameter &&
                parameter.Ordinal >= 0 &&
                parameter.Ordinal < typeArguments.Length &&
                parameter.Ordinal < ownerParams.Length &&
                object.ReferenceEquals(ownerParams[parameter.Ordinal], parameter) {
                return typeArguments[parameter.Ordinal]
            }
            return type
        }
        if type is MetadataModifiedTypeSymbol modified {
            let substitutedUnmodified = SubstituteType(modified.Unmodified, definition, typeArguments)
            var changed = !object.ReferenceEquals(substitutedUnmodified, modified.Unmodified)
            let modifiersBuilder = ImmutableArray.CreateBuilder[MetadataCustomModifier](modified.Modifiers.Length)
            for modifier in modified.Modifiers {
                let substitutedModifierType = SubstituteType(modifier.Type, definition, typeArguments)
                if !object.ReferenceEquals(substitutedModifierType, modifier.Type) {
                    changed = true
                }
                modifiersBuilder.Add(MetadataCustomModifier(substitutedModifierType, modifier.IsRequired))
            }
            return if changed {
                GetModified(substitutedUnmodified, modifiersBuilder.MoveToImmutable())
            } else {
                type
            }
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let substituted = SubstituteType(nullableUnderlying, definition, typeArguments)
            return if object.ReferenceEquals(substituted, nullableUnderlying) {
                type
            } else {
                NullableTypeSymbol.Get(substituted)
            }
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            let substituted = SubstituteType(platformUnderlying, definition, typeArguments)
            return if object.ReferenceEquals(substituted, platformUnderlying) {
                type
            } else {
                PlatformTypeSymbol.Get(substituted)
            }
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            var changed = false
            let argsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
            for arg in constructed.TypeArguments {
                let substituted = SubstituteType(arg, definition, typeArguments)
                if !object.ReferenceEquals(substituted, arg) {
                    changed = true
                }
                argsBuilder.Add(substituted)
            }
            return if changed {
                GetConstructed(constructed.Definition, argsBuilder.MoveToImmutable())
            } else {
                type
            }
        }
        if type is MetadataArrayTypeSymbol array {
            let substituted = SubstituteType(array.ElementType, definition, typeArguments)
            if object.ReferenceEquals(substituted, array.ElementType) {
                return type
            }
            return if array.IsVector {
                GetArray(substituted)
            } else {
                GetNonVectorArray(substituted)
            }
        }
        if type is RectangularArrayTypeSymbol rectangular {
            let substituted = SubstituteType(rectangular.ElementType, definition, typeArguments)
            return if object.ReferenceEquals(substituted, rectangular.ElementType) {
                type
            } else {
                RectangularArrayTypeSymbol.Get(substituted, rectangular.Rank)
            }
        }
        if type is PointerTypeSymbol pointer {
            let substituted = SubstituteType(pointer.PointeeType, definition, typeArguments)
            return if object.ReferenceEquals(substituted, pointer.PointeeType) {
                type
            } else {
                PointerTypeSymbol.Get(substituted)
            }
        }
        if type is ByRefTypeSymbol byRef {
            let substituted = SubstituteType(byRef.PointeeType, definition, typeArguments)
            return if object.ReferenceEquals(substituted, byRef.PointeeType) {
                type
            } else {
                ByRefTypeSymbol.Get(substituted)
            }
        }
        if type is MetadataFunctionPointerTypeSymbol fp {
            let substitutedReturn = SubstituteType(fp.ReturnType, definition, typeArguments)
            var changed = !object.ReferenceEquals(substitutedReturn, fp.ReturnType)
            let paramsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](fp.ParameterTypes.Length)
            for paramType in fp.ParameterTypes {
                let substituted = SubstituteType(paramType, definition, typeArguments)
                if !object.ReferenceEquals(substituted, paramType) {
                    changed = true
                }
                paramsBuilder.Add(substituted)
            }
            return if changed {
                GetFunctionPointer(
                    fp.Header,
                    fp.RequiredParameterCount,
                    substitutedReturn,
                    paramsBuilder.MoveToImmutable()
                )
            } else {
                type
            }
        }
        return type
    }

    private func AllConsumerIndependent(types ImmutableArray[TypeSymbol]) bool {
        for type in types {
            if !ImageSet.IsConsumerIndependent(type) {
                return false
            }
        }
        return true
    }

    private func AllModifiersConsumerIndependent(modifiers ImmutableArray[MetadataCustomModifier]) bool {
        for modifier in modifiers {
            if !ImageSet.IsConsumerIndependent(modifier.Type) {
                return false
            }
        }
        return true
    }
}
