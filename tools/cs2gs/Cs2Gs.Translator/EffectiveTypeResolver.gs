// <copyright file="EffectiveTypeResolver.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable

/// Internal bridge implemented by `CSharpToGSharpTranslator.DeclarationVisitor`
/// so (cref:EffectiveTypeResolver) computes declaration, expression, converted,
/// argument, and callable effective types while owning all memoization,
/// overlay-epoch versioning, and body-scope cache lifetimes (ADR-0233 D1–D3).
internal interface IEffectiveTypeHost {
    prop State DocumentTranslationState {
        get;
    }
    prop Context TranslationContext {
        get;
    }
    prop TypeMapper CSharpTypeMapper {
        get;
    }

    func ComputeDeclarationType(symbol ISymbol, view DeclarationTypeView, resolver EffectiveTypeResolver) EffectiveType;

    func ComputeExpressionType(expression ExpressionSyntax, resolver EffectiveTypeResolver) EffectiveType;

    func ComputeConvertedType(expression ExpressionSyntax, resolver EffectiveTypeResolver) EffectiveType;

    func ComputeArgumentType(argument ExpressionSyntax, resolver EffectiveTypeResolver) EffectiveType;

    func ComputeProjectedCallable(call ExpressionSyntax, resolver EffectiveTypeResolver) ProjectedCallable;

    func ResolveCallableReturnType(
        original IMethodSymbol?,
        projected IMethodSymbol?,
        resolver EffectiveTypeResolver
    ) EffectiveType;

    func ResolveCallableParameterTypes(
        original IMethodSymbol?,
        projected IMethodSymbol?,
        resolver EffectiveTypeResolver
    ) ImmutableArray[EffectiveType];

    func ComputeProjectedCollectionType(
        collection CollectionExpressionSyntax,
        target INamedTypeSymbol
    ) INamedTypeSymbol?;

    func ComputeProjectedInitializerType(initializer ExpressionSyntax) ITypeSymbol?;

    func ComputeDeclarationStorageGSharpType(symbol ISymbol, location Location?, inspectionOnly bool) GTypeReference?;
}

/// Canonical effective-type query funnel for `Cs2Gs.Translator` (ADR-0233).
///
/// Unifies all seven translator projection families behind one memoized,
/// overlay-epoch-versioned, inspection-pure query surface composed above
/// (cref:NullabilityImportAdapter).
internal class EffectiveTypeResolver : IInspectionTypeMapper, IProjectedCallableResolver {
    private let host IEffectiveTypeHost
    private let declarationCache Dictionary[DeclarationCacheKey, CachedEffectiveType] =
    Dictionary[DeclarationCacheKey, CachedEffectiveType](DeclarationCacheKeyComparer.Instance)
    private let inProgressDeclarations HashSet[DeclarationCacheKey] = HashSet[DeclarationCacheKey](
        DeclarationCacheKeyComparer.Instance
    )
    private let expressionCache Dictionary[ExpressionSyntax, CachedEffectiveType] =
    Dictionary[ExpressionSyntax, CachedEffectiveType](ReferenceEqualityComparer.Instance)
    private let convertedCache Dictionary[ExpressionSyntax, CachedEffectiveType] =
    Dictionary[ExpressionSyntax, CachedEffectiveType](ReferenceEqualityComparer.Instance)
    private let argumentCache Dictionary[ExpressionSyntax, CachedEffectiveType] =
    Dictionary[ExpressionSyntax, CachedEffectiveType](ReferenceEqualityComparer.Instance)
    private let inProgressExpressions HashSet[ExpressionSyntax] = HashSet[ExpressionSyntax](
        ReferenceEqualityComparer.Instance
    )
    private var cachedBodyScope SyntaxNode?
    private var cycleHits int32

    init(host IEffectiveTypeHost) {
        this.host = host
    }

    /// Gets the current document overlay epoch version.
    internal prop OverlayEpochVersion int64 -> this.host.State.OverlayEpoch.Version

    /// Gets the number of entries currently held in the document-scoped declaration cache.
    internal prop DeclarationCacheCount int32 -> this.declarationCache.Count

