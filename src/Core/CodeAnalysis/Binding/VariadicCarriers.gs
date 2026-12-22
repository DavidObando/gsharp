// <copyright file="VariadicCarriers.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Reflection

/// ADR-0173 / issue #3627: generalized variadic carriers. A variadic
/// parameter `name ...X` now mirrors C#13 params collections: when the
/// type written after `...` is itself a supported COLLECTION shape, it
/// is the parameter's CARRIER type (the exact type the callee receives and
/// the CLR signature declares) and its single type argument is the element
/// type — `...List[int32]` ≡ C# `params List<int>`,
/// `...ReadOnlySpan[int32]` ≡ `params ReadOnlySpan<int>`,
/// `...[]T` ≡ `params T[]`. Any other type keeps the ADR-0101
/// meaning: it is the ELEMENT type and the implicit carrier is the slice
/// (`...int32` ≡ `params int[]`).
/// @remarks Supported non-array carriers (exactly the shapes cs2gs's call-site
/// lowering has historically allowlisted, plus the two span types):
/// `List<T>`, `IEnumerable<T>`, `ICollection<T>`,
/// `IList<T>`, `IReadOnlyCollection<T>`,
/// `IReadOnlyList<T>`, `Span<T>`,
/// `ReadOnlySpan<T>`. The array family emits
/// `[ParamArrayAttribute]` as before; every other carrier emits C#13's
/// `[ParamCollectionAttribute]`.
internal shared class VariadicCarriers {
    /// The carrier family a variadic parameter packs into.
    internal enum CarrierKind {
        Array,
        List,
        Interface,
        Span
    }

    internal func IsSpanInferencePair(targetName string?, sourceName string?) bool ->
    (targetName is "System.Span`1" or "System.ReadOnlySpan`1") &&
        sourceName == "[]" ||
        targetName == "System.ReadOnlySpan`1" &&
        sourceName == "System.Span`1"

    private let InterfaceCarrierNames ImmutableHashSet[string] = ImmutableHashSet.Create(
        StringComparer.Ordinal,
        "System.Collections.Generic.IEnumerable`1",
        "System.Collections.Generic.ICollection`1",
        "System.Collections.Generic.IList`1",
        "System.Collections.Generic.IReadOnlyCollection`1",
        "System.Collections.Generic.IReadOnlyList`1"
    )

    /// Resolves the declared parameter type for a variadic parameter whose
    /// `...`-suffixed type clause bound to [`boundType`](paramref):
    /// the type itself when it is a supported carrier, else the ADR-0101
    /// slice wrap around it (element interpretation).
    /// @param boundType The bound type written after `...`.
    /// @returns The parameter's declared (carrier) type.
    internal func ResolveDeclaredParameterType(boundType TypeSymbol) TypeSymbol -> if IsCarrierType(boundType) {
        boundType
    } else {
        cast[TypeSymbol](SliceTypeSymbol.Get(boundType))
    }

    /// Returns whether [`type`](paramref) is a supported variadic
    /// carrier shape (an explicit nested/collection-element array or an
    /// allowlisted single-argument collection). A 1D slice `...[]T` whose
    /// element `T` is not itself a slice/array or collection carrier is the
    /// element type of a slice-of-slices variadic `[][]T` (issue #4836).
    /// @param type The candidate type.
    /// @returns `true` for carrier shapes.
    internal func IsCarrierType(type TypeSymbol) bool -> IsExplicitArrayCarrier(type) ||
        TryClassifyCollectionCarrier(type, out _)

    private func IsExplicitArrayCarrier(type TypeSymbol) bool {
        let element TypeSymbol? = switch type {
            case slice is SliceTypeSymbol: slice.ElementType
            case array is ArrayTypeSymbol: array.ElementType
            default: default(TypeSymbol?)
        }
        if element == nil {
            return false
        }
        let bareElement = StripReferenceNullability(element)
        return bareElement is SliceTypeSymbol ||
            bareElement is ArrayTypeSymbol ||
            TryClassifyCollectionCarrier(bareElement, out _)
    }

    private func StripReferenceNullability(type TypeSymbol) TypeSymbol -> type.StripTopLevelReferenceNullability()

    /// Gets the carrier kind for a variadic parameter's declared type.
    /// A non-carrier type (only possible for error recovery) reports Array.
    /// @param carrierType The variadic parameter's declared type.
    /// @returns The carrier kind.
    internal func GetCarrierKind(carrierType TypeSymbol) CarrierKind {
        let stripped = StripReferenceNullability(carrierType)
        if stripped is SliceTypeSymbol || stripped is ArrayTypeSymbol {
            return CarrierKind.Array
        }
        return if TryClassifyCollectionCarrier(stripped, out var kind) {
            kind
        } else {
            CarrierKind.Array
        }
    }

    /// Extracts the variadic ELEMENT type from a carrier type: the
    /// slice/array element, or the collection's single type argument.
    /// @param carrierType The variadic parameter's declared type.
    /// @returns The element type; (cref:TypeSymbol.Error) when the shape is unrecognized.
    internal func GetElementType(carrierType TypeSymbol) TypeSymbol {
        let stripped = StripReferenceNullability(carrierType)
        return switch stripped {
            case slice is SliceTypeSymbol: slice.ElementType
            case array is ArrayTypeSymbol: array.ElementType
            case metaArray is MetadataArrayTypeSymbol: metaArray.ElementType
            case ImportedTypeSymbol{TypeArguments: [var symbolicElement]}: symbolicElement
            case _ when BindingAuxHandleQueries.TryGetVariadicCarrierElementType(
                carrierType,
                stripped,
                out var resolvedElement
            ): resolvedElement
            default: TypeSymbol.Error
        }
    }

    /// Wraps a freshly packed element array in the carrier's construction
    /// form: the array itself for the array family, an implicit upcast for
    /// interface carriers, `new List<T>(T[])` for the list
    /// carrier, and the span's `T[]` constructor for span carriers.
    /// @param conversions The conversion classifier, used to bind the interface upcast.
    /// @param diagnostics Receives a diagnostic when the carrier has no supported constructor.
    /// @param callSyntax The originating call syntax for diagnostics.
    /// @param declaredCarrierType The variadic parameter's declared type.
    /// @param packedArray The packed (cref:BoundArrayCreationExpression) of the element type.
    /// @returns The carrier-typed bound expression.
    internal func WrapPackedArray(
        conversions ConversionClassifier,
        diagnostics DiagnosticBag,
        callSyntax SyntaxNode?,
        declaredCarrierType TypeSymbol,
        packedArray BoundExpression,
        references ReferenceResolver? = nil,
        functionLocalEscape bool = false,
        mutableInterfaceList bool = false
    ) BoundExpression {
        let effectiveReferences = references ?? conversions.References
        let carrierType = StripReferenceNullability(declaredCarrierType)
        switch GetCarrierKind(carrierType) {
            case CarrierKind.Array {
                return packedArray
            }
            case CarrierKind.Interface {
                let name = GetOpenDefinitionFullName(carrierType)
                if mutableInterfaceList &&
                    (name is "System.Collections.Generic.ICollection`1" or "System.Collections.Generic.IList`1") {
                    let carrierClr = BindingAuxHandleQueries.GetReflectionTypeOrNull(carrierType, effectiveReferences)
                    let element = GetElementType(carrierType)
                    var listDefinition Type? = nil
                    if effectiveReferences != nil {
                        effectiveReferences.TryResolveType("System.Collections.Generic.List`1", out listDefinition)
                    }
                    listDefinition ??= carrierClr?.Assembly.GetType("System.Collections.Generic.List`1")
                    if carrierClr == nil || listDefinition == nil || !carrierClr.IsGenericType {
                        diagnostics.ReportVariadicCarrierElementNotConstructible(
                            callSyntax?.Location ?? default(TextLocation),
                            carrierType,
                            element
                        )
                        return BoundErrorExpression(callSyntax)
                    }
                    let listClr = listDefinition.MakeGenericType(carrierClr.GetGenericArguments())
                    let listType = ImportedTypeSymbol.GetConstructed(
                        listClr,
                        listDefinition,
                        ImmutableArray.Create(element)
                    )
                    let list = WrapPackedArray(
                        conversions,
                        diagnostics,
                        callSyntax,
                        listType,
                        packedArray,
                        effectiveReferences
                    )
                    return conversions.BindConversion(callSyntax?.Location ?? default(TextLocation), list, carrierType)
                }
                return conversions.BindConversion(
                    callSyntax?.Location ?? default(TextLocation),
                    packedArray,
                    carrierType
                )
            }
            case CarrierKind.List {
                return WrapViaCarrierConstructor(
                    diagnostics,
                    callSyntax,
                    carrierType,
                    packedArray,
                    (clr Type, elementClr Type) -> clr.GetConstructor([]Type{ResolveEnumerableOf(clr, elementClr)}),
                    effectiveReferences
                )
            }
            case CarrierKind.Span {
                return WrapViaCarrierConstructor(
                    diagnostics,
                    callSyntax,
                    carrierType,
                    packedArray,
                    (clr Type, elementClr Type) -> clr.GetConstructor([]Type{elementClr.MakeArrayType()}),
                    effectiveReferences,
                    functionLocalEscape
                )
            }
            default {
                return packedArray
            }
        }
    }

    internal func WrapImportedParams(
        conversions ConversionClassifier,
        diagnostics DiagnosticBag,
        syntax SyntaxNode?,
        carrierClr Type,
        carrier TypeSymbol,
        element TypeSymbol,
        packedArray BoundExpression
    ) BoundExpression {
        if carrierClr.IsArray {
            return packedArray
        }
        let functionLocalEscape = packedArray is not BoundArrayCreationExpression{Elements: {IsDefaultOrEmpty: true}}
        if TryGetCollectionBuilder(carrierClr, out _, out _) {
            return WrapCollectionBuilder(
                conversions,
                diagnostics,
                syntax,
                carrier,
                element,
                packedArray,
                functionLocalEscape
            )
        }
        return WrapPackedArray(
            conversions,
            diagnostics,
            syntax,
            carrier,
            packedArray,
            functionLocalEscape: functionLocalEscape,
            mutableInterfaceList: true
        )
    }

    internal func TryGetCollectionBuilder(carrier Type, out element Type?, out builder MethodInfo?) bool {
        element = nil
        builder = nil
        try {
            if !carrier.IsGenericType || carrier.GetGenericArguments().Length != 1 {
                return false
            }
            let item = carrier.GetGenericArguments()[0]
            var builderType Type? = nil
            var methodName string? = nil
            for attribute in carrier.GetCustomAttributesData() {
                if attribute.AttributeType.FullName == "System.Runtime.CompilerServices.CollectionBuilderAttribute" &&
                    attribute.ConstructorArguments.Count == 2 {
                    builderType = attribute.ConstructorArguments[0].Value as Type
                    methodName = attribute.ConstructorArguments[1].Value as string
                    break
                }
            }
            if builderType == nil || builderType.IsGenericType || methodName == nil {
                return false
            }
            var match MethodInfo? = nil
            for method in builderType.GetMethods(
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
            ) {
                if method.Name != methodName ||
                    !method.IsGenericMethodDefinition ||
                    method.GetGenericArguments().Length != 1 {
                    continue
                }
                var closed MethodInfo
                try {
                    closed = method.MakeGenericMethod([]Type{item})
                } catch (ex Exception) when ex is ArgumentException || ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    continue
                }
                let parameters = closed.GetParameters()
                if parameters.Length != 1 ||
                    !parameters[0].ParameterType.IsGenericType ||
                    parameters[0].ParameterType.GetGenericTypeDefinition().FullName != "System.ReadOnlySpan`1" ||
                    !ClrTypeUtilities.AreSame(parameters[0].ParameterType.GetGenericArguments()[0], item) ||
                    !ClrTypeUtilities.AreSame(closed.ReturnType, carrier) {
                    continue
                }
                if match != nil {
                    return false
                }
                match = closed
            }
            if match == nil {
                return false
            }
            element = item
            builder = match
            return true
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
    }

    internal func WrapCollectionBuilder(
        conversions ConversionClassifier,
        diagnostics DiagnosticBag,
        syntax SyntaxNode?,
        carrier TypeSymbol,
        element TypeSymbol,
        packedArray BoundExpression,
        functionLocalEscape bool
    ) BoundExpression {
        let clr = BindingAuxHandleQueries.GetReflectionTypeOrNull(carrier, conversions.References)
        if clr == nil ||
            !TryGetCollectionBuilder(clr, out _, out var builder) ||
            builder == nil ||
            !conversions.IsAccessibleBuilder(builder) {
            diagnostics.ReportVariadicCarrierElementNotConstructible(
                syntax?.Location ?? default(TextLocation),
                carrier,
                element
            )
            return BoundErrorExpression(syntax)
        }
        let spanClr = builder.GetParameters()[0].ParameterType
        let spanType = ImportedTypeSymbol.GetConstructed(
            spanClr,
            spanClr.GetGenericTypeDefinition(),
            ImmutableArray.Create(element)
        )
        let span = WrapPackedArray(
            conversions,
            diagnostics,
            syntax,
            spanType,
            packedArray,
            functionLocalEscape: functionLocalEscape
        )
        let owner = ImportedClassSymbol(builder.DeclaringType!!, declaration: nil)
        let function = ImportedFunctionSymbol(
            builder.Name,
            owner,
            builder,
            declaration: nil,
            returnTypeOverride: carrier
        )
        return BoundImportedCallExpression(
            syntax,
            function,
            ImmutableArray.Create(span),
            typeArgumentSymbols: ImmutableArray.Create[TypeSymbol?](element)
        )
    }

    private func ResolveEnumerableOf(carrierClr Type, elementClr Type) Type {
        // Resolve IEnumerable<elem> in the SAME load context as the carrier
        // (MetadataLoadContext types cannot mix with runtime typeofs).
        for iface in carrierClr.GetInterfaces() {
            if iface.IsGenericType &&
                iface.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IEnumerable`1" &&
                iface.GetGenericArguments()[0] == elementClr {
                return iface
            }
        }
        return elementClr.MakeArrayType()
    }

    private func ResolveElementInCarrierContext(carrierClr Type, elementClr Type?) Type? {
        // The carrier's own generic argument is the element type ALREADY in
        // the carrier's load context — under the SDK compile path the carrier
        // comes from a MetadataLoadContext, and passing a runtime typeof into
        // its GetConstructor throws ArgumentException ("Type must be a type
        // provided by the MetadataLoadContext").
        if carrierClr.IsGenericType && !carrierClr.IsGenericTypeDefinition {
            let arguments = carrierClr.GetGenericArguments()
            if arguments.Length == 1 {
                return arguments[0]
            }
        }
        return elementClr
    }

    private func WrapViaCarrierConstructor(
        diagnostics DiagnosticBag,
        callSyntax SyntaxNode?,
        carrierType TypeSymbol,
        packedArray BoundExpression,
        selectConstructor(Type, Type) -> ConstructorInfo?,
        references ReferenceResolver? = nil,
        functionLocalEscape bool = false
    ) BoundExpression {
        let carrierClr Type? = BindingAuxHandleQueries.GetReflectionTypeOrNull(carrierType, references)
        let elementType = GetElementType(carrierType)
        let elementClr Type? = if carrierClr == nil {
            default(Type?)
        } else {
            ResolveElementInCarrierContext(carrierClr, NullableTypeSymbol.GetEffectiveClrType(elementType))
        }
        if carrierClr == nil || elementClr == nil {
            diagnostics.ReportVariadicCarrierElementNotConstructible(
                callSyntax?.Location ?? default(TextLocation),
                carrierType,
                elementType
            )
            return packedArray
        }
        var constructor ConstructorInfo?
        try {
            constructor = selectConstructor(carrierClr, elementClr)
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            constructor = nil
        }
        if constructor == nil {
            diagnostics.ReportVariadicCarrierElementNotConstructible(
                callSyntax?.Location ?? default(TextLocation),
                carrierType,
                elementType
            )
            return packedArray
        }
        // Keep the symbolic carrier so emission can reify its constructor's
        // declaring type consistently with the packed element array.
        return BoundClrConstructorCallExpression(
            callSyntax,
            carrierClr,
            constructor,
            ImmutableArray.Create(packedArray),
            carrierType,
            default(ImmutableArray[RefKind]),
            functionLocalEscape
        )
    }

    private func TryClassifyCollectionCarrier(type TypeSymbol, out kind CarrierKind) bool {
        kind = CarrierKind.Array
        let openName string? = GetOpenDefinitionFullName(type)
        if openName == nil {
            return false
        }
        if openName == "System.Collections.Generic.List`1" {
            kind = CarrierKind.List
            return true
        }
        if InterfaceCarrierNames.Contains(openName) {
            kind = CarrierKind.Interface
            return true
        }
        if (openName is "System.Span`1" or "System.ReadOnlySpan`1") {
            kind = CarrierKind.Span
            return true
        }
        return false
    }

    private func GetOpenDefinitionFullName(type TypeSymbol) string? ->
    BindingAuxHandleQueries.GetConstructedOpenDefinitionFullName(type)
}
