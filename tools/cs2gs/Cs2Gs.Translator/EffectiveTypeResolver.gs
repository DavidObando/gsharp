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

    /// Records a projected query range-variable overlay through the funnel.
    @EffectiveTypeFunnel("Projected query binding overlay mutation")
    internal func SetProjectedQueryBindingType(symbol ISymbol, projectedType ITypeSymbol) {
        this.host.State.ProjectedQueryBindingType[symbol] = projectedType
    }

    /// Records a projected lambda-parameter overlay through the funnel.
    @EffectiveTypeFunnel("Projected callable parameter overlay mutation")
    internal func SetProjectedCallableParameterType(parameter IParameterSymbol, projectedType ITypeSymbol) {
        this.host.State.ProjectedCallableParameterType[parameter] = projectedType
    }

    /// Removes a projected lambda-parameter overlay through the funnel.
    @EffectiveTypeFunnel("Projected callable parameter overlay removal")
    internal func RemoveProjectedCallableParameterType(parameter IParameterSymbol) bool ->
    this.host.State.ProjectedCallableParameterType.Remove(parameter)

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