    /// Gets the number of entries currently held in the body-scoped expression cache.
    internal prop ExpressionCacheCount int32 -> this.expressionCache.Count

    /// Maps a Roslyn type purely for inspection without mutating imports,
    /// anonymous data-class registrations, or diagnostics (ADR-0233 D3).
    func MapTypeForInspection(type ITypeSymbol) GTypeReference? ->
    this.host.TypeMapper.MapForInspection(type, this.host.Context)

    /// Lazily resolves (cref:ProjectedCallable.EffectiveReturnType) on demand.
    func ResolveCallableReturnType(original IMethodSymbol?, projected IMethodSymbol?) EffectiveType ->
    this.host.ResolveCallableReturnType(original, projected, this)

    /// Lazily resolves (cref:ProjectedCallable.EffectiveParameterTypes) on demand.
    func ResolveCallableParameterTypes(original IMethodSymbol?, projected IMethodSymbol?) ImmutableArray[
        EffectiveType
    ] ->
    this.host.ResolveCallableParameterTypes(original, projected, this)

    /// Returns the effective G# declaration type of a local, parameter, field,
    /// property, event, range variable, captured cell, or method return (ADR-0233 D1).
    @EffectiveTypeFunnel("Canonical declaration effective-type funnel entry point")
    internal func GetDeclarationType(
        symbol ISymbol?,
        view DeclarationTypeView = DeclarationTypeView.Storage
    ) EffectiveType {
        if symbol == nil {
            return EffectiveType.Empty
        }
        let key = DeclarationCacheKey(symbol, view)
        let epoch = this.host.State.OverlayEpoch.Version
        let isInProgressLocal = symbol is ILocalSymbol inProgressLocal &&
            this.host.State.ManagedReferenceArrayProjectedLocalTypeInProgress.Contains(inProgressLocal)
        if !isInProgressLocal && this.declarationCache.TryGetValue(key, out var cached) && cached.Epoch == epoch {
            return cached.Result
        }
        if !this.inProgressDeclarations.Add(key) {
            this.cycleHits++
            let raw = this.host.Context.GetRawCSharpDeclarationType(symbol, RawRoslynTypeReason.SyntaxDispatch)
            return EffectiveType.Create(
                raw,
                raw,
                raw,
                nil,
                nil,
                EffectiveTypeProjectionKind.None,
                raw != nil && NullabilityImportAdapter.IsDeclaredNullable(raw),
                raw is IArrayTypeSymbol arr && NullabilityImportAdapter.IsElementDeclaredNullable(arr),
                inspectionMapper: this
            )
        }
        let cycleHitsBefore = this.cycleHits
        try {
            let result = this.host.ComputeDeclarationType(symbol, view, this)
            if this.cycleHits == cycleHitsBefore && this.CanCommitDeclarationResult(symbol) {
                this.declarationCache[key] = CachedEffectiveType(this.host.State.OverlayEpoch.Version, result)
            }
            return result
        } finally {
            this.inProgressDeclarations.Remove(key)
        }
    }

