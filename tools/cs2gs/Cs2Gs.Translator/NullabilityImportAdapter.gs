// <copyright file="NullabilityImportAdapter.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import System.Collections.Immutable

/// ADR-0193 Phase 5: the single choke point in `Cs2Gs.Translator` for Roslyn
/// `NullableAnnotation` reads and `NullabilityImportRule` decisions.
///
/// No member exposes raw `ClrNullabilityState` or `NullableAnnotation` outside
/// this class. Spelling operations delegate to (cref:NullabilityImportRule);
/// semantic predicates and Roslyn symbol builders share the same classifier.
internal shared class NullabilityImportAdapter {
    // ------------------------------------------------------------------
    // Spelling operations (ADR-0193 §1 & Phase 5)
    // ------------------------------------------------------------------

    /// Applies (cref:NullabilityImportRule) for a declared Roslyn type position
    /// onto its mapped (cref:GTypeReference).
    /// @param reference The mapped G# type reference.
    /// @param declared The Roslyn declared type symbol.
    /// @returns The type reference with the rule's nullability decision applied.
    @NullabilityImportAdapterMember("Routes declared Roslyn type spelling through NullabilityImportRule")
    internal func ApplyToDeclaration(reference GTypeReference, declared ITypeSymbol) GTypeReference {
        let state = Classify(declared.NullableAnnotation)
        let kind = ClassifyArgument(declared)
        let decision = if declared is ITypeParameterSymbol && kind == TypeArgumentKind.Unknown {
            // ADR-0224: unconstrained source `T?` lowers to bare `T` in G#.
            NullabilityImportRule.DecideOpenSlot(state, kind)
        } else {
            NullabilityImportRule.DecideConcrete(state, kind)
        }
        return ApplyDecision(reference, decision)
    }

    /// Applies (cref:NullabilityImportRule.DecideOpenSlot) for a substituted
    /// type argument onto its mapped (cref:GTypeReference).
    /// @param argument The mapped G# type reference for the substituted argument.
    /// @param slot The open type-parameter slot carrying the declaration's nullability.
    /// @param declared The substituted argument's Roslyn type symbol.
    /// @returns The type reference with the open-slot decision applied.
    @NullabilityImportAdapterMember(
        "Routes open-slot type-argument spelling through NullabilityImportRule.DecideOpenSlot"
    )
    internal func ApplyToOpenSlot(
        argument GTypeReference,
        slot ITypeParameterSymbol,
        declared ITypeSymbol
    ) GTypeReference {
        let state = Classify(slot.NullableAnnotation)
        let kind = ClassifyArgument(declared)
        let decision = NullabilityImportRule.DecideOpenSlot(state, kind)
        return ApplyDecision(argument, decision)
    }

    // ------------------------------------------------------------------
    // Semantic predicates on ITypeSymbol
    // ------------------------------------------------------------------

    /// Reports whether [`type`](paramref) has an oblivious declared nullability state.
    @NullabilityImportAdapterMember("Classifies ITypeSymbol.NullableAnnotation as oblivious")
    internal func IsDeclaredOblivious(type ITypeSymbol?) bool -> type != nil &&
        Classify(type.NullableAnnotation) == ClrNullabilityState.Oblivious

    /// Reports whether [`type`](paramref) has an annotated nullable declaration state.
    @NullabilityImportAdapterMember("Classifies ITypeSymbol.NullableAnnotation as annotated nullable")
    internal func IsDeclaredNullable(type ITypeSymbol?) bool -> type != nil &&
        Classify(type.NullableAnnotation) == ClrNullabilityState.Annotated

    /// Reports whether [`type`](paramref) has a non-null declared nullability state.
    @NullabilityImportAdapterMember("Classifies ITypeSymbol.NullableAnnotation as not-annotated non-null")
    internal func IsDeclaredNonNull(type ITypeSymbol?) bool -> type != nil &&
        Classify(type.NullableAnnotation) == ClrNullabilityState.NotAnnotated

    /// Reports whether an open imported type-parameter position becomes a platform type.
    @NullabilityImportAdapterMember("Decides open type-parameter import nullability through NullabilityImportRule")
    internal func IsPlatformImportedTypeParameter(type ITypeSymbol?) bool {
        if type is not ITypeParameterSymbol {
            return false
        }
        return NullabilityImportRule.DecideConcrete(
            Classify(type.NullableAnnotation),
            TypeArgumentKind.Unknown
        ) == ImportedReferenceNullability.Platform
    }

    /// Reports whether two type symbols carry the same classified declared nullability.
    @NullabilityImportAdapterMember("Compares two ITypeSymbol declared nullability states via Classify")
    internal func HasSameDeclaredNullability(left ITypeSymbol?, right ITypeSymbol?) bool -> left != nil &&
        right != nil &&
        Classify(left.NullableAnnotation) == Classify(right.NullableAnnotation)

    // ------------------------------------------------------------------
    // Semantic predicates on IArrayTypeSymbol
    // ------------------------------------------------------------------

    /// Reports whether [`arrayType`](paramref) has an oblivious element nullability state.
    @NullabilityImportAdapterMember("Classifies IArrayTypeSymbol.ElementNullableAnnotation as oblivious")
    internal func IsElementDeclaredOblivious(arrayType IArrayTypeSymbol?) bool -> arrayType != nil &&
        Classify(arrayType.ElementNullableAnnotation) == ClrNullabilityState.Oblivious

    /// Reports whether [`arrayType`](paramref) has an annotated nullable element state.
    @NullabilityImportAdapterMember("Classifies IArrayTypeSymbol.ElementNullableAnnotation as annotated nullable")
    internal func IsElementDeclaredNullable(arrayType IArrayTypeSymbol?) bool -> arrayType != nil &&
        Classify(arrayType.ElementNullableAnnotation) == ClrNullabilityState.Annotated

    /// Reports whether [`arrayType`](paramref) has a non-null element nullability state.
    @NullabilityImportAdapterMember("Classifies IArrayTypeSymbol.ElementNullableAnnotation as not-annotated non-null")
    internal func IsElementDeclaredNonNull(arrayType IArrayTypeSymbol?) bool -> arrayType != nil &&
        Classify(arrayType.ElementNullableAnnotation) == ClrNullabilityState.NotAnnotated

    // ------------------------------------------------------------------
    // Semantic predicates on TypeInfo (flow state & flow annotation)
    // ------------------------------------------------------------------

    /// Reports whether [`typeInfo`](paramref)'s flow nullability annotation is annotated nullable.
    @NullabilityImportAdapterMember("Classifies TypeInfo.Nullability.Annotation as annotated nullable")
    internal func IsFlowNullable(typeInfo TypeInfo) bool -> Classify(
        typeInfo.Nullability.Annotation
    ) == ClrNullabilityState.Annotated

    /// Reports whether [`typeInfo`](paramref)'s flow state proves the value is not null.
    @NullabilityImportAdapterMember("Reads TypeInfo.Nullability.FlowState for NotNull flow proof")
    internal func IsFlowNonNull(typeInfo TypeInfo) bool -> typeInfo.Nullability.FlowState == NullableFlowState.NotNull

    /// Reports whether [`typeInfo`](paramref)'s flow state indicates the value may be null.
    @NullabilityImportAdapterMember("Reads TypeInfo.Nullability.FlowState for MaybeNull flow state")
    internal func IsFlowMaybeNull(typeInfo TypeInfo) bool -> typeInfo
        .Nullability
        .FlowState == NullableFlowState.MaybeNull

    /// Reports whether [`typeInfo`](paramref) carries any Roslyn nullable flow state.
    @NullabilityImportAdapterMember("Reads TypeInfo.Nullability.FlowState presence")
    internal func HasFlowState(typeInfo TypeInfo) bool -> typeInfo.Nullability.FlowState != NullableFlowState.None

    // ------------------------------------------------------------------
    // Semantic predicates on symbol, generic, and constraint metadata
    // ------------------------------------------------------------------

    /// Reports whether a local symbol's inferred annotation is annotated nullable.
    @NullabilityImportAdapterMember("Classifies ILocalSymbol.NullableAnnotation as annotated nullable")
    internal func IsLocalDeclaredNullable(local ILocalSymbol?) bool -> local != nil &&
        Classify(local.NullableAnnotation) == ClrNullabilityState.Annotated

    /// Reports whether a parameter symbol's declared annotation is annotated nullable.
    @NullabilityImportAdapterMember("Classifies IParameterSymbol.NullableAnnotation as annotated nullable")
    internal func IsParameterDeclaredNullable(parameter IParameterSymbol?) bool -> parameter != nil &&
        Classify(parameter.NullableAnnotation) == ClrNullabilityState.Annotated

    /// Reports whether the type argument at [`index`](paramref) on [`method`](paramref) is annotated nullable.
    @NullabilityImportAdapterMember(
        "Classifies IMethodSymbol.TypeArgumentNullableAnnotations entry as annotated nullable"
    )
    internal func IsMethodTypeArgumentDeclaredNullable(method IMethodSymbol, index int32) bool -> index >= 0 &&
        index < method.TypeArgumentNullableAnnotations.Length &&
        Classify(method.TypeArgumentNullableAnnotations[index]) == ClrNullabilityState.Annotated

    /// Reports whether the constraint type at [`index`](paramref) on [`typeParameter`](paramref) is annotated nullable.
    @NullabilityImportAdapterMember(
        "Classifies ITypeParameterSymbol.ConstraintNullableAnnotations entry as annotated nullable"
    )
    internal func IsConstraintTypeDeclaredNullable(
        typeParameter ITypeParameterSymbol,
        index int32
    ) bool -> index >= 0 &&
        index < typeParameter.ConstraintNullableAnnotations.Length &&
        Classify(typeParameter.ConstraintNullableAnnotations[index]) == ClrNullabilityState.Annotated

    /// Reports whether a `class?` reference-type constraint is annotated nullable.
    @NullabilityImportAdapterMember(
        "Classifies ITypeParameterSymbol.ReferenceTypeConstraintNullableAnnotation as annotated nullable"
    )
    internal func IsReferenceTypeConstraintDeclaredNullable(typeParameter ITypeParameterSymbol) bool -> Classify(
        typeParameter.ReferenceTypeConstraintNullableAnnotation
    ) == ClrNullabilityState.Annotated

    /// Reports whether a `class` reference-type constraint is explicitly non-null.
    @NullabilityImportAdapterMember(
        "Classifies ITypeParameterSymbol.ReferenceTypeConstraintNullableAnnotation as not-annotated non-null"
    )
    internal func IsReferenceTypeConstraintDeclaredNonNull(typeParameter ITypeParameterSymbol) bool -> Classify(
        typeParameter.ReferenceTypeConstraintNullableAnnotation
    ) == ClrNullabilityState.NotAnnotated

    // ------------------------------------------------------------------
    // Roslyn symbol annotation transformers & builders
    // ------------------------------------------------------------------

    /// Returns [`type`](paramref) with an annotated nullable Roslyn annotation.
    @NullabilityImportAdapterMember("Stamps NullableAnnotation.Annotated onto a Roslyn ITypeSymbol")
    internal func WithDeclaredNullable(type ITypeSymbol) ITypeSymbol -> type.WithNullableAnnotation(
        NullableAnnotation.Annotated
    )

    /// Returns [`type`](paramref) with a non-null Roslyn annotation.
    @NullabilityImportAdapterMember("Stamps NullableAnnotation.NotAnnotated onto a Roslyn ITypeSymbol")
    internal func WithDeclaredNonNull(type ITypeSymbol) ITypeSymbol -> type.WithNullableAnnotation(
        NullableAnnotation.NotAnnotated
    )

    /// Returns [`type`](paramref) with an oblivious Roslyn annotation.
    @NullabilityImportAdapterMember("Stamps NullableAnnotation.None onto a Roslyn ITypeSymbol")
    internal func WithDeclaredOblivious(type ITypeSymbol) ITypeSymbol -> type.WithNullableAnnotation(
        NullableAnnotation.None
    )

    /// Copies the top-level Roslyn nullability annotation from [`source`](paramref) onto [`target`](paramref).
    @NullabilityImportAdapterMember("Copies top-level NullableAnnotation between Roslyn ITypeSymbols")
    internal func WithAnnotationFrom(
        target ITypeSymbol,
        source ITypeSymbol
    ) ITypeSymbol -> target.WithNullableAnnotation(source.NullableAnnotation)

    /// Resolves a method's type argument at [`index`](paramref) with its effective Roslyn annotation.
    @NullabilityImportAdapterMember("Combines method type-argument slot and symbol NullableAnnotation")
    internal func GetEffectiveMethodTypeArgument(method IMethodSymbol, index int32) ITypeSymbol {
        let argument = method.TypeArguments[index]
        let slotAnnotation = method.TypeArgumentNullableAnnotations[index]
        let annotation = if slotAnnotation == NullableAnnotation.Annotated ||
            argument.NullableAnnotation == NullableAnnotation.Annotated {
            NullableAnnotation.Annotated
        } else {
            slotAnnotation
        }
        return argument.WithNullableAnnotation(annotation)
    }

    /// Resolves a named type's type argument at [`index`](paramref) with its effective Roslyn annotation.
    @NullabilityImportAdapterMember("Combines named-type type-argument slot and symbol NullableAnnotation")
    internal func GetEffectiveTypeArgument(type INamedTypeSymbol, index int32) ITypeSymbol {
        let argument = type.TypeArguments[index]
        let slotAnnotation = type.TypeArgumentNullableAnnotations[index]
        let annotation = if slotAnnotation == NullableAnnotation.Annotated ||
            argument.NullableAnnotation == NullableAnnotation.Annotated {
            NullableAnnotation.Annotated
        } else {
            slotAnnotation
        }
        return argument.WithNullableAnnotation(annotation)
    }

    /// Resolves a tuple element at [`index`](paramref) with its effective Roslyn annotation.
    @NullabilityImportAdapterMember("Combines tuple element field and type NullableAnnotation")
    internal func GetEffectiveTupleElementType(tuple INamedTypeSymbol, index int32) ITypeSymbol {
        let element = tuple.TupleElements[index]
        let elementType = TranslationContext.GetRawCSharpFieldType(element, RawRoslynTypeReason.SyntaxDispatch)
        let annotation = if element.NullableAnnotation == NullableAnnotation.Annotated ||
            elementType.NullableAnnotation == NullableAnnotation.Annotated {
            NullableAnnotation.Annotated
        } else {
            element.NullableAnnotation
        }
        return elementType.WithNullableAnnotation(annotation)
    }

    /// Creates a Roslyn array type symbol preserving [`elementType`](paramref)'s own nullability annotation.
    @NullabilityImportAdapterMember("Constructs Roslyn array type symbol carrying element NullableAnnotation")
    internal func CreateArrayTypeSymbol(
        compilation Compilation,
        elementType ITypeSymbol,
        rank int32
    ) IArrayTypeSymbol -> compilation.CreateArrayTypeSymbol(elementType, rank, elementType.NullableAnnotation)

    /// Creates a Roslyn array type symbol with an annotated nullable element annotation.
    @NullabilityImportAdapterMember("Constructs Roslyn array type symbol with NullableAnnotation.Annotated element")
    internal func CreateArrayTypeSymbolWithNullableElement(
        compilation Compilation,
        elementType ITypeSymbol,
        rank int32
    ) IArrayTypeSymbol -> compilation.CreateArrayTypeSymbol(elementType, rank, NullableAnnotation.Annotated)

    /// Creates a Roslyn array type symbol copying element nullability from [`source`](paramref).
    @NullabilityImportAdapterMember("Constructs Roslyn array type symbol copying ElementNullableAnnotation")
    internal func CreateArrayTypeSymbolPreservingElementNullability(
        compilation Compilation,
        elementType ITypeSymbol,
        source IArrayTypeSymbol
    ) IArrayTypeSymbol -> compilation.CreateArrayTypeSymbol(elementType, source.Rank, source.ElementNullableAnnotation)

    /// Constructs a named type symbol copying each type argument's own declared annotation.
    @NullabilityImportAdapterMember("Constructs Roslyn named type carrying type-argument NullableAnnotation values")
    internal func ConstructWithArgumentNullability(
        definition INamedTypeSymbol,
        typeArguments ImmutableArray[ITypeSymbol]
    ) INamedTypeSymbol {
        let annotations = ImmutableArray.CreateBuilder[NullableAnnotation](typeArguments.Length)
        for var i = 0; i < typeArguments.Length; i++ {
            annotations.Add(typeArguments[i].NullableAnnotation)
        }
        return definition.Construct(typeArguments, annotations.ToImmutable())
    }

    /// Constructs a generic method symbol copying each type argument's own declared annotation.
    @NullabilityImportAdapterMember("Constructs Roslyn method carrying type-argument NullableAnnotation values")
    internal func ConstructMethodWithArgumentNullability(
        definition IMethodSymbol,
        typeArguments ImmutableArray[ITypeSymbol]
    ) IMethodSymbol {
        let annotations = ImmutableArray.CreateBuilder[NullableAnnotation](typeArguments.Length)
        for var i = 0; i < typeArguments.Length; i++ {
            annotations.Add(typeArguments[i].NullableAnnotation)
        }
        return definition.Construct(typeArguments, annotations.ToImmutable())
    }

    /// Constructs a named type symbol copying [`source`](paramref)'s type-argument annotations.
    @NullabilityImportAdapterMember("Constructs Roslyn named type copying TypeArgumentNullableAnnotations")
    internal func ConstructPreservingTypeArgumentNullability(
        definition INamedTypeSymbol,
        typeArguments ImmutableArray[ITypeSymbol],
        source INamedTypeSymbol
    ) INamedTypeSymbol -> definition.Construct(typeArguments, source.TypeArgumentNullableAnnotations)

    /// Creates a Roslyn tuple type symbol carrying each element type's declared annotation.
    @NullabilityImportAdapterMember("Constructs Roslyn tuple type carrying element NullableAnnotation values")
    internal func CreateTupleTypeSymbol(
        compilation Compilation,
        elementTypes ImmutableArray[ITypeSymbol],
        elementNames ImmutableArray[string?]
    ) INamedTypeSymbol {
        let annotations = ImmutableArray.CreateBuilder[NullableAnnotation](elementTypes.Length)
        for var i = 0; i < elementTypes.Length; i++ {
            annotations.Add(elementTypes[i].NullableAnnotation)
        }
        return compilation.CreateTupleTypeSymbol(
            elementTypes,
            elementNames,
            default(ImmutableArray[Location?]),
            annotations.ToImmutable()
        )
    }

    /// Formats [`type`](paramref)'s declared nullability for diagnostic telemetry output.
    @NullabilityImportAdapterMember("Formats ITypeSymbol.NullableAnnotation for bridge telemetry")
    internal func FormatDeclaredNullability(type ITypeSymbol) string -> type.NullableAnnotation.ToString()

    // ------------------------------------------------------------------
    // Private classification & decision application
    // ------------------------------------------------------------------

    @NullabilityImportAdapterMember("Maps Roslyn NullableAnnotation onto ClrNullabilityState")
    private func Classify(annotation NullableAnnotation) ClrNullabilityState -> switch annotation {
        case NullableAnnotation.NotAnnotated: ClrNullabilityState.NotAnnotated
        case NullableAnnotation.Annotated: ClrNullabilityState.Annotated
        default: ClrNullabilityState.Oblivious
    }

    private func ClassifyArgument(type ITypeSymbol) TypeArgumentKind {
        if type is ITypeParameterSymbol typeParameter {
            if typeParameter.HasValueTypeConstraint || typeParameter.HasUnmanagedTypeConstraint {
                return TypeArgumentKind.Value
            }
            return if CSharpTypeMapper.HasProvenSourceNullableKind(typeParameter) {
                TypeArgumentKind.Reference
            } else {
                TypeArgumentKind.Unknown
            }
        }
        return if type.IsReferenceType {
            TypeArgumentKind.Reference
        } else {
            TypeArgumentKind.Value
        }
    }

    private func ApplyDecision(
        reference GTypeReference,
        decision ImportedReferenceNullability
    ) GTypeReference -> switch decision {
        case ImportedReferenceNullability.Unchanged: reference
        case ImportedReferenceNullability.Nullable: CSharpTypeMapper.WithNullable(reference, true)!!
        case ImportedReferenceNullability.NotNull: CSharpTypeMapper.WithNullable(reference, false)!!
        case ImportedReferenceNullability.Platform: CSharpTypeMapper.WithNullable(reference, false)!!
        default: reference
    }
}
