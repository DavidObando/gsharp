// <copyright file="CSharpToGSharpTranslator.EffectiveTypes.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Cs2Gs.Translator.Analyzers
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor {
        internal prop EffectiveTypes EffectiveTypeResolver -> this.effectiveTypes

        prop State DocumentTranslationState -> this.state

        prop Context TranslationContext -> this.context

        prop TypeMapper CSharpTypeMapper -> this.typeMapper

        @EffectiveTypeFunnel("Computes canonical declaration effective type across all seven projection families")
        func ComputeDeclarationType(
            symbol ISymbol,
            view DeclarationTypeView,
            resolver EffectiveTypeResolver
        ) EffectiveType {
            if symbol is IParameterSymbol parameter {
                return this.ComputeParameterDeclarationType(parameter, view, resolver)
            }
            if symbol is ILocalSymbol local {
                return this.ComputeLocalDeclarationType(local, resolver)
            }
            if symbol is IRangeVariableSymbol rangeVariable {
                return this.ComputeRangeVariableDeclarationType(rangeVariable, resolver)
            }
            if symbol is IMethodSymbol method {
                return this.ComputeMethodReturnDeclarationType(method, resolver)
            }
            let raw ITypeSymbol? = switch symbol {
                case field is IFieldSymbol: field.Type
                case property is IPropertySymbol: property.Type
                case evt is IEventSymbol: evt.Type
                default: default(ITypeSymbol?)
            }
            if raw == nil {
                return EffectiveType.Empty
            }
            return this.ComputeMemberDeclarationType(symbol, raw, resolver)
        }

        @EffectiveTypeFunnel("Computes canonical parameter declaration effective type")
        private func ComputeParameterDeclarationType(
            parameter IParameterSymbol,
            view DeclarationTypeView,
            resolver EffectiveTypeResolver
        ) EffectiveType {
            let raw = parameter.Type
            let baseline = raw
            var effectiveRoslyn = baseline
            var structuralProjected ITypeSymbol? = nil
            var candidateKinds = EffectiveTypeProjectionKind.None
            var hasGSharpOblivious = false

            if this.state.ProjectedCallableParameterType.TryGetValue(parameter, out var projectedParam) {
                effectiveRoslyn = projectedParam
                structuralProjected = projectedParam
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ProjectedCallableSignature
            }

            let isVariadicArrayParams = parameter.IsParams &&
                parameter.Type is IArrayTypeSymbol{Rank: 1} paramsArray &&
                !(paramsArray.ElementType is IArrayTypeSymbol) &&
                !IsSupportedParamsCollectionType(paramsArray.ElementType)

            let baselineGSharp = this.typeMapper.MapForInspection(baseline, this.context)
            var emittedStorage = this.ComputeDeclarationStorageGSharpType(parameter, nil, inspectionOnly: true)

            if structuralProjected == nil && this.TryProjectArrayElementRoslynType(
                effectiveRoslyn,
                emittedStorage
            ) is {} projectedArrayParam {
                effectiveRoslyn = projectedArrayParam
                structuralProjected = projectedArrayParam
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
            }

            if this.ObliviousContainerPositions(parameter) != nil {
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ObliviousContainerStorage
                hasGSharpOblivious = true
            }

            let widenedTopLevel = effectiveRoslyn.IsReferenceType && !NullabilityImportAdapter.IsDeclaredNullable(
                effectiveRoslyn
            ) &&
                (
                    this.state.NullableForEachBindings.Contains(parameter) || this.ShouldPromoteToNullableReference(
                        parameter
                    ) ||
                        this.IsTranslatorWidenedDeclaration(parameter) || emittedStorage?.IsNullable == true
                )
            if widenedTopLevel {
                effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNullable(effectiveRoslyn)
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.DeclarationNullabilityWidening
            }

            if this.state.SharedCaptureCells.TryGetValue(parameter, out var cellInfo) {
                if cellInfo.ElementType != nil {
                    emittedStorage = cellInfo.ElementType
                }
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.SharedCaptureCell
            }

            var emitted = emittedStorage
            if view == DeclarationTypeView.Signature && isVariadicArrayParams {
                let variadicArray = cast[IArrayTypeSymbol](parameter.Type)
                effectiveRoslyn = variadicArray.ElementType
                emitted = if emittedStorage is ArrayTypeReference storageArray {
                    storageArray.ElementType
                } else {
                    this.typeMapper.MapForInspection(variadicArray.ElementType, this.context)
                }
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ParamsArrayStorage
            } else if isVariadicArrayParams &&
                emitted != nil &&
                baselineGSharp != nil &&
                !EffectiveType.GTypeReferenceEquals(baselineGSharp, emitted) {
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ParamsArrayStorage
            }

            let acceptsNil = emitted?.IsNullable == true || NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn)
            let elementAcceptsNil = ComputeArrayElementAcceptsNil(effectiveRoslyn, emitted)
            return EffectiveType.Create(
                raw,
                baseline,
                effectiveRoslyn,
                emitted,
                baselineGSharp,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                structuralProjected,
                hasGSharpObliviousCandidate: hasGSharpOblivious,
                inspectionMapper: resolver
            )
        }

        @EffectiveTypeFunnel("Computes canonical local declaration effective type")
        private func ComputeLocalDeclarationType(local ILocalSymbol, resolver EffectiveTypeResolver) EffectiveType {
            let raw = local.Type
            let baseline = raw
            var effectiveRoslyn = baseline
            var structuralProjected ITypeSymbol? = nil
            var candidateKinds = EffectiveTypeProjectionKind.None
            var hasGSharpOblivious = false

            // Family 4: strictly-local array repairs (#6351, #6352) apply only to array locals.
            let isArrayLocal = local.Type is IArrayTypeSymbol
            if isArrayLocal {
                if this.GetEnumerateOnlyNullableElementArrayTargetType(local) is {} enumerateOnlyTarget {
                    effectiveRoslyn = enumerateOnlyTarget
                    structuralProjected = enumerateOnlyTarget
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.LocalArrayRepair
                } else if this.IsFreshLocalArrayPromotedToNullableElement(local) &&
                    effectiveRoslyn is IArrayTypeSymbol freshArray &&
                    !NullabilityImportAdapter.IsElementDeclaredNullable(freshArray) {
                    let promotedFresh = NullabilityImportAdapter.WithAnnotationFrom(
                        NullabilityImportAdapter.CreateArrayTypeSymbolWithNullableElement(
                            this.context.Compilation,
                            freshArray.ElementType,
                            freshArray.Rank
                        ),
                        freshArray
                    )
                    effectiveRoslyn = promotedFresh
                    structuralProjected = promotedFresh
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.LocalArrayRepair
                }
            }

            // Family 1: managed-reference array / query / initializer / foreach / designation local projection (#4525).
            if this.state.ProjectedQueryBindingType.TryGetValue(local, out var projectedQueryType) {
                effectiveRoslyn = projectedQueryType
                structuralProjected = projectedQueryType
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
            } else if this
                .state
                .ManagedReferenceArrayNullable
                .ManagedReferenceArrayProjectedLocalType
                .TryGetValue(local, out var explicitProjectedLocal) {
                if explicitProjectedLocal != nil {
                    effectiveRoslyn = explicitProjectedLocal
                    structuralProjected = explicitProjectedLocal
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
                }
            } else if this.ResolveManagedReferenceProjectedLocalType(local) is {} projectedLocal &&
                !EffectiveType.HasSameProjectedNullability(baseline, projectedLocal) {
                effectiveRoslyn = projectedLocal
                structuralProjected = projectedLocal
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
            }

            let baselineGSharp = this.typeMapper.MapForInspection(baseline, this.context)
            var emitted = this.ComputeDeclarationStorageGSharpType(local, nil, inspectionOnly: true)

            // Family 3: oblivious container storage (#5541, #6409).
            if (!isArrayLocal || !this.IsEnumerateOnlyNullableElementArrayLocal(local)) &&
                this.ObliviousContainerPositions(local) != nil {
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ObliviousContainerStorage
                hasGSharpOblivious = true
            }

            // Family 2: declaration nullability widening (#1072, #2113, #5508, #5561, #5605).
            let widenedTopLevel = effectiveRoslyn.IsReferenceType && !NullabilityImportAdapter.IsDeclaredNullable(
                effectiveRoslyn
            ) &&
                (
                    emitted?.IsNullable == true ||
                        this.state.NullableForEachBindings.Contains(local) ||
                        this.state.HoistedNullableGuardLocals.Contains(local) ||
                        this.ShouldPromoteToNullableReference(local) || this.LocalInitializerMakesStorageNullable(
                        local
                    ) ||
                        this.ObliviousFlowLocalHasNullableTopLevel(local) || this.InferredLocalDeclarationIsNullable(
                        local
                    )
                )
            if widenedTopLevel {
                effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNullable(effectiveRoslyn)
                if emitted != nil && !emitted.IsNullable {
                    emitted = MakeNullable(emitted)
                }
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.DeclarationNullabilityWidening
            }

            // Family 7: ADR-0169 analyzer API remapping (#4356).
            if this.InAnalyzerApiMode &&
                this.state.EmittedLocalGSharpNullability.TryGetValue(local, out var analyzerNullable) &&
                analyzerNullable {
                if emitted != nil && !emitted.IsNullable {
                    emitted = MakeNullable(emitted)
                }
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.AnalyzerApiRemapping
            }

            // Family 6: shared StrongBox capture cell (#6053).
            if this.state.SharedCaptureCells.TryGetValue(local, out var cellInfo) {
                if cellInfo.ElementType != nil {
                    emitted = cellInfo.ElementType
                }
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.SharedCaptureCell
            }

            let acceptsNil = if emitted != nil {
                emitted.IsNullable ||
                    (structuralProjected != nil && NullabilityImportAdapter.IsDeclaredNullable(structuralProjected))
            } else {
                NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn)
            }
            let elementAcceptsNil = ComputeArrayElementAcceptsNil(effectiveRoslyn, emitted)
            return EffectiveType.Create(
                raw,
                baseline,
                effectiveRoslyn,
                emitted,
                baselineGSharp,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                structuralProjected,
                hasGSharpObliviousCandidate: hasGSharpOblivious,
                inspectionMapper: resolver
            )
        }

        @EffectiveTypeFunnel("Computes canonical range-variable declaration effective type")
        private func ComputeRangeVariableDeclarationType(
            rangeVariable IRangeVariableSymbol,
            resolver EffectiveTypeResolver
        ) EffectiveType {
            var effectiveRoslyn ITypeSymbol? = nil
            var structuralProjected ITypeSymbol? = nil
            var candidateKinds = EffectiveTypeProjectionKind.None
            if this.state.ProjectedQueryBindingType.TryGetValue(rangeVariable, out var projectedQueryType) {
                effectiveRoslyn = projectedQueryType
                structuralProjected = projectedQueryType
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
            } else if this.TryGetProjectedRangeVariableType(rangeVariable) is {} inferredRangeType &&
                CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                    inferredRangeType,
                    this.context.Compilation
                ) {
                effectiveRoslyn = inferredRangeType
                structuralProjected = inferredRangeType
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
            }
            if effectiveRoslyn is {} nonNullEffective &&
                nonNullEffective.IsReferenceType &&
                this.state.NullableForEachBindings.Contains(rangeVariable) &&
                !NullabilityImportAdapter.IsDeclaredNullable(nonNullEffective) {
                effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNullable(nonNullEffective)
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.DeclarationNullabilityWidening
            }
            let acceptsNil = effectiveRoslyn != nil && NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn)
            let elementAcceptsNil = ComputeArrayElementAcceptsNil(effectiveRoslyn, nil)
            return EffectiveType.Create(
                nil,
                nil,
                effectiveRoslyn,
                nil,
                nil,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                structuralProjected,
                inspectionMapper: resolver
            )
        }

        @EffectiveTypeFunnel("Computes canonical method return declaration effective type")
        private func ComputeMethodReturnDeclarationType(
            method IMethodSymbol,
            resolver EffectiveTypeResolver
        ) EffectiveType {
            let raw = method.ReturnType
            let baseline = raw
            var effectiveRoslyn = baseline
            var structuralProjected ITypeSymbol? = nil
            var candidateKinds = EffectiveTypeProjectionKind.None
            var hasGSharpOblivious = false

            let baselineGSharp = this.typeMapper.MapForInspection(baseline, this.context)
            var emitted = baselineGSharp

            let normalizedMethod = method.ReducedFrom ?? method
            if normalizedMethod
                .DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax() is MethodDeclarationSyntax declaration {
                var mappedReturn GTypeReference? = nil
                {
                    using let modelScope = this.context.UseSemanticModelForSymbol(
                        declaration.SyntaxTree,
                        normalizedMethod
                    )
                    if modelScope != nil {
                        mappedReturn = this.typeMapper.RunForInspection(
                            this.context,
                            () -> this.MapReturnType(normalizedMethod, declaration, preserveEnvelope: true)
                        )
                    }
                }
                if mappedReturn != nil {
                    emitted = mappedReturn
                    if mappedReturn is ArrayTypeReference &&
                        mappedReturn.ElementType.IsNullable == true &&
                        raw is IArrayTypeSymbol{ElementType: {IsReferenceType: true} returnElement} returnArray {
                        let projectedReturn = NullabilityImportAdapter.WithAnnotationFrom(
                            NullabilityImportAdapter.CreateArrayTypeSymbolWithNullableElement(
                                this.context.Compilation,
                                returnElement,
                                returnArray.Rank
                            ),
                            returnArray
                        )
                        if !EffectiveType.HasSameProjectedNullability(returnArray, projectedReturn) {
                            effectiveRoslyn = projectedReturn
                            structuralProjected = projectedReturn
                            candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
                        }
                    }
                    if mappedReturn.IsNullable &&
                        effectiveRoslyn.IsReferenceType &&
                        !NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn) {
                        effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNullable(effectiveRoslyn)
                        candidateKinds = candidateKinds | EffectiveTypeProjectionKind.DeclarationNullabilityWidening
                    }
                    if this.ObliviousContainerPositions(normalizedMethod) != nil {
                        candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ObliviousContainerStorage
                        hasGSharpOblivious = true
                    }
                }
            } else {
                if effectiveRoslyn.IsReferenceType && !NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn) &&
                    (
                        this.ShouldPromoteToNullableReference(normalizedMethod) || this.IsTranslatorWidenedDeclaration(
                            normalizedMethod
                        )
                    ) {
                    effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNullable(effectiveRoslyn)
                    if emitted != nil && !emitted.IsNullable {
                        emitted = MakeNullable(emitted)
                    }
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.DeclarationNullabilityWidening
                }
                if this.InAnalyzerApiMode &&
                    normalizedMethod.ContainingType != nil &&
                    RoslynAnalyzerApiMap.IsGSharpNullableMember(
                        normalizedMethod.ContainingType.ToDisplayString(),
                        normalizedMethod.Name
                    ) {
                    if emitted != nil && !emitted.IsNullable {
                        emitted = MakeNullable(emitted)
                    }
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.AnalyzerApiRemapping
                }
            }

            let acceptsNil = emitted?.IsNullable == true || NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn)
            let elementAcceptsNil = ComputeArrayElementAcceptsNil(effectiveRoslyn, emitted)
            return EffectiveType.Create(
                raw,
                baseline,
                effectiveRoslyn,
                emitted,
                baselineGSharp,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                structuralProjected,
                hasGSharpObliviousCandidate: hasGSharpOblivious,
                inspectionMapper: resolver
            )
        }

        private func ComputeMemberDeclarationType(
            symbol ISymbol,
            raw ITypeSymbol,
            resolver EffectiveTypeResolver
        ) EffectiveType {
            let baseline = raw
            var effectiveRoslyn = baseline
            var structuralProjected ITypeSymbol? = nil
            var candidateKinds = EffectiveTypeProjectionKind.None
            var hasGSharpOblivious = false

            let baselineGSharp = this.typeMapper.MapForInspection(baseline, this.context)
            var emitted = baselineGSharp

            if this.TryProjectArrayElementRoslynType(effectiveRoslyn, emitted) is {} projectedArrayMember {
                effectiveRoslyn = projectedArrayMember
                structuralProjected = projectedArrayMember
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
            }

            if this.ObliviousContainerPositions(symbol) != nil {
                emitted = this.PromoteObliviousContainerStorage(emitted, symbol)
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ObliviousContainerStorage
                hasGSharpOblivious = true
            }
            emitted = this.PromoteStoredValueContract(emitted, symbol)

            if effectiveRoslyn.IsReferenceType && !NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn) &&
                (
                    this.ShouldPromoteToNullableReference(symbol) || this.IsTranslatorWidenedDeclaration(symbol) ||
                        emitted?.IsNullable == true
                ) {
                effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNullable(effectiveRoslyn)
                if emitted != nil && !emitted.IsNullable {
                    emitted = MakeNullable(emitted)
                }
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.DeclarationNullabilityWidening
            }

            if this.InAnalyzerApiMode && symbol.ContainingType != nil && RoslynAnalyzerApiMap.IsGSharpNullableMember(
                symbol.ContainingType.ToDisplayString(),
                symbol.Name
            ) {
                if emitted != nil && !emitted.IsNullable {
                    emitted = MakeNullable(emitted)
                }
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.AnalyzerApiRemapping
            }

            let acceptsNil = emitted?.IsNullable == true || NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn)
            let elementAcceptsNil = ComputeArrayElementAcceptsNil(effectiveRoslyn, emitted)
            return EffectiveType.Create(
                raw,
                baseline,
                effectiveRoslyn,
                emitted,
                baselineGSharp,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                structuralProjected,
                hasGSharpObliviousCandidate: hasGSharpOblivious,
                inspectionMapper: resolver
            )
        }

        private func TryProjectArrayElementRoslynType(source ITypeSymbol?, emitted GTypeReference?) ITypeSymbol? {
            if source is not IArrayTypeSymbol array || emitted is not ArrayTypeReference emittedArray {
                return nil
            }
            let projected = this.ApplyMappedArrayElementShape(array, emittedArray)
            return if projected != nil && !EffectiveType.HasSameProjectedNullability(array, projected) {
                projected
            } else {
                default(ITypeSymbol?)
            }
        }

        /// Single shared declaration-storage G# type materialization used both by
        /// (cref:EffectiveTypeResolver.GetDeclarationType) (inspection-only) and by
        /// `ComputeSharedCaptureCellElementType` (#6053) at emission time.
        @EffectiveTypeFunnel("Unified declaration storage G# type computation")
        func ComputeDeclarationStorageGSharpType(
            symbol ISymbol,
            location Location?,
            inspectionOnly bool
        ) GTypeReference? {
            if inspectionOnly {
                return this.typeMapper.RunForInspection(
                    this.context,
                    () -> this.ComputeDeclarationStorageGSharpTypeCore(symbol, location)
                )
            }
            return this.ComputeDeclarationStorageGSharpTypeCore(symbol, location)
        }

        @EffectiveTypeFunnel("Computes canonical declaration storage G# type")
        private func ComputeDeclarationStorageGSharpTypeCore(symbol ISymbol, location Location?) GTypeReference? {
            if symbol is IParameterSymbol parameter {
                if this.state.EmittedParameterTypes.TryGetValue(parameter, out var emittedParamType) {
                    return emittedParamType
                }
                let effectiveParamRoslyn = if this
                    .state
                    .ProjectedCallableParameterType
                    .TryGetValue(parameter, out var projectedParam) {
                    projectedParam
                } else {
                    parameter.Type
                }
                var mapped = this.typeMapper.MapExplicitType(effectiveParamRoslyn, this.context, location)
                if !parameter.IsParams {
                    mapped = this.PromoteIfUsedAsNullable(mapped, parameter)
                    mapped = this.PromoteDelegateParameterInvokedWithNull(mapped, parameter)
                }
                mapped = this.PromoteObliviousContainerStorage(mapped, parameter)
                mapped = this.PromoteStoredValueContract(mapped, parameter)
                return mapped
            }
            if symbol is ILocalSymbol local {
                var localType ITypeSymbol = this.GetEnumerateOnlyNullableElementArrayTargetType(local) ??
                    this.PatternBindingStorageType(local)
                if this
                    .state
                    .ManagedReferenceArrayNullable
                    .ManagedReferenceArrayProjectedLocalType
                    .TryGetValue(local, out var projectedLocal) &&
                    projectedLocal != nil {
                    localType = projectedLocal
                }
                var mapped = if localType is INamedTypeSymbol &&
                    this
                        .state
                        .ManagedReferenceArrayNullable
                        .ManagedReferenceArrayProjectedLocalType
                        .TryGetValue(local, out var projectedNamedLocal) &&
                    projectedNamedLocal != nil {
                    this.typeMapper.MapProjectedSignatureType(projectedNamedLocal, this.context, location)
                } else {
                    this.typeMapper.MapExplicitType(localType, this.context, location)
                }
                if mapped == nil {
                    return nil
                }
                if localType is IArrayTypeSymbol &&
                    mapped is ArrayTypeReference mappedArray &&
                    !mappedArray.ElementType.IsNullable &&
                    this.IsFreshLocalArrayPromotedToNullableElement(local) {
                    mapped = ArrayTypeReference(MakeNullable(mappedArray.ElementType)!!, mappedArray.Rank){
                        IsNullable = mappedArray.IsNullable
                    }
                }
                if localType.IsReferenceType {
                    if this.state.EmittedLocalStorageAcceptsNil.TryGetValue(local, out var acceptsNil) {
                        mapped = CSharpTypeMapper.WithNullable(mapped, acceptsNil)
                    } else if this.ShouldPromoteToNullableReference(local) || this.LocalInitializerMakesStorageNullable(
                        local
                    ) ||
                        this.ObliviousFlowLocalHasNullableTopLevel(local) || this.InferredLocalDeclarationIsNullable(
                        local
                    ) {
                        mapped = MakeNullable(mapped)
                    } else if !CaptureHasExplicitNullableType(local) {
                        mapped = CSharpTypeMapper.WithNullable(mapped, false)
                    }
                }
                if !this.IsEnumerateOnlyNullableElementArrayLocal(local) {
                    mapped = this.PromoteObliviousContainerStorage(mapped, local)
                }
                mapped = this.PromoteStoredValueContract(mapped, local)
                if this.InAnalyzerApiMode &&
                    this.state.EmittedLocalGSharpNullability.TryGetValue(local, out var analyzerNullable) &&
                    analyzerNullable &&
                    mapped != nil &&
                    !mapped.IsNullable {
                    mapped = MakeNullable(mapped)
                }
                return mapped
            }
            return nil
        }

        @EffectiveTypeFunnel("Resolves managed-reference projected local declaration type")
        private func ResolveManagedReferenceProjectedLocalType(
            local ILocalSymbol,
            referenceType ITypeSymbol? = nil
        ) ITypeSymbol? {
            if this
                .state
                .ManagedReferenceArrayNullable
                .ManagedReferenceArrayProjectedLocalType
                .TryGetValue(local, out var cached) {
                return cached
            }
            if this.state.ManagedReferenceArrayProjectedLocalTypeInProgress.Contains(local) {
                return nil
            }
            let declaration = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
            if declaration is VariableDeclaratorSyntax{Initializer: {Value: {} initializer}} {
                if local.Type is IArrayTypeSymbol {
                    let projectedLocalType = this.ComputeProjectedInitializerType(initializer)
                    if projectedLocalType != nil && !EffectiveType.HasSameProjectedNullability(
                        local.Type,
                        projectedLocalType
                    ) {
                        this
                            .state
                            .ManagedReferenceArrayNullable
                            .ManagedReferenceArrayProjectedLocalType[local] = projectedLocalType
                        return projectedLocalType
                    }
                    return nil
                }
                if IsImplicitlyTypedLocal(local) || Unparenthesize(initializer) is CollectionExpressionSyntax {
                    let projectedLocalType = this.ComputeProjectedInitializerType(initializer)
                    if projectedLocalType != nil && !EffectiveType.HasSameProjectedNullability(
                        local.Type,
                        projectedLocalType
                    ) &&
                        this.InferredLocalAssignmentsMatch(local, initializer, projectedLocalType) {
                        return projectedLocalType
                    }
                }
                return nil
            }
            if declaration is ForEachStatementSyntax forEach {
                this.state.ManagedReferenceArrayProjectedLocalTypeInProgress.Add(local)
                try {
                    let forEachInfo = this.context.SemanticModel.GetForEachStatementInfo(forEach)
                    if (forEach.Type.IsVar || forEachInfo.ElementConversion.IsIdentity) &&
                        this.GetProjectedForEachElementType(forEach, forEachInfo) is {} forEachElement &&
                        this.GetProjectedBindingType(
                            forEachElement,
                            local.Type,
                            forEachInfo.ElementConversion
                        ) is {} projectedForEachType &&
                        !EffectiveType.HasSameProjectedNullability(local.Type, projectedForEachType) {
                        return projectedForEachType
                    }
                } finally {
                    this.state.ManagedReferenceArrayProjectedLocalTypeInProgress.Remove(local)
                }
                return nil
            }
            if declaration is SingleVariableDesignationSyntax designation {
                this.state.ManagedReferenceArrayProjectedLocalTypeInProgress.Add(local)
                try {
                    if this.TryGetProjectedSingleDesignationType(local, designation) is {} projectedDesignationType &&
                        CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                            projectedDesignationType,
                            this.context.Compilation
                        ) &&
                        !EffectiveType.HasSameProjectedNullability(
                            referenceType ?? local.Type,
                            projectedDesignationType
                        ) {
                        return projectedDesignationType
                    }
                } finally {
                    this.state.ManagedReferenceArrayProjectedLocalTypeInProgress.Remove(local)
                }
            }
            return nil
        }

        @EffectiveTypeFunnel("Computes canonical expression effective type across all seven projection families")
        func ComputeExpressionType(expression ExpressionSyntax, resolver EffectiveTypeResolver) EffectiveType {
            let unwrapped = Unparenthesize(expression)
            if unwrapped != nil && !object.ReferenceEquals(unwrapped, expression) {
                return resolver.GetExpressionType(unwrapped)
            }
            let target = unwrapped ?? expression

            // Postfix null-forgiving `e!` (ADR-0233 D2).
            if target is PostfixUnaryExpressionSyntax suppression && suppression.IsKind(
                SyntaxKind.SuppressNullableWarningExpression
            ) {
                let inner = resolver.GetExpressionType(suppression.Operand)
                let typeInfo = this.context.GetTypeInfo(target)
                let raw = typeInfo.Type
                let baseline = raw ?? typeInfo.ConvertedType
                let strippedEffective = if inner.EffectiveRoslynType != nil {
                    NullabilityImportAdapter.WithDeclaredNonNull(inner.EffectiveRoslynType)
                } else {
                    baseline
                }
                let strippedStructural = if inner.StructuralProjectedRoslynType != nil {
                    NullabilityImportAdapter.WithDeclaredNonNull(inner.StructuralProjectedRoslynType)
                } else {
                    default(ITypeSymbol?)
                }
                let hasGSharpOnly = inner.HasProjection(
                    EffectiveTypeProjectionKind.AnalyzerApiRemapping |
                    EffectiveTypeProjectionKind.ParamsArrayStorage |
                    EffectiveTypeProjectionKind.SharedCaptureCell |
                    EffectiveTypeProjectionKind.ObliviousContainerStorage
                )
                let baselineGSharp = if hasGSharpOnly {
                    this.typeMapper.MapForInspection(baseline, this.context)
                } else {
                    default(GTypeReference?)
                }
                let strippedEmitted = if hasGSharpOnly && inner.EmittedGSharpType is {} innerEmitted {
                    CSharpTypeMapper.WithNullable(innerEmitted, false)
                } else {
                    default(GTypeReference?)
                }
                let acceptsNil = strippedEffective != nil &&
                    strippedEffective.IsValueType &&
                    strippedEffective.OriginalDefinition.SpecialType == SpecialType.System_Nullable_T
                return EffectiveType.Create(
                    raw,
                    baseline,
                    strippedEffective,
                    strippedEmitted,
                    baselineGSharp,
                    inner.ProjectionKinds,
                    acceptsNil,
                    inner.ElementAcceptsNilInEmittedGSharp,
                    strippedStructural,
                    inspectionMapper: resolver
                )
            }

            // Identifier reads share declaration storage via GetDeclarationType and apply G# flow narrowing (ADR-0233 D2).
            if target is IdentifierNameSyntax identifier &&
                this.context.GetSymbolInfo(identifier).Symbol is {} identifierSymbol &&
                (
                    identifierSymbol is ILocalSymbol ||
                        identifierSymbol is IParameterSymbol ||
                        identifierSymbol is IRangeVariableSymbol ||
                        identifierSymbol is IFieldSymbol ||
                        identifierSymbol is IPropertySymbol ||
                        identifierSymbol is IEventSymbol
                ) {
                return this.ComputeIdentifierExpressionType(identifier, identifierSymbol, resolver)
            }

            let typeInfo = this.context.GetTypeInfo(target)
            let raw = typeInfo.Type
            let baseline = raw ?? typeInfo.ConvertedType
            let structuralProjected = this.ComputeManagedReferenceArrayProjectedExpressionTypeCore(target)
            var effectiveRoslyn = structuralProjected ?? baseline
            var candidateKinds = if structuralProjected != nil {
                EffectiveTypeProjectionKind.ManagedReferenceArrayElement
            } else {
                EffectiveTypeProjectionKind.None
            }
            var emitted GTypeReference? = nil
            var baselineGSharp GTypeReference? = nil
            var hasGSharpOblivious = false
            var memberAcceptsNil = false
            var memberElementAcceptsNil = false

            // Qualified member reads (`this.Value`, `obj.Value`) compose declaration-level
            // widening/storage projections with receiver projections so bare and qualified reads agree.
            if target is MemberAccessExpressionSyntax qualifiedMember &&
                this.context.GetSymbolInfo(qualifiedMember).Symbol is {} memberSymbol &&
                memberSymbol.ContainingType?.IsAnonymousType != true &&
                (memberSymbol is IFieldSymbol || memberSymbol is IPropertySymbol || memberSymbol is IEventSymbol) {
                let memberDecl = resolver.GetDeclarationType(memberSymbol, DeclarationTypeView.Storage)
                if structuralProjected == nil {
                    if memberDecl.EffectiveRoslynType != nil &&
                        (
                            baseline == nil || SymbolEqualityComparer.Default.Equals(
                                baseline,
                                memberDecl.EffectiveRoslynType
                            )
                        ) {
                        effectiveRoslyn = memberDecl.EffectiveRoslynType
                    }
                    candidateKinds = candidateKinds | memberDecl.ProjectionKinds
                    if memberDecl.HasProjection(
                        EffectiveTypeProjectionKind.AnalyzerApiRemapping |
                        EffectiveTypeProjectionKind.ObliviousContainerStorage
                    ) {
                        baselineGSharp = this.typeMapper.MapForInspection(baseline, this.context)
                        emitted = memberDecl.EmittedGSharpType
                        if memberDecl.HasProjection(EffectiveTypeProjectionKind.ObliviousContainerStorage) {
                            hasGSharpOblivious = true
                        }
                    }
                } else {
                    if memberDecl.HasProjection(EffectiveTypeProjectionKind.DeclarationNullabilityWidening) &&
                        effectiveRoslyn != nil &&
                        effectiveRoslyn.IsReferenceType &&
                        !NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn) {
                        effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNullable(effectiveRoslyn)
                        candidateKinds = candidateKinds | EffectiveTypeProjectionKind.DeclarationNullabilityWidening
                    }
                }
                memberAcceptsNil = memberDecl.AcceptsNilInEmittedGSharp
                memberElementAcceptsNil = memberDecl.ElementAcceptsNilInEmittedGSharp
            }

            // Null-coalescing `a ?? b` (ADR-0233 D2): preserve compatible projected common type
            // without narrowing a wider Roslyn baseline (e.g., `refs ?? (object)"fallback"` stays `object`).
            var coalesceRightAcceptsNil = false
            if target is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                let leftEffective = resolver.GetExpressionType(coalesce.Left)
                let rightEffective = resolver.GetExpressionType(coalesce.Right)
                coalesceRightAcceptsNil = rightEffective.AcceptsNilInEmittedGSharp
                if structuralProjected == nil &&
                    baseline != nil &&
                    leftEffective.StructuralProjectedRoslynType is {} leftProjected {
                    let strippedLeft = NullabilityImportAdapter.WithDeclaredNonNull(leftProjected)
                    let candidate = if coalesceRightAcceptsNil && strippedLeft.IsReferenceType {
                        NullabilityImportAdapter.WithDeclaredNullable(strippedLeft)
                    } else {
                        strippedLeft
                    }
                    let rightType = rightEffective.StructuralEffectiveRoslynType
                    let rightFits = rightType == nil || this.IsNullCompositeArm(coalesce.Right) ||
                        this.ProjectionTypeFitsCompositeDestination(rightType, candidate)
                    if SymbolEqualityComparer.Default.Equals(baseline, candidate) && rightFits {
                        effectiveRoslyn = candidate
                        candidateKinds = candidateKinds | leftEffective.ProjectionKinds
                    }
                }
            }

            // ADR-0169 analyzer API nullable member access (#4356).
            if this.InAnalyzerApiMode &&
                (target is MemberAccessExpressionSyntax || target is InvocationExpressionSyntax) &&
                this.context.GetSymbolInfo(target).Symbol is {} accessedSymbol &&
                accessedSymbol.ContainingType != nil &&
                RoslynAnalyzerApiMap.IsGSharpNullableMember(
                    accessedSymbol.ContainingType.ToDisplayString(),
                    accessedSymbol.Name
                ) {
                baselineGSharp ??= this.typeMapper.MapForInspection(baseline, this.context)
                emitted = if emitted != nil {
                    MakeNullable(emitted)
                } else if baselineGSharp != nil {
                    MakeNullable(baselineGSharp)
                } else {
                    baselineGSharp
                }
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.AnalyzerApiRemapping
            }

            // Oblivious container/sequence expression value positions (#5541, #6409).
            let obliviousPositions = this.ObliviousValuePositions(target)
            if obliviousPositions != nil && obliviousPositions.Nullable.Count > 0 && baseline != nil {
                baselineGSharp ??= this.typeMapper.MapForInspection(baseline, this.context)
                let mappedBase = emitted ?? this.typeMapper.MapForInspection(effectiveRoslyn, this.context)
                if mappedBase != nil {
                    let promoted = PromoteNestedPositions(mappedBase, baseline, obliviousPositions.Nullable, "")
                    let promotedWithTop = if obliviousPositions.Nullable.Contains("") && !promoted!!.IsNullable {
                        MakeNullable(promoted)
                    } else {
                        promoted
                    }
                    emitted = promotedWithTop
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ObliviousContainerStorage
                    hasGSharpOblivious = true
                }
            }

            let acceptsNil = memberAcceptsNil ||
                emitted?.IsNullable == true ||
                (effectiveRoslyn != nil && NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn)) ||
                coalesceRightAcceptsNil
            let elementAcceptsNil = memberElementAcceptsNil ||
                ComputeArrayElementAcceptsNil(effectiveRoslyn, emitted) ||
                (
                    baseline is IArrayTypeSymbol &&
                        (
                            this.ArrayExpressionHasNullableElement(target) || obliviousPositions?.Nullable.Contains(
                                "0"
                            ) == true
                        )
                )

            return EffectiveType.Create(
                raw,
                baseline,
                effectiveRoslyn,
                emitted,
                baselineGSharp,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                structuralProjected,
                hasGSharpObliviousCandidate: hasGSharpOblivious,
                inspectionMapper: resolver
            )
        }

        @EffectiveTypeFunnel("Computes canonical identifier expression effective type")
        private func ComputeIdentifierExpressionType(
            identifier IdentifierNameSyntax,
            symbol ISymbol,
            resolver EffectiveTypeResolver
        ) EffectiveType {
            let declType = resolver.GetDeclarationType(symbol, DeclarationTypeView.Storage)
            let typeInfo = this.context.GetTypeInfo(identifier)
            let raw = typeInfo.Type ?? declType.RawRoslynType
            let baseline = raw ?? typeInfo.ConvertedType ?? declType.BaselineRoslynType

            var effectiveRoslyn = declType.EffectiveRoslynType ?? baseline
            var structuralProjected = declType.StructuralProjectedRoslynType
            var candidateKinds = declType.ProjectionKinds
            var emitted = declType.EmittedGSharpType
            var acceptsNil = declType.AcceptsNilInEmittedGSharp
            var elementAcceptsNil = declType.ElementAcceptsNilInEmittedGSharp
            var hasImplicitBaseOverride = false

            // Implicit-`this` projected base-type member substitution (#4525).
            if !symbol.IsStatic &&
                (symbol is IFieldSymbol || symbol is IPropertySymbol) &&
                this
                    .context
                    .SemanticModel
                    .GetEnclosingSymbol(identifier.SpanStart)
                    ?.ContainingType is INamedTypeSymbol enclosingType &&
                this.HasProjectedBaseType(enclosingType) {
                let projectedImplicitMemberType ITypeSymbol? = switch this.GetProjectedMember(enclosingType, symbol) {
                    case field is IFieldSymbol: field.Type
                    case property is IPropertySymbol: property.Type
                    default: default(ITypeSymbol?)
                }
                let substitutedImplicitMemberType = this.SubstituteProjectedContainingTypeParameter(
                    enclosingType,
                    projectedImplicitMemberType
                )
                if substitutedImplicitMemberType != nil && !SymbolEqualityComparer.IncludeNullability.Equals(
                    raw,
                    substitutedImplicitMemberType
                ) {
                    effectiveRoslyn = substitutedImplicitMemberType
                    structuralProjected = substitutedImplicitMemberType
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
                    emitted = this.typeMapper.MapForInspection(substitutedImplicitMemberType, this.context)
                    hasImplicitBaseOverride = true
                }
            }

            // Explicit overlays on implicitly typed `var` locals (whose `local.Type` carries
            // Roslyn's synthetic `Annotated` annotation while `GetTypeInfo(identifier).Type` is
            // non-null) are normalized strictly against the identifier-use baseline `baseline` (#5962 / #4570).
            let explicitOverlayType ITypeSymbol? = if this
                .state
                .ProjectedQueryBindingType
                .TryGetValue(symbol, out var queryOverlay) {
                queryOverlay
            } else if symbol is IParameterSymbol overlayParam &&
                this.state.ProjectedCallableParameterType.TryGetValue(overlayParam, out var paramOverlay) {
                paramOverlay
            } else if symbol is ILocalSymbol overlayLocal &&
                this
                    .state
                    .ManagedReferenceArrayNullable
                    .ManagedReferenceArrayProjectedLocalType
                    .TryGetValue(overlayLocal, out var localOverlay) {
                localOverlay
            } else {
                default(ITypeSymbol?)
            }
            if !hasImplicitBaseOverride &&
                structuralProjected == nil &&
                explicitOverlayType != nil &&
                baseline != nil &&
                !EffectiveType.HasSameProjectedNullability(baseline, explicitOverlayType) {
                structuralProjected = explicitOverlayType
                effectiveRoslyn = explicitOverlayType
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
                acceptsNil = acceptsNil || NullabilityImportAdapter.IsDeclaredNullable(explicitOverlayType)
                elementAcceptsNil = elementAcceptsNil || ComputeArrayElementAcceptsNil(explicitOverlayType, nil)
                hasImplicitBaseOverride = true
            }

            // Implicitly typed `var` pattern designations (`is [var item]`) carry Roslyn's
            // synthetic `Annotated` annotation on `local.Type` while use-site `GetTypeInfo(identifier).Type`
            // carries the unprojected non-null element type (#4525 / #4570).
            if !hasImplicitBaseOverride &&
                structuralProjected == nil &&
                symbol is ILocalSymbol designationLocal &&
                raw != nil &&
                !SymbolEqualityComparer.IncludeNullability.Equals(raw, designationLocal.Type) &&
                designationLocal
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is SingleVariableDesignationSyntax &&
                this.ResolveManagedReferenceProjectedLocalType(designationLocal, raw) is {} projectedDesignation {
                structuralProjected = projectedDesignation
                effectiveRoslyn = projectedDesignation
                candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
                acceptsNil = acceptsNil || NullabilityImportAdapter.IsDeclaredNullable(projectedDesignation)
                elementAcceptsNil = elementAcceptsNil || ComputeArrayElementAcceptsNil(projectedDesignation, nil)
                hasImplicitBaseOverride = true
            }

            // Array-element projection for array identifiers (e.g., ManagedRef<T>[] parameter, field,
            // or uninitialized local). Initializer-declared array locals already resolved their
            // managed-reference/local-array projection in ComputeLocalDeclarationType; falling through
            // here on a `var` array local would wrap Roslyn's synthetic `Annotated` outer annotation
            // onto an element-only array shape (#5706).
            let isInitializedArrayLocal = symbol is ILocalSymbol arrayLocal &&
                arrayLocal.Type is IArrayTypeSymbol &&
                arrayLocal
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {}}}
            if !hasImplicitBaseOverride &&
                !isInitializedArrayLocal &&
                structuralProjected == nil &&
                raw is IArrayTypeSymbol array &&
                this.GetMappedArrayElementType(identifier) is {} projectedArrayElement {
                let projectedArray = NullabilityImportAdapter.WithAnnotationFrom(
                    NullabilityImportAdapter.CreateArrayTypeSymbol(
                        this.context.Compilation,
                        projectedArrayElement,
                        array.Rank
                    ),
                    array
                )
                if !EffectiveType.HasSameProjectedNullability(array, projectedArray) {
                    structuralProjected = projectedArray
                    effectiveRoslyn = if acceptsNil && !NullabilityImportAdapter.IsDeclaredNullable(projectedArray) {
                        NullabilityImportAdapter.WithDeclaredNullable(projectedArray)
                    } else {
                        projectedArray
                    }
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
                    elementAcceptsNil = true
                }
            }

            // Incorporate expression-level oblivious value positions for array element checks.
            let obliviousPositions = this.ObliviousValuePositions(identifier)
            if !elementAcceptsNil &&
                baseline is IArrayTypeSymbol &&
                (
                    this.ArrayExpressionHasNullableElement(identifier) || obliviousPositions?.Nullable.Contains(
                        "0"
                    ) == true
                ) {
                elementAcceptsNil = true
            }

            // G# use-site flow narrowing (ADR-0233 D2 / Issue5609AuthorSuppressionTests).
            let isFlowNarrowed = (symbol is ILocalSymbol || symbol is IParameterSymbol) &&
                acceptsNil &&
                this.IsGSharpFlowNarrowedLocal(identifier)
            if isFlowNarrowed {
                acceptsNil = false
                if effectiveRoslyn != nil {
                    effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNonNull(effectiveRoslyn)
                }
                if structuralProjected != nil {
                    structuralProjected = NullabilityImportAdapter.WithDeclaredNonNull(structuralProjected)
                }
                if emitted != nil {
                    emitted = CSharpTypeMapper.WithNullable(emitted, false)
                }
                let baselineGSharp = this.typeMapper.MapForInspection(baseline, this.context)
                return EffectiveType.Create(
                    raw,
                    baseline,
                    effectiveRoslyn,
                    emitted,
                    baselineGSharp,
                    candidateKinds,
                    acceptsNil,
                    elementAcceptsNil,
                    structuralProjected,
                    inspectionMapper: resolver
                )
            }

            // Unnarrowed identifier read without implicit-this/array overrides matches GetDeclarationType identically.
            if !hasImplicitBaseOverride && object.ReferenceEquals(effectiveRoslyn, declType.EffectiveRoslynType) &&
                object.ReferenceEquals(structuralProjected, declType.StructuralProjectedRoslynType) &&
                elementAcceptsNil == declType.ElementAcceptsNilInEmittedGSharp &&
                SymbolEqualityComparer.IncludeNullability.Equals(raw, declType.RawRoslynType) {
                return declType
            }

            let baselineGSharp = this.typeMapper.MapForInspection(baseline, this.context)
            return EffectiveType.Create(
                raw,
                baseline,
                effectiveRoslyn,
                emitted,
                baselineGSharp,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                structuralProjected,
                inspectionMapper: resolver
            )
        }

        @EffectiveTypeFunnel("Computes canonical converted/target effective type")
        func ComputeConvertedType(expression ExpressionSyntax, resolver EffectiveTypeResolver) EffectiveType {
            let target = Unparenthesize(expression) ?? expression
            let typeInfo = this.context.GetTypeInfo(target)
            let raw = typeInfo.Type
            let baseline = typeInfo.ConvertedType
            if baseline == nil {
                return EffectiveType.Create(
                    raw,
                    nil,
                    nil,
                    nil,
                    nil,
                    EffectiveTypeProjectionKind.None,
                    false,
                    false,
                    inspectionMapper: resolver
                )
            }
            var effectiveRoslyn = baseline
            var structuralProjected ITypeSymbol? = nil
            var candidateKinds = EffectiveTypeProjectionKind.None
            if target is CollectionExpressionSyntax collection && baseline is INamedTypeSymbol namedTarget {
                if this.ComputeProjectedCollectionType(collection, namedTarget) is {} projectedCollection {
                    effectiveRoslyn = projectedCollection
                    structuralProjected = projectedCollection
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.ManagedReferenceArrayElement
                }
            }
            let acceptsNil = NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn)
            let elementAcceptsNil = ComputeArrayElementAcceptsNil(effectiveRoslyn, nil)
            return EffectiveType.Create(
                raw,
                baseline,
                effectiveRoslyn,
                nil,
                nil,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                structuralProjected,
                inspectionMapper: resolver
            )
        }

        @EffectiveTypeFunnel("Computes canonical argument effective type")
        func ComputeArgumentType(argument ExpressionSyntax, resolver EffectiveTypeResolver) EffectiveType {
            let typeInfo = this.context.GetTypeInfo(argument)
            let raw = typeInfo.Type
            let baseline = raw ?? typeInfo.ConvertedType
            let exprType = resolver.GetExpressionType(argument)
            var structuralProjected = exprType.StructuralProjectedRoslynType
            var effectiveRoslyn = exprType.EffectiveRoslynType ?? baseline
            var candidateKinds = exprType.ProjectionKinds
            var acceptsNil = exprType.AcceptsNilInEmittedGSharp

            if structuralProjected != nil && baseline != nil && EffectiveType.HasSameProjectedNullability(
                baseline,
                structuralProjected
            ) {
                structuralProjected = nil
            }
            if structuralProjected == nil && baseline != nil && this.IsNullableForEachBindingUse(argument) {
                let widened = NullabilityImportAdapter.WithDeclaredNullable(baseline)
                if !EffectiveType.HasSameProjectedNullability(baseline, widened) {
                    structuralProjected = widened
                    effectiveRoslyn = widened
                    candidateKinds = candidateKinds | EffectiveTypeProjectionKind.DeclarationNullabilityWidening
                    acceptsNil = true
                }
            }
            let hasGSharpOnly = exprType.HasProjection(
                EffectiveTypeProjectionKind.AnalyzerApiRemapping |
                EffectiveTypeProjectionKind.ParamsArrayStorage |
                EffectiveTypeProjectionKind.SharedCaptureCell |
                EffectiveTypeProjectionKind.ObliviousContainerStorage
            )
            let baselineGSharp = if hasGSharpOnly {
                this.typeMapper.MapForInspection(baseline, this.context)
            } else {
                default(GTypeReference?)
            }
            let emitted = if hasGSharpOnly {
                exprType.EmittedGSharpType
            } else {
                default(GTypeReference?)
            }
            return EffectiveType.Create(
                raw,
                baseline,
                effectiveRoslyn,
                emitted,
                baselineGSharp,
                candidateKinds,
                acceptsNil,
                exprType.ElementAcceptsNilInEmittedGSharp,
                structuralProjected,
                inspectionMapper: resolver
            )
        }

        @EffectiveTypeFunnel("Computes canonical projected callable signature and effective types")
        func ComputeProjectedCallable(call ExpressionSyntax, resolver EffectiveTypeResolver) ProjectedCallable {
            let original = this.context.GetSymbolInfo(call).Symbol as IMethodSymbol
            var projected IMethodSymbol? = nil
            this.TryGetManagedReferenceArrayProjectedMethodCore(call, out projected)
            return ProjectedCallable(original, projected, resolver)
        }

        func ResolveCallableReturnType(
            original IMethodSymbol?,
            projected IMethodSymbol?,
            resolver EffectiveTypeResolver
        ) EffectiveType {
            let wasProjected = projected != nil
            let effectiveMethod = if wasProjected {
                projected
            } else {
                original
            }
            if effectiveMethod == nil {
                return EffectiveType.Empty
            }
            if wasProjected && original != nil {
                return this.ComposeProjectedCallableSlotType(
                    original,
                    TranslationContext.GetRawCSharpReturnType(original, RawRoslynTypeReason.SyntaxDispatch),
                    TranslationContext.GetRawCSharpReturnType(effectiveMethod, RawRoslynTypeReason.SyntaxDispatch),
                    resolver
                )
            }
            return resolver.GetDeclarationType(effectiveMethod, DeclarationTypeView.Storage)
        }

        func ResolveCallableParameterTypes(
            original IMethodSymbol?,
            projected IMethodSymbol?,
            resolver EffectiveTypeResolver
        ) ImmutableArray[EffectiveType] {
            let wasProjected = projected != nil
            let effectiveMethod = if wasProjected {
                projected
            } else {
                original
            }
            if effectiveMethod == nil {
                return ImmutableArray[EffectiveType].Empty
            }
            let paramBuilder = ImmutableArray.CreateBuilder[EffectiveType](effectiveMethod.Parameters.Length)
            for var i = 0; i < effectiveMethod.Parameters.Length; i++ {
                let effectiveParam = effectiveMethod.Parameters[i]
                let originalParam = if original != nil && i < original.Parameters.Length {
                    original.Parameters[i]
                } else {
                    effectiveParam
                }
                if wasProjected {
                    paramBuilder.Add(
                        this.ComposeProjectedCallableSlotType(
                            originalParam,
                            TranslationContext.GetRawCSharpParameterType(
                                originalParam,
                                RawRoslynTypeReason.SyntaxDispatch
                            ),
                            TranslationContext.GetRawCSharpParameterType(
                                effectiveParam,
                                RawRoslynTypeReason.SyntaxDispatch
                            ),
                            resolver
                        )
                    )
                } else {
                    paramBuilder.Add(resolver.GetDeclarationType(effectiveParam, DeclarationTypeView.Storage))
                }
            }
            return paramBuilder.ToImmutable()
        }

        private func ComposeProjectedCallableSlotType(
            originalSymbol ISymbol,
            originalSlotType ITypeSymbol,
            projectedSlotType ITypeSymbol,
            resolver EffectiveTypeResolver
        ) EffectiveType {
            let declContract = resolver.GetDeclarationType(originalSymbol, DeclarationTypeView.Storage)
            if EffectiveType.HasSameProjectedNullability(originalSlotType, projectedSlotType) {
                return declContract
            }
            var effectiveRoslyn = projectedSlotType
            var candidateKinds = declContract.ProjectionKinds | EffectiveTypeProjectionKind.ProjectedCallableSignature
            if declContract.AcceptsNilInEmittedGSharp &&
                effectiveRoslyn.IsReferenceType &&
                !NullabilityImportAdapter.IsDeclaredNullable(effectiveRoslyn) {
                effectiveRoslyn = NullabilityImportAdapter.WithDeclaredNullable(effectiveRoslyn)
            }
            let hasGSharpOnly = declContract.HasProjection(
                EffectiveTypeProjectionKind.AnalyzerApiRemapping |
                EffectiveTypeProjectionKind.ObliviousContainerStorage |
                EffectiveTypeProjectionKind.ParamsArrayStorage |
                EffectiveTypeProjectionKind.SharedCaptureCell
            )
            let baselineGSharp = if hasGSharpOnly {
                this.typeMapper.MapForInspection(originalSlotType, this.context)
            } else {
                default(GTypeReference?)
            }
            var emitted GTypeReference? = nil
            if hasGSharpOnly {
                emitted = this.typeMapper.MapForInspection(effectiveRoslyn, this.context)
                if declContract.AcceptsNilInEmittedGSharp && emitted != nil && !emitted.IsNullable {
                    emitted = MakeNullable(emitted)
                }
            }
            let acceptsNil = declContract.AcceptsNilInEmittedGSharp || NullabilityImportAdapter.IsDeclaredNullable(
                effectiveRoslyn
            )
            let elementAcceptsNil = declContract.ElementAcceptsNilInEmittedGSharp ||
                ComputeArrayElementAcceptsNil(effectiveRoslyn, emitted)
            return EffectiveType.Create(
                originalSlotType,
                originalSlotType,
                effectiveRoslyn,
                emitted,
                baselineGSharp,
                candidateKinds,
                acceptsNil,
                elementAcceptsNil,
                projectedSlotType,
                hasGSharpObliviousCandidate: declContract.HasProjection(
                    EffectiveTypeProjectionKind.ObliviousContainerStorage
                ),
                inspectionMapper: resolver
            )
        }

        func ComputeProjectedCollectionType(
            collection CollectionExpressionSyntax,
            target INamedTypeSymbol
        ) INamedTypeSymbol? -> this.TryGetManagedReferenceArrayProjectedCollectionTypeCore(collection, target)

        func ComputeProjectedInitializerType(initializer ExpressionSyntax) ITypeSymbol? ->
        this.GetManagedReferenceArrayProjectedInitializerType(initializer)

        shared {
            private func ComputeArrayElementAcceptsNil(roslynType ITypeSymbol?, emittedType GTypeReference?) bool -> (
                roslynType is IArrayTypeSymbol arr && NullabilityImportAdapter.IsElementDeclaredNullable(arr)
            ) ||
                (emittedType is ArrayTypeReference emittedArr && emittedArr.ElementType.IsNullable)
        }
    }
}