    /// Returns the effective value type of [`expression`](paramref) in emitted G# (ADR-0233 D1).
    @EffectiveTypeFunnel("Canonical expression effective-type funnel entry point")
    internal func GetExpressionType(expression ExpressionSyntax?) EffectiveType {
        if expression == nil {
            return EffectiveType.Empty
        }
        this.EnsureBodyCacheCurrent()
        let epoch = this.host.State.OverlayEpoch.Version
        if this.expressionCache.TryGetValue(expression, out var cached) && cached.Epoch == epoch {
            return cached.Result
        }
        if !this.inProgressExpressions.Add(expression) {
            this.cycleHits++
            let raw = this.host.Context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.SyntaxDispatch)
            let baseline = raw ??
                this.host.Context.GetRawCSharpConvertedType(expression, RawRoslynTypeReason.SyntaxDispatch)
            return EffectiveType.Create(
                raw,
                baseline,
                baseline,
                nil,
                nil,
                EffectiveTypeProjectionKind.None,
                baseline != nil && NullabilityImportAdapter.IsDeclaredNullable(baseline),
                baseline is IArrayTypeSymbol arr && NullabilityImportAdapter.IsElementDeclaredNullable(arr),
                inspectionMapper: this
            )
        }
        let cycleHitsBefore = this.cycleHits
        try {
            let result = this.host.ComputeExpressionType(expression, this)
            if this.cycleHits == cycleHitsBefore && this.CanCommitMemoizedResult() {
                this.expressionCache[expression] = CachedEffectiveType(this.host.State.OverlayEpoch.Version, result)
            }
            return result
        } finally {
            this.inProgressExpressions.Remove(expression)
        }
    }

    /// Returns the effective converted/target type when Roslyn converts [`expression`](paramref) (ADR-0233 D1).
    @EffectiveTypeFunnel("Canonical converted effective-type funnel entry point")
    internal func GetConvertedType(expression ExpressionSyntax?) EffectiveType {
        if expression == nil {
            return EffectiveType.Empty
        }
        this.EnsureBodyCacheCurrent()
        let epoch = this.host.State.OverlayEpoch.Version
        if this.convertedCache.TryGetValue(expression, out var cached) && cached.Epoch == epoch {
            return cached.Result
        }
        let result = this.host.ComputeConvertedType(expression, this)
        if this.CanCommitMemoizedResult() {
            this.convertedCache[expression] = CachedEffectiveType(this.host.State.OverlayEpoch.Version, result)
        }
        return result
    }

    /// Returns the effective value type of a call, collection, or assignment argument (ADR-0233 D1).
    @EffectiveTypeFunnel("Canonical argument effective-type funnel entry point")
    internal func GetArgumentType(argument ExpressionSyntax?) EffectiveType {
        if argument == nil {
            return EffectiveType.Empty
        }
        this.EnsureBodyCacheCurrent()
        let epoch = this.host.State.OverlayEpoch.Version
        if this.argumentCache.TryGetValue(argument, out var cached) && cached.Epoch == epoch {
            return cached.Result
        }
        let result = this.host.ComputeArgumentType(argument, this)
        if this.CanCommitMemoizedResult() {
            this.argumentCache[argument] = CachedEffectiveType(this.host.State.OverlayEpoch.Version, result)
        }
        return result
    }

    /// Returns the projected callable signature and effective return/parameter types
    /// for an invocation or object creation (ADR-0233 D1).
    @EffectiveTypeFunnel("Canonical projected callable funnel entry point")
    internal func GetProjectedCallable(call ExpressionSyntax?) ProjectedCallable {
        if call == nil {
            return ProjectedCallable.Empty
        }
        return this.host.ComputeProjectedCallable(call, this)
    }

    /// Projects a collection expression against an explicit target type, returning
    /// `nil` whenever the projected collection equals [`target`](paramref) (ADR-0233 D1 / #4570).
    @EffectiveTypeFunnel("Collection expression target projection funnel entry point")
    internal func TryGetProjectedCollectionType(
        collection CollectionExpressionSyntax,
        target INamedTypeSymbol
    ) INamedTypeSymbol? -> this
        .host
        .ComputeProjectedCollectionType(collection, target)

    /// Resolves the managed-reference projected initializer type for an alias chain
    /// while preserving `#5962` raw alias-path compression invariants.
    @EffectiveTypeFunnel("Initializer alias-chain projection funnel entry point")
    internal func GetProjectedInitializerType(initializer ExpressionSyntax) ITypeSymbol? ->
    this.host.ComputeProjectedInitializerType(initializer)

    /// Computes the exact emitted G# storage type for a declaration at an emission site
    /// (allowing import tracking and anonymous-shape registration), sharing the exact
    /// same decision logic as (cref:GetDeclarationType) (ADR-0233 D3 / #6053).
    @EffectiveTypeFunnel("Emission-time declaration storage G# type materialization")
    internal func MaterializeDeclarationStorageType(symbol ISymbol, location Location?) GTypeReference? ->
    this.host.ComputeDeclarationStorageGSharpType(symbol, location, inspectionOnly: false)

    /// Records a projected local type overlay through the funnel (bumping overlay epoch).
    @EffectiveTypeFunnel("Projected local overlay mutation")
    internal func SetProjectedLocalType(local ILocalSymbol, projectedType ITypeSymbol?) {
        this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedLocalType[local] = projectedType
    }

    /// Removes a projected local type overlay through the funnel (bumping overlay epoch).
    @EffectiveTypeFunnel("Projected local overlay removal")
    internal func RemoveProjectedLocalType(local ILocalSymbol) bool ->
    this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedLocalType.Remove(local)

    /// Reads a recorded projected local type overlay through the funnel.
    @EffectiveTypeFunnel("Projected local overlay read")
    internal func TryGetProjectedLocalType(local ILocalSymbol, out projectedType ITypeSymbol?) bool ->
    this
        .host
        .State
        .ManagedReferenceArrayNullable
        .ManagedReferenceArrayProjectedLocalType
        .TryGetValue(local, out projectedType)

    /// Reports whether a projected local type overlay is recorded through the funnel.
    @EffectiveTypeFunnel("Projected local overlay check")
    internal func ContainsProjectedLocalType(local ILocalSymbol) bool ->
    this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedLocalType.ContainsKey(local)

    /// Gets the number of recorded projected local type overlays through the funnel.
    @EffectiveTypeFunnel("Projected local overlay count")
    internal prop ProjectedLocalTypeCount int32 ->
    this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedLocalType.Count

    /// Enumerates recorded projected local overlay keys through the funnel.
    @EffectiveTypeFunnel("Projected local overlay key enumeration")
    internal func GetProjectedLocalTypeKeys() IEnumerable[ILocalSymbol] ->
    this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedLocalType.Keys

    /// Records a projected query range-variable overlay through the funnel.
    @EffectiveTypeFunnel("Projected query binding overlay mutation")
    internal func SetProjectedQueryBindingType(symbol ISymbol, projectedType ITypeSymbol) {
        this.host.State.ProjectedQueryBindingType[symbol] = projectedType
    }

    /// Reads a recorded projected query range-variable overlay through the funnel.
    @EffectiveTypeFunnel("Projected query binding overlay read")
    internal func TryGetProjectedQueryBindingType(symbol ISymbol, out projectedType ITypeSymbol) bool ->
    this.host.State.ProjectedQueryBindingType.TryGetValue(symbol, out projectedType)

    /// Reports whether a projected query range-variable overlay is recorded through the funnel.
    @EffectiveTypeFunnel("Projected query binding overlay check")
    internal func ContainsProjectedQueryBindingType(symbol ISymbol) bool ->
    this.host.State.ProjectedQueryBindingType.ContainsKey(symbol)

    /// Gets the number of recorded projected query binding overlays through the funnel.
    @EffectiveTypeFunnel("Projected query binding overlay count")
    internal prop ProjectedQueryBindingTypeCount int32 ->
    this.host.State.ProjectedQueryBindingType.Count

    /// Enumerates recorded projected query binding overlay keys through the funnel.
    @EffectiveTypeFunnel("Projected query binding overlay key enumeration")
    internal func GetProjectedQueryBindingKeys() IEnumerable[ISymbol] ->
    this.host.State.ProjectedQueryBindingType.Keys

    /// Records a projected lambda-parameter overlay through the funnel.
    @EffectiveTypeFunnel("Projected callable parameter overlay mutation")
    internal func SetProjectedCallableParameterType(parameter IParameterSymbol, projectedType ITypeSymbol) {
        this.host.State.ProjectedCallableParameterType[parameter] = projectedType
    }

    /// Reads a recorded projected lambda-parameter overlay through the funnel.
    @EffectiveTypeFunnel("Projected callable parameter overlay read")
    internal func TryGetProjectedCallableParameterType(
        parameter IParameterSymbol,
        out projectedType ITypeSymbol
    ) bool ->
    this.host.State.ProjectedCallableParameterType.TryGetValue(parameter, out projectedType)

    /// Removes a projected lambda-parameter overlay through the funnel.
    @EffectiveTypeFunnel("Projected callable parameter overlay removal")
    internal func RemoveProjectedCallableParameterType(parameter IParameterSymbol) bool ->
    this.host.State.ProjectedCallableParameterType.Remove(parameter)

    /// Records a parameter's emitted G# storage type through the funnel.
    @EffectiveTypeFunnel("Emitted parameter storage type mutation")
    internal func SetEmittedParameterType(parameter IParameterSymbol, storageType GTypeReference) {
        this.host.State.EmittedParameterTypes[parameter] = storageType
    }

    /// Reads a parameter's emitted G# storage type through the funnel.
    @EffectiveTypeFunnel("Emitted parameter storage type read")
    internal func TryGetEmittedParameterType(parameter IParameterSymbol, out storageType GTypeReference) bool ->
    this.host.State.EmittedParameterTypes.TryGetValue(parameter, out storageType)

    /// Records whether an emitted local storage slot accepts nil through the funnel.
    @EffectiveTypeFunnel("Emitted local nil-acceptance overlay mutation")
    internal func SetEmittedLocalStorageAcceptsNil(local ILocalSymbol, acceptsNil bool) {
        this.host.State.EmittedLocalStorageAcceptsNil[local] = acceptsNil
    }

    /// Reads whether an emitted local storage slot accepts nil through the funnel.
    @EffectiveTypeFunnel("Emitted local nil-acceptance overlay read")
    internal func TryGetEmittedLocalStorageAcceptsNil(local ILocalSymbol, out acceptsNil bool) bool ->
    this.host.State.EmittedLocalStorageAcceptsNil.TryGetValue(local, out acceptsNil)

    /// Records whether an emitted local is G#-nullable under analyzer API mode through the funnel.
    @EffectiveTypeFunnel("Emitted local analyzer-API nullability overlay mutation")
    internal func SetEmittedLocalGSharpNullability(local ILocalSymbol, isNullable bool) {
        this.host.State.EmittedLocalGSharpNullability[local] = isNullable
    }

    /// Reads whether an emitted local is G#-nullable under analyzer API mode through the funnel.
    @EffectiveTypeFunnel("Emitted local analyzer-API nullability overlay read")
    internal func TryGetEmittedLocalGSharpNullability(local ILocalSymbol, out isNullable bool) bool ->
    this.host.State.EmittedLocalGSharpNullability.TryGetValue(local, out isNullable)

    /// Reads cached nilable-only-in-emitted-G# local state through the funnel.
    @EffectiveTypeFunnel("Emitted nilable-only local cache read")
    internal func TryGetNilableOnlyInEmittedGSharpLocal(local ILocalSymbol, out value bool) bool ->
    this.host.State.NilableOnlyInEmittedGSharpLocals.TryGetValue(local, out value)

    /// Records cached nilable-only-in-emitted-G# local state through the funnel.
    @EffectiveTypeFunnel("Emitted nilable-only local cache mutation")
    internal func SetNilableOnlyInEmittedGSharpLocal(local ILocalSymbol, value bool) {
        this.host.State.NilableOnlyInEmittedGSharpLocals[local] = value
    }

    /// Reads cached nilable-only-in-emitted-G# node state through the funnel.
    @EffectiveTypeFunnel("Emitted nilable-only node cache read")
    internal func TryGetNilableOnlyInEmittedGSharpNode(node SyntaxNode, out value bool) bool ->
    this.host.State.NilableOnlyInEmittedGSharpNodes.TryGetValue(node, out value)

    /// Records cached nilable-only-in-emitted-G# node state through the funnel.
    @EffectiveTypeFunnel("Emitted nilable-only node cache mutation")
    internal func SetNilableOnlyInEmittedGSharpNode(node SyntaxNode, value bool) {
        this.host.State.NilableOnlyInEmittedGSharpNodes[node] = value
    }

    /// Reads cached Rule (a) fresh-local-array promotion state through the funnel.
    @EffectiveTypeFunnel("Local array repair Rule (a) cache read")
    internal func TryGetFreshLocalArrayPromotedToNullableElement(local ILocalSymbol, out value bool) bool ->
    this.host.State.FreshLocalArrayPromotedToNullableElement.TryGetValue(local, out value)

    /// Records cached Rule (a) fresh-local-array promotion state through the funnel.
    @EffectiveTypeFunnel("Local array repair Rule (a) cache mutation")
    internal func SetFreshLocalArrayPromotedToNullableElement(local ILocalSymbol, value bool) {
        this.host.State.FreshLocalArrayPromotedToNullableElement[local] = value
    }

    /// Reads cached Rule (b) enumerate-only local array state through the funnel.
    @EffectiveTypeFunnel("Local array repair Rule (b) cache read")
    internal func TryGetEnumerateOnlyNullableElementArrayLocal(local ILocalSymbol, out value bool) bool ->
    this.host.State.EnumerateOnlyNullableElementArrayLocal.TryGetValue(local, out value)

    /// Records cached Rule (b) enumerate-only local array state through the funnel.
    @EffectiveTypeFunnel("Local array repair Rule (b) cache mutation")
    internal func SetEnumerateOnlyNullableElementArrayLocal(local ILocalSymbol, value bool) {
        this.host.State.EnumerateOnlyNullableElementArrayLocal[local] = value
    }

    /// Reads cached mapped array element shape through the funnel.
    @EffectiveTypeFunnel("Mapped array element cache read")
    internal func TryGetMappedArrayElement(elementType ITypeSymbol, out mapped GTypeReference?) bool ->
    this.host.State.ManagedReferenceArrayNullable.MappedArrayElementByElementType.TryGetValue(elementType, out mapped)

    /// Records cached mapped array element shape through the funnel.
    @EffectiveTypeFunnel("Mapped array element cache mutation")
    internal func SetMappedArrayElement(elementType ITypeSymbol, mapped GTypeReference?) {
        this.host.State.ManagedReferenceArrayNullable.MappedArrayElementByElementType[elementType] = mapped
    }

    /// Reads cached projected composite expression type through the funnel.
    @EffectiveTypeFunnel("Projected composite type cache read")
    internal func TryGetProjectedCompositeType(expression ExpressionSyntax, out projected ITypeSymbol?) bool ->
    this
        .host
        .State
        .ManagedReferenceArrayNullable
        .ManagedReferenceArrayProjectedCompositeType
        .TryGetValue(expression, out projected)

    /// Records cached projected composite expression type through the funnel.
    @EffectiveTypeFunnel("Projected composite type cache mutation")
    internal func SetProjectedCompositeType(expression ExpressionSyntax, projected ITypeSymbol?) {
        this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedCompositeType[expression] =
        projected
    }

    /// Reads cached projected method by call expression through the funnel.
    @EffectiveTypeFunnel("Projected method-by-call cache read")
    internal func TryGetProjectedMethodByCall(call ExpressionSyntax, out method IMethodSymbol?) bool ->
    this
        .host
        .State
        .ManagedReferenceArrayNullable
        .ManagedReferenceArrayProjectedMethodByCall
        .TryGetValue(call, out method)

    /// Reads cached projected method ignoring overlay epoch during speculative recursion.
    @EffectiveTypeFunnel("Projected method-by-call unversioned cache read")
    internal func TryGetProjectedMethodByCallUnversioned(call ExpressionSyntax, out method IMethodSymbol?) bool ->
    this
        .host
        .State
        .ManagedReferenceArrayNullable
        .ManagedReferenceArrayProjectedMethodByCall
        .TryGetUnversionedValue(call, out method)

    /// Adds a new projected method-by-call cache entry through the funnel.
    @EffectiveTypeFunnel("Projected method-by-call cache add")
    internal func AddProjectedMethodByCall(call ExpressionSyntax, method IMethodSymbol?) {
        this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedMethodByCall.Add(call, method)
    }

    /// Records cached projected method by call expression through the funnel.
    @EffectiveTypeFunnel("Projected method-by-call cache mutation")
    internal func SetProjectedMethodByCall(call ExpressionSyntax, method IMethodSymbol?) {
        this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedMethodByCall[call] = method
    }

    /// Removes cached projected method by call expression through the funnel.
    @EffectiveTypeFunnel("Projected method-by-call cache removal")
    internal func RemoveProjectedMethodByCall(call ExpressionSyntax) bool ->
    this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedMethodByCall.Remove(call)

    /// Gets the current count of cached projected methods by call through the funnel.
    @EffectiveTypeFunnel("Projected method-by-call cache count")
    internal func GetProjectedMethodByCallCount() int32 ->
    this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedMethodByCall.Count

    /// Reads cached method projection eligibility through the funnel.
    @EffectiveTypeFunnel("Method projection eligibility cache read")
    internal func TryGetMethodProjectionEligibility(method IMethodSymbol, out eligible bool) bool ->
    this.host.State.ManagedReferenceArrayNullable.MethodProjectionEligibility.TryGetValue(method, out eligible)

    /// Records cached method projection eligibility through the funnel.
    @EffectiveTypeFunnel("Method projection eligibility cache mutation")
    internal func SetMethodProjectionEligibility(method IMethodSymbol, eligible bool) {
        this.host.State.ManagedReferenceArrayNullable.MethodProjectionEligibility[method] = eligible
    }

    /// Gets the number of projected base-type calculations currently in progress through the funnel.
    @EffectiveTypeFunnel("Projected base-type in-progress count")
    internal prop ProjectedBaseTypesInProgressCount int32 ->
    this.host.State.ManagedReferenceArrayNullable.ProjectedBaseTypesInProgress.Count

    /// Begins tracking an in-progress projected base-type calculation through the funnel.
    @EffectiveTypeFunnel("Projected base-type in-progress add")
    internal func AddProjectedBaseTypeInProgress(type INamedTypeSymbol) bool ->
    this.host.State.ManagedReferenceArrayNullable.ProjectedBaseTypesInProgress.Add(type)

    /// Ends tracking an in-progress projected base-type calculation through the funnel.
    @EffectiveTypeFunnel("Projected base-type in-progress remove")
    internal func RemoveProjectedBaseTypeInProgress(type INamedTypeSymbol) bool ->
    this.host.State.ManagedReferenceArrayNullable.ProjectedBaseTypesInProgress.Remove(type)

    /// Reports whether a projected base-type calculation is in progress for [`type`](paramref).
    @EffectiveTypeFunnel("Projected base-type in-progress check")
    internal func ContainsProjectedBaseTypeInProgress(type INamedTypeSymbol) bool ->
    this.host.State.ManagedReferenceArrayNullable.ProjectedBaseTypesInProgress.Contains(type)

    /// Captures the current speculative projection keys before a base-type trial (ADR-0233 D3).
    @EffectiveTypeFunnel("Transactional speculative projection snapshot")
    internal func CaptureSpeculativeProjectionSnapshot() SpeculativeProjectionSnapshot -> SpeculativeProjectionSnapshot(
        HashSet[ExpressionSyntax](
            this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedMethodByCall.Keys,
            ReferenceEqualityComparer.Instance
        ),
        HashSet[ExpressionSyntax](
            this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedCompositeType.Keys,
            ReferenceEqualityComparer.Instance
        ),
        HashSet[ILocalSymbol](
            this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedLocalType.Keys,
            SymbolEqualityComparer.Default
        )
    )

    /// Rolls back speculative projection entries added since [`snapshot`](paramref) (ADR-0233 D3).
    @EffectiveTypeFunnel("Transactional speculative projection rollback")
    internal func RollbackSpeculativeProjections(snapshot SpeculativeProjectionSnapshot) {
        let methodByCall = this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedMethodByCall
        for key in System.Linq.Enumerable.ToArray(methodByCall.Keys) {
            if !snapshot.PreExistingCalls.Contains(key) {
                methodByCall.Remove(key)
            }
        }
        let composite = this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedCompositeType
        for key in System.Linq.Enumerable.ToArray(composite.Keys) {
            if !snapshot.PreExistingComposites.Contains(key) {
                composite.Remove(key)
            }
        }
        let localTypes = this.host.State.ManagedReferenceArrayNullable.ManagedReferenceArrayProjectedLocalType
        for key in System.Linq.Enumerable.ToArray(localTypes.Keys) {
            if !snapshot.PreExistingLocals.Contains(key) {
                localTypes.Remove(key)
            }
        }
        this.ClearBodyCaches()
    }

    internal struct SpeculativeProjectionSnapshot {
        init(
            preExistingCalls HashSet[ExpressionSyntax],
            preExistingComposites HashSet[ExpressionSyntax],
            preExistingLocals HashSet[ILocalSymbol]
        ) {
            this.PreExistingCalls = preExistingCalls
            this.PreExistingComposites = preExistingComposites
            this.PreExistingLocals = preExistingLocals
        }

        prop PreExistingCalls HashSet[ExpressionSyntax] {
            get;
        }
        prop PreExistingComposites HashSet[ExpressionSyntax] {
            get;
        }
        prop PreExistingLocals HashSet[ILocalSymbol] {
            get;
        }
    }

    /// Gets the compilation-wide projected base-type index through the funnel.
    @EffectiveTypeFunnel("Projected base-type index read")
    internal func GetProjectedBaseIndex() ProjectedBaseCompilationIndex? ->
    this.host.State.ManagedReferenceArrayNullable.ProjectedBaseIndex

    /// Sets the compilation-wide projected base-type index through the funnel.
    @EffectiveTypeFunnel("Projected base-type index mutation")
    internal func SetProjectedBaseIndex(index ProjectedBaseCompilationIndex?) {
        this.host.State.ManagedReferenceArrayNullable.ProjectedBaseIndex = index
    }

    /// Clears body-scoped expression caches explicitly.
    internal func ClearBodyCaches() {
        this.expressionCache.Clear()
        this.convertedCache.Clear()
        this.argumentCache.Clear()
    }

    private func EnsureBodyCacheCurrent() {
        let activeScope = this.host.State.CurrentBodyScope
        if !object.ReferenceEquals(this.cachedBodyScope, activeScope) {
            this.expressionCache.Clear()
            this.convertedCache.Clear()
            this.argumentCache.Clear()
            this.cachedBodyScope = activeScope
        }
    }

    private func CanCommitMemoizedResult() bool ->
    this.host.State.ManagedReferenceArrayProjectedCallsInProgress.Count == 0

    private func CanCommitDeclarationResult(symbol ISymbol) bool ->
    this.CanCommitMemoizedResult() &&
        !(
            symbol is ILocalSymbol local &&
                this.host.State.ManagedReferenceArrayProjectedLocalTypeInProgress.Contains(local)
        )

    private struct CachedEffectiveType {
        init(epoch int64, result EffectiveType) {
            this.Epoch = epoch
            this.Result = result
        }

        prop Epoch int64 {
            get;
        }

        prop Result EffectiveType {
            get;
        }
    }

    private struct DeclarationCacheKey {
        init(symbol ISymbol, view DeclarationTypeView) {
            this.Symbol = symbol
            this.View = view
        }

        prop Symbol ISymbol {
            get;
        }

        prop View DeclarationTypeView {
            get;
        }
    }

    private class DeclarationCacheKeyComparer : IEqualityComparer[DeclarationCacheKey] {
        func Equals(x DeclarationCacheKey, y DeclarationCacheKey) bool ->
        x.View == y.View && SymbolEqualityComparer.IncludeNullability.Equals(x.Symbol, y.Symbol)

        func GetHashCode(obj DeclarationCacheKey) int32 ->
        HashCode.Combine(SymbolEqualityComparer.IncludeNullability.GetHashCode(obj.Symbol), int32(obj.View))

        shared {
            internal let Instance DeclarationCacheKeyComparer = DeclarationCacheKeyComparer()
        }
    }
}
