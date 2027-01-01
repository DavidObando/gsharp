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
import System.Linq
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

    // A writable span must use the exact element type. A read-only span can use a covariant array view.
    internal func GetImplicitArraySpanOperand(source TypeSymbol, target TypeSymbol) TypeSymbol? {
        let name = GetOpenDefinitionFullName(target)
        if !IsSpanInferencePair(name, "[]") ||
            !ConversionMetadataHelpers.IsCoreLibrarySymbol(target) ||
            Conversion.OneDimensionalArrayElement(source) is not{} element {
            return nil
        }
        let targetElement = GetElementType(target)
        if targetElement == TypeSymbol.Error {
            return nil
        }
        let elementConversion = Conversion.Classify(element, targetElement)
        if !elementConversion.IsImplicit || elementConversion.RequiresPlatformNilCheck {
            return nil
        }
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(element, targetElement) {
            return if name == "System.ReadOnlySpan`1" || Conversion.Classify(targetElement, element).IsImplicit {
                if source.StripToBareShape() is ArrayTypeSymbol {
                    cast[TypeSymbol](SliceTypeSymbol.Get(targetElement.StripReferenceNullability(deep: true)))
                } else {
                    source
                }
            } else {
                nil
            }
        }
        if name == "System.ReadOnlySpan`1" && Conversion.ProvesNominalReference(element, targetElement) {
            return SliceTypeSymbol.Get(targetElement.StripReferenceNullability(deep: true))
        }
        return nil
    }

    internal func IsExactArraySpanAlternative(source TypeSymbol, target TypeSymbol) bool ->
    (
        !Conversion.NeedsSymbolicNominalProof(source) &&
            !Conversion.NeedsSymbolicNominalProof(target) &&
            ConversionMetadataHelpers.AreSameTypeIdentity(source, target)
    ) ||
        (
            Conversion.OneDimensionalArrayElement(source.StripReferenceNullability(deep: false)) is {} sourceElement &&
                Conversion.OneDimensionalArrayElement(
                    target.StripReferenceNullability(deep: false)
                ) is {} targetElement &&
                (
                    target.StripToBareShape() is not ArrayTypeSymbol ||
                        !Conversion.IsRejectedFixedArrayShapeMismatch(source, target)
                ) &&
                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                    sourceElement.StripReferenceNullability(deep: true),
                    targetElement.StripReferenceNullability(deep: true)
                )
        )

    internal func CanUseClrParamsArrayView(source TypeSymbol, target TypeSymbol, parameter ParameterInfo? = nil) bool {
        if target.ReferenceNullability == ReferenceNullabilityKind.NotNull &&
            source.ReferenceNullability != ReferenceNullabilityKind.NotNull ||
            Conversion.OneDimensionalArrayElement(source.StripTopLevelReferenceNullability()) is not{} sourceElement ||
            Conversion.OneDimensionalArrayElement(target.StripTopLevelReferenceNullability()) is not{} targetElement {
            return false
        }
        let elementConversion = Conversion.Classify(sourceElement, targetElement)
        // A normal-form CLR params argument can use the covariant array view.
        if elementConversion.IsImplicit &&
            !elementConversion.RequiresPlatformNilCheck &&
            (
                IsExactArraySpanAlternative(source, target) ||
                    Conversion.IsCovariantArrayUpcast(
                        source.StripReferenceNullability(deep: true),
                        target.StripReferenceNullability(deep: true)
                    ) ||
                    (
                        Conversion.IsReferenceLikeTarget(sourceElement.StripToBareShape()) &&
                            Conversion.IsReferenceLikeTarget(targetElement.StripToBareShape()) &&
                            Conversion.HasClrArgumentRuntimeRelation(sourceElement, targetElement)
                    )
            ) {
            return true
        }
        // An oblivious nested array can have the same CLI signature without an element conversion.
        return parameter != nil &&
            !ClrNullability.GetOpenParameterDefinition(parameter).ParameterType.ContainsGenericParameters &&
            Conversion.ContainsPlatformTypeInStructure(target) &&
            !Conversion.IsRejectedFixedArrayShapeMismatch(source, target) &&
            !ConversionClassifier.IsContainerNullabilityRejection(source, target) &&
            ConversionMetadataHelpers.SymbolMatchesReflectionType(source, parameter.ParameterType)
    }

    internal func CompareImplicitArraySpanTargets(left TypeSymbol, right TypeSymbol) int32 {
        let leftReadOnly = GetOpenDefinitionFullName(left) == "System.ReadOnlySpan`1"
        let rightReadOnly = GetOpenDefinitionFullName(right) == "System.ReadOnlySpan`1"
        let leftElement = GetElementType(left)
        let rightElement = GetElementType(right)
        if leftReadOnly != rightReadOnly &&
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(leftElement, rightElement) {
            return if leftReadOnly { -1 } else { 1 }
        }
        if leftReadOnly && rightReadOnly {
            let leftToRight = Conversion.ProvesNominalReference(leftElement, rightElement)
            let rightToLeft = Conversion.ProvesNominalReference(rightElement, leftElement)
            if leftToRight != rightToLeft {
                return if leftToRight { -1 } else { 1 }
            }
        }
        return 0
    }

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
        return if TryClassifyCollectionCarrier(stripped, out var kind) { kind } else { CarrierKind.Array }
    }

    /// Extracts the variadic ELEMENT type from a carrier type: the
    /// slice/array element, or the collection's single type argument.
    /// @param carrierType The variadic parameter's declared type.
    /// @returns The element type; (cref:TypeSymbol.Error) when the shape is unrecognized.
    internal func GetElementType(carrierType TypeSymbol) TypeSymbol {
        let stripped = StripReferenceNullability(carrierType)
        // Array symbols already know their element, even when their CLR type is synthetic.
        if stripped is not(SliceTypeSymbol or ArrayTypeSymbol or MetadataArrayTypeSymbol) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(carrierType, out var clr) &&
            TryGetCustomCollectionElement(carrierType, clr, out var reflectedElement) {
            return reflectedElement
        }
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

    /// Reads the iteration element through the carrier's annotated signature.
    internal func TryGetCustomCollectionElement(carrier TypeSymbol, clr Type, out element TypeSymbol) bool {
        element = TypeSymbol.Error
        if !HasCollectionBuilder(clr) &&
            (ClrOverloadResolution.TryGetKnownParamsElementClrType(clr, out _) || !TryGetAddCarrier(clr, out _)) {
            return false
        }
        try {
            if GetIterationCurrent(clr, out var enumerator) is not{} current || enumerator == nil {
                return false
            }
            if enumerator.DeclaringType is {} declaring &&
                declaring.IsInterface &&
                declaring.IsGenericType &&
                declaring.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IEnumerable`1" {
                // The interface signature retains nested type arguments and nullable flags.
                if MemberLookup.TryMapUniqueConstructedTypeArgumentsThroughHierarchy(
                    carrier,
                    declaring.GetGenericTypeDefinition(),
                    out var arguments,
                    out _
                ) &&
                    arguments.Length == 1 {
                    element = arguments[0]
                    return true
                }
            }
            let enumeratorType = MemberLookup.GetClrMethodReturnTypeSymbol(carrier, enumerator)
            let currentType = MemberLookup.GetClrPropertyTypeSymbol(enumeratorType, current)
            element = if currentType is ByRefTypeSymbol byRef { byRef.PointeeType } else { currentType }
            return true
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
    }

    private func TryGetSymbolicTypeArgument(
        carrier TypeSymbol,
        index int32,
        arity int32,
        out argument TypeSymbol
    ) bool {
        argument = TypeSymbol.Error
        if carrier.TryGetAnnotatedTypeArgument(index, out var annotated) {
            argument = annotated
            return true
        }
        let symbolic = carrier.ConstructedTypeArguments
        if symbolic.IsDefault || symbolic.Length != arity {
            return false
        }
        argument = symbolic[index]
        return true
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
        if HasCollectionBuilder(carrierClr) {
            return WrapCollectionBuilder(
                conversions,
                diagnostics,
                syntax,
                carrierClr,
                carrier,
                element,
                packedArray,
                functionLocalEscape
            )
        }
        // Issue #6625: a C#13 params collection may be any collection type with
        // an accessible parameterless constructor and an accessible `Add`; it is
        // built by construction plus one `Add` per element, in source order.
        if IsAddCollection(carrierClr) {
            return WrapAddCarrier(conversions, diagnostics, syntax, carrierClr, carrier, element, packedArray)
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

    /// Gets the expanded-call element of an Add-based params collection.
    internal func TryGetAddCarrier(carrier Type, out element Type?) bool {
        element = nil
        try {
            if carrier.IsArray ||
                carrier.IsInterface ||
                carrier.IsAbstract ||
                carrier.IsGenericTypeDefinition ||
                carrier.IsPointer ||
                carrier.IsByRef ||
                carrier.IsEnum ||
                !carrier.GetInterfaces().Any((iface Type) -> iface.FullName == "System.Collections.IEnumerable") {
                return false
            }
            element = GetIterationElementType(carrier)
            return element != nil
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
    }

    internal func GetIterationElementType(carrier Type) Type? {
        try {
            return GetIterationElementTypeCore(carrier)
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return nil
        }
    }

    private func GetIterationElementTypeCore(carrier Type) Type? {
        let current = GetIterationCurrent(carrier, out _)
        let item = current?.PropertyType
        return if item is {IsByRef: true} byRef { byRef.GetElementType() } else { item }
    }

    private func GetIterationCurrent(carrier Type, out enumerator MethodInfo?) PropertyInfo? {
        enumerator = nil
        for method in carrier.GetMethods(BindingFlags.Public | BindingFlags.Instance) {
            if method.Name == "GetEnumerator" && !method.IsGenericMethod && method.GetParameters().Length == 0 {
                if enumerator != nil {
                    return nil
                }
                enumerator = method
            }
        }
        if enumerator != nil {
            return GetEnumeratorCurrent(enumerator.ReturnType)
        }
        var generic Type? = nil
        var nonGeneric Type? = nil
        for iface in carrier.GetInterfaces() {
            let name = if iface.IsGenericType { iface.GetGenericTypeDefinition().FullName } else { iface.FullName }
            if name == "System.Collections.Generic.IEnumerable`1" {
                if generic != nil {
                    return nil
                }
                generic = iface
            } else if name == "System.Collections.IEnumerable" {
                nonGeneric = iface
            }
        }
        enumerator = (generic ?? nonGeneric)?.GetMethod("GetEnumerator", Type.EmptyTypes)
        return if enumerator != nil { GetEnumeratorCurrent(enumerator.ReturnType) } else { nil }
    }

    private func GetEnumeratorCurrent(enumerator Type) PropertyInfo? {
        // IEnumerator<T> inherits MoveNext from IEnumerator.
        let moveNext = enumerator.GetMethod("MoveNext", Type.EmptyTypes)
        if moveNext?.ReturnType.FullName != "System.Boolean" &&
            !enumerator.GetInterfaces().Any((iface Type) -> iface.FullName == "System.Collections.IEnumerator") {
            return nil
        }
        let current = enumerator.GetProperty("Current", BindingFlags.Public | BindingFlags.Instance)
        return if current?.GetMethod is {IsPublic: true} && current.GetIndexParameters().Length == 0 {
            current
        } else {
            nil
        }
    }

    // `C c = new(); c.Add(e0); …; c`: as in C#, the collection is created before
    // the first element is evaluated, and each element is evaluated and then added
    // in source order (#6879 review).
    private func WrapAddCarrier(
        conversions ConversionClassifier,
        diagnostics DiagnosticBag,
        syntax SyntaxNode?,
        carrierClr Type,
        carrier TypeSymbol,
        element TypeSymbol,
        packedArray BoundExpression
    ) BoundExpression {
        try {
            if packedArray is BoundArrayCreationExpression packed &&
                !packed.Elements.IsDefault &&
                TryGetAddCarrier(carrierClr, out var addElementClr) &&
                addElementClr != nil &&
                BindAddCarrier(conversions, diagnostics, syntax, carrierClr, carrier, element, addElementClr, packed) is
            {} result {
                return result
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            // Reject incomplete metadata instead of emitting an invalid call.
        }
        diagnostics.ReportVariadicCarrierElementNotConstructible(
            syntax?.Location ?? default(TextLocation),
            carrier,
            element
        )
        return BoundErrorExpression(syntax)
    }

    private func BindAddCarrier(
        conversions ConversionClassifier,
        diagnostics DiagnosticBag,
        syntax SyntaxNode?,
        carrierClr Type,
        carrier TypeSymbol,
        element TypeSymbol,
        elementClr Type,
        packed BoundArrayCreationExpression
    ) BoundExpression? {
        using let _ = CallCandidateRecorder.Enter(record: false)
        let constructors = carrierClr
            .GetConstructors(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)
            .Where((ctor ConstructorInfo) -> conversions.IsAccessibleBuilder(ctor))
            .ToArray()
        let ctorResult = ClrOverloadResolution.Resolve[ConstructorInfo](constructors, Array.Empty[Type?]())
        let constructor = ctorResult.Best
        if (ctorResult.IsExpanded && constructor?.GetParameters()[^1].ParameterType.IsArray != true) ||
            ctorResult.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous ||
            (constructor == nil && !carrierClr.IsValueType) ||
            !RequiredMembersMetadata.TryGetMissing(
                carrierClr,
                constructor,
                ImmutableArray[MemberInfo].Empty,
                out var required,
                out _
            ) ||
            !required.IsDefaultOrEmpty {
            return nil
        }
        let creation BoundExpression = if constructor == nil {
            BoundDefaultExpression(syntax, carrier)
        } else {
            let location = syntax?.Location ?? default(TextLocation)
            let parameters = constructor.GetParameters()
            let callerInfo = CallerInfo.ForPositionalClrCall(location, conversions.CurrentFunction, parameters, nil, 0)
            let ctorArgs = ImmutableArray.CreateBuilder[BoundExpression]()
            for parameter in parameters {
                ctorArgs.Add(
                    ConversionClassifier.CreateOptionalDefaultArgument(
                        parameter,
                        parameterType: MemberLookup.GetClrMethodParameterTypeSymbol(
                            carrier,
                            constructor,
                            parameter.Position
                        ),
                        callerInfo: callerInfo
                    )
                )
            }
            BoundClrConstructorCallExpression(syntax, carrierClr, constructor, ctorArgs.ToImmutable(), carrier)
        }
        let temp = LocalVariableSymbol(conversions.NextSyntheticLocalName("paramsCarrier"), isReadOnly: false, carrier)
        let candidates = carrierClr
            .GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)
            .Where((method MethodInfo) -> method.Name == "Add" && conversions.IsAccessibleBuilder(method))
            .ToArray()
        let statements = ImmutableArray.CreateBuilder[BoundStatement](packed.Elements.Length + 1)
        let values = ImmutableArray.CreateBuilder[BoundExpression](packed.Elements.Length)
        statements.Add(BoundVariableDeclaration(syntax, temp, creation))
        for value in packed.Elements {
            if value is BoundErrorExpression {
                return value
            }
            let valueType = value.Type
            let valueClr = if StatementBinder.IsNilLiteral(value) {
                default(Type?)
            } else if value.Syntax is DefaultExpressionSyntax{TypeClause: nil} {
                ClrOverloadResolution.DefaultLiteralArgumentType
            } else {
                CallBindingHandleQueries.GetEffectiveReflectionTypeOrNull(valueType, conversions.References) ??
                    elementClr
            }
            let boundArguments = ImmutableArray.Create(value)
            let symbolicArguments = ImmutableArray.Create[TypeSymbol?](valueType)
            let recover = (method MethodInfo, expanded bool) -> ImmutableArray.Create(
                MemberLookup.InferSymbolicMethodTypeArguments(method, symbolicArguments, expanded)
            )
            let projectedClr = if valueClr == nil || ClrOverloadResolution.IsResolutionSentinel(valueClr) {
                valueClr
            } else {
                conversions.References?.MapClrTypeToReferences(valueClr) ?? valueClr
            }
            let selected = ClrOverloadResolution.Resolve[MethodInfo](
                candidates,
                []Type? {projectedClr},
                projectTypeArgument: conversions.References?.MapClrTypeToReferences,
                interpolatedStringArgs: []bool{GetInterpolationSyntax(value) != nil},
                recoverTypeArgSymbols: recover,
                constantNarrowingArgumentCheck: ExpressionBinder.MakeConstantNarrowingArgumentCheck(boundArguments),
                symbolicArgumentConversionClassifier: ExpressionBinder.MakeSymbolicArgumentConversionClassifier(
                    boundArguments,
                    nativeConversions: conversions,
                    receiverType: carrier
                ),
                symbolicParameterType: (method MethodBase, index int32, expanded bool) ->
                MemberLookup.GetClrMethodParameterTypeSymbol(carrier, method, index),
                preferDerivedDeclaringType: true
            )
            let add = selected.Best
            let location = value.Syntax?.Location ?? syntax?.Location ?? default(TextLocation)
            if add == nil || (selected.IsExpanded && !add.GetParameters()[^1].ParameterType.IsArray) {
                if selected.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                    diagnostics.ReportAmbiguousOverloadResolution(location, "Add")
                } else {
                    diagnostics.ReportNoApplicableOverload(location, "Add")
                }
                return BoundErrorExpression(syntax)
            }
            let parameters = add.GetParameters()
            var addTypeArguments = default(ImmutableArray[TypeSymbol?])
            if add.IsGenericMethod {
                addTypeArguments = recover(add.GetGenericMethodDefinition(), selected.IsExpanded)
            }
            let target = MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                carrier,
                add,
                0,
                addTypeArguments
            ) ??
                ClrNullability.GetParameterTypeSymbol(parameters[0])
            if parameters[0].ParameterType.IsByRef {
                return nil
            }
            let converted = if selected.IsExpanded && parameters.Length == 1 {
                let innerElement = GetElementType(target)
                if innerElement == TypeSymbol.Error {
                    return nil
                }
                let convertedElement = conversions.BindCarrierAddValue(location, value, parameters[0], innerElement)
                PackParamsElements(value.Syntax, innerElement, ImmutableArray.Create(convertedElement))
            } else {
                conversions.BindCarrierAddValue(location, value, parameters[0], target)
            }
            values.Add(converted)
            let arguments = ImmutableArray.CreateBuilder[BoundExpression](parameters.Length)
            arguments.Add(converted)
            let callerInfo = CallerInfo.ForPositionalClrCall(
                location,
                conversions.CurrentFunction,
                parameters,
                (index int32) -> value.Syntax as ExpressionSyntax,
                1
            )
            for var i = 1; i < parameters.Length; i++ {
                arguments.Add(
                    ConversionClassifier.CreateOptionalDefaultArgument(
                        parameters[i],
                        add,
                        carrier,
                        addTypeArguments,
                        callerInfo: callerInfo
                    )
                )
            }
            statements.Add(
                BoundExpressionStatement(
                    syntax,
                    BoundImportedInstanceCallExpression(
                        syntax,
                        BoundVariableExpression(syntax, temp),
                        add,
                        MemberLookup.GetClrMethodReturnTypeSymbol(carrier, add, addTypeArguments),
                        arguments.MoveToImmutable(),
                        typeArgumentSymbols: addTypeArguments
                    )
                )
            )
        }
        let elements = BoundArrayCreationExpression(packed.Syntax, packed.ContainerType, values.MoveToImmutable())
        let result = BoundBlockExpression(syntax, statements.MoveToImmutable(), BoundVariableExpression(syntax, temp))
        result.ParamsAddCarrierElements = elements
        return result
    }

    internal func IsAddCollection(type Type) bool ->
    !HasCollectionBuilder(type) &&
        !ClrOverloadResolution.TryGetKnownParamsElementClrType(type, out _) &&
        TryGetAddCarrier(type, out _)

    internal func KeepOriginalAddElement(
        carrier Type,
        original BoundExpression,
        converted BoundExpression
    ) BoundExpression {
        // The element conversion checks call applicability. Add overloads use the
        // original expression, not the converted value.
        if original is not BoundErrorExpression && converted is not BoundErrorExpression && IsAddCollection(carrier) {
            if original.ImplicitConversionOperand is {} operand && GetInterpolationSyntax(operand) != nil {
                return operand
            }
            return original
        }
        return converted
    }

    internal func GetInterpolationSyntax(value BoundExpression) InterpolatedStringExpressionSyntax? {
        var syntax = value.Syntax
        while syntax is ParenthesizedExpressionSyntax parenthesized {
            syntax = parenthesized.Expression
        }
        return syntax as InterpolatedStringExpressionSyntax
    }

    internal func PackParamsElements(
        syntax SyntaxNode?,
        element TypeSymbol,
        values ImmutableArray[BoundExpression]
    ) BoundArrayCreationExpression -> BoundArrayCreationExpression(syntax, SliceTypeSymbol.Get(element), values)

    internal func HasCollectionBuilder(carrier Type) bool {
        try {
            return GetCollectionBuilderAttribute(carrier) != nil
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
    }

    private func GetCollectionBuilderAttribute(carrier Type) CustomAttributeData? {
        for attribute in carrier.GetCustomAttributesData() {
            if attribute.AttributeType.FullName == "System.Runtime.CompilerServices.CollectionBuilderAttribute" {
                return attribute
            }
        }
        return nil
    }

    private func FindCollectionBuilder(carrier Type, element Type, conversions ConversionClassifier) MethodInfo? {
        if GetCollectionBuilderAttribute(carrier) is not{} attribute ||
            attribute.ConstructorArguments.Count != 2 ||
            attribute.ConstructorArguments[0].Value is not Type builderType ||
            attribute.ConstructorArguments[1].Value is not string methodName ||
            builderType.IsGenericType ||
            builderType.IsInterface {
            return nil
        }
        let arguments = carrier.GetGenericArguments()
        let openCarrier = if carrier.IsGenericType { carrier.GetGenericTypeDefinition() } else { carrier }
        let openArguments = openCarrier.GetGenericArguments()
        let openElement = GetIterationElementType(openCarrier)
        if openElement == nil {
            return nil
        }
        var match MethodInfo? = nil
        for method in builderType.GetMethods(
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
        ) {
            if method.Name != methodName ||
                method.GetGenericArguments().Length != arguments.Length ||
                !conversions.IsAccessibleBuilder(method) {
                continue
            }
            var closed MethodInfo
            var openParameters []ParameterInfo
            try {
                closed = if method.IsGenericMethodDefinition { method.MakeGenericMethod(arguments) } else { method }
                openParameters = if method.IsGenericMethodDefinition {
                    method.MakeGenericMethod(openArguments).GetParameters()
                } else {
                    closed.GetParameters()
                }
            } catch (ex Exception) when ex is ArgumentException || ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                continue
            }
            let parameters = closed.GetParameters()
            if parameters.Length != 1 ||
                !parameters[0].ParameterType.IsGenericType ||
                parameters[0].ParameterType.GetGenericTypeDefinition().FullName != "System.ReadOnlySpan`1" ||
                !ClrTypeUtilities.AreSame(parameters[0].ParameterType.GetGenericArguments()[0], element) ||
                !ClrTypeUtilities.AreSame(openParameters[0].ParameterType.GetGenericArguments()[0], openElement) ||
                closed.ReturnType.IsByRef ||
                ClrOverloadResolution.ClassifyStandardImplicit(carrier, closed.ReturnType) is not(
                    ClrOverloadResolution.ImplicitConversionKind.Identity or
                        ClrOverloadResolution.ImplicitConversionKind.Reference or
                        ClrOverloadResolution.ImplicitConversionKind.Boxing
                ) {
                continue
            }
            if match != nil {
                return nil
            }
            match = closed
        }
        return match
    }

    internal func WrapCollectionBuilder(
        conversions ConversionClassifier,
        diagnostics DiagnosticBag,
        syntax SyntaxNode?,
        carrierClr Type,
        carrier TypeSymbol,
        element TypeSymbol,
        packedArray BoundExpression,
        functionLocalEscape bool
    ) BoundExpression {
        try {
            if GetIterationElementType(carrierClr) is {} elementClr &&
                FindCollectionBuilder(carrierClr, elementClr, conversions) is {} builder &&
                BindCollectionBuilderCall(
                    conversions,
                    diagnostics,
                    syntax,
                    carrierClr,
                    carrier,
                    element,
                    packedArray,
                    functionLocalEscape,
                    builder
                ) is {} call {
                return call
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            // Reject incomplete metadata instead of emitting an invalid call.
        }
        diagnostics.ReportVariadicCarrierElementNotConstructible(
            syntax?.Location ?? default(TextLocation),
            carrier,
            element
        )
        return BoundErrorExpression(syntax)
    }

    private func BindCollectionBuilderCall(
        conversions ConversionClassifier,
        diagnostics DiagnosticBag,
        syntax SyntaxNode?,
        carrierClr Type,
        carrier TypeSymbol,
        element TypeSymbol,
        packedArray BoundExpression,
        functionLocalEscape bool,
        builder MethodInfo
    ) BoundExpression? {
        let arity = builder.GetGenericArguments().Length
        let arguments = ImmutableArray.CreateBuilder[TypeSymbol?](arity)
        let clrArguments = carrierClr.GetGenericArguments()
        for var i = 0; i < arity; i++ {
            arguments.Add(
                if TryGetSymbolicTypeArgument(carrier, i, arity, out var argument) {
                    argument
                } else {
                    TypeSymbol.FromClrTypeWithoutNullability(clrArguments[i], NullabilityFreeReason.TypeStructure)
                }
            )
        }
        let typeArguments = arguments.MoveToImmutable()
        if arity > 0 &&
            !ClrOverloadResolution.SatisfiesMethodConstraintsWithReceiver(
                nil,
                default(ImmutableArray[TypeSymbol]),
                builder,
                typeArguments,
                conversions.References
            ) {
            return nil
        }
        let spanClr = builder.GetParameters()[0].ParameterType
        let owner = ImportedClassSymbol(builder.DeclaringType!!, declaration: nil)
        let ownerType = ImportedTypeSymbol.GetWithoutNullability(
            owner.ClassType,
            NullabilityFreeReason.ResolvedTypeName
        )
        let spanParameter = MemberLookup.GetClrMethodParameterTypeSymbol(ownerType, builder, 0, typeArguments)
        let spanElements = spanParameter.GetElementPositions()
        // Erased type arguments can make a different signature look like a match.
        if spanElements.Length != 1 ||
            !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(spanElements[0], element) {
            return nil
        }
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
        let actualReturnType = MemberLookup.GetClrMethodReturnTypeSymbol(ownerType, builder, typeArguments)
        let returnType = if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(actualReturnType, carrier) {
            carrier
        } else {
            let conversion = Conversion.Classify(actualReturnType, carrier)
            if !conversion.IsImplicit || ClrTypeUtilities.AreSame(builder.ReturnType, carrierClr) {
                return nil
            }
            actualReturnType
        }
        let function = ImportedFunctionSymbol(
            builder.Name,
            owner,
            builder,
            declaration: nil,
            returnTypeOverride: returnType
        )
        let result = BoundImportedCallExpression(
            syntax,
            function,
            ImmutableArray.Create(span),
            typeArgumentSymbols: typeArguments
        )
        return conversions.BindConversion(syntax?.Location ?? default(TextLocation), result, carrier)
    }

    /// Replaces the source arguments after named-argument evaluation is ordered.
    internal func ReplaceAddCarrierElements(
        carrier BoundBlockExpression,
        elements BoundArrayCreationExpression
    ) BoundBlockExpression {
        let statements = ImmutableArray.CreateBuilder[BoundStatement](carrier.Statements.Length)
        statements.Add(carrier.Statements[0])
        for var i = 1; i < carrier.Statements.Length; i++ {
            let statement = cast[BoundExpressionStatement](carrier.Statements[i])
            let call = cast[BoundImportedInstanceCallExpression](statement.Expression)
            statements.Add(
                BoundExpressionStatement(
                    statement.Syntax,
                    BoundImportedInstanceCallExpression(
                        call.Syntax,
                        call.Receiver,
                        call.Method,
                        call.Type,
                        call.Arguments.SetItem(0, elements.Elements[i - 1]),
                        typeArgumentSymbols: call.TypeArgumentSymbols
                    )
                )
            )
        }
        let result = BoundBlockExpression(carrier.Syntax, statements.MoveToImmutable(), carrier.Expression)
        result.ParamsAddCarrierElements = elements
        return result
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
