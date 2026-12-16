// <copyright file="EffectiveTypeFunnelAnalyzerTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers.Tests

import GSharp.InternalAnalyzers
import System.Threading.Tasks
import Xunit

/// GSA0010 (ADR-0233 Phase 3): flags direct unprojected Roslyn type reads
/// (`GetTypeInfo`, `TypeInfo.Type`/`ConvertedType`, `IOperation.Type`, raw
/// declaration-symbol `.Type`/`.ReturnType`) and raw projection-table reads/writes
/// in `Cs2Gs.Translator` outside members marked `[EffectiveTypeFunnel]`.
class EffectiveTypeFunnelAnalyzerTests {
    private const Preamble = `package Microsoft.CodeAnalysis

internal class SyntaxNode { }
internal class SemanticModel {
    func GetTypeInfo(node SyntaxNode) TypeInfo -> default(TypeInfo)
}

internal shared class ModelExtensions {
    func GetTypeInfo(model SemanticModel, node SyntaxNode) TypeInfo -> default(TypeInfo)
}

internal open class ITypeSymbol { }
internal class IArrayTypeSymbol : ITypeSymbol {
    prop ElementType ITypeSymbol -> ITypeSymbol()
}
internal class INamedTypeSymbol : ITypeSymbol {
    prop TypeArguments[]ITypeSymbol -> []ITypeSymbol{}
}

internal struct TypeInfo {
    prop Type ITypeSymbol? -> nil
    prop ConvertedType ITypeSymbol? -> nil
}

internal interface IOperation {
    prop Type ITypeSymbol? { get; }
}

internal interface IConversionOperation : IOperation { }
internal interface ICollectionExpressionOperation : IOperation { }

internal interface ISymbol { }
internal interface ILocalSymbol : ISymbol {
    prop Type ITypeSymbol { get; }
}
internal interface IParameterSymbol : ISymbol {
    prop Type ITypeSymbol { get; }
}
internal interface IFieldSymbol : ISymbol {
    prop Type ITypeSymbol { get; }
}
internal interface IPropertySymbol : ISymbol {
    prop Type ITypeSymbol { get; }
}
internal interface IEventSymbol : ISymbol {
    prop Type ITypeSymbol { get; }
}
internal interface IMethodSymbol : ISymbol {
    prop ReturnType ITypeSymbol { get; }
}

// ---8<--- cs2gs:next-compilation-unit ---
package Microsoft.CodeAnalysis.CSharp

import Microsoft.CodeAnalysis

internal shared class CSharpExtensions {
    func GetTypeInfo(model SemanticModel, node SyntaxNode) TypeInfo -> default(TypeInfo)
}

// ---8<--- cs2gs:next-compilation-unit ---
package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import System
import System.Collections.Generic

@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method | AttributeTargets.Constructor, Inherited: false)
internal class EffectiveTypeFunnelAttribute : Attribute {
    init(reason string) {
        Reason = reason
    }
    prop Reason string { get; }
}

internal enum RawRoslynTypeReason {
    OverloadResolution = 0,
    SyntaxDispatch = 2,
    PrePassAnalysis = 6
}

internal struct EffectiveType {
    prop EffectiveRoslynType ITypeSymbol? -> nil
}

internal class TranslationContext {
    func GetTypeInfo(node SyntaxNode) TypeInfo -> default(TypeInfo)

    @EffectiveTypeFunnel("Audited raw escape hatch")
    func GetRawCSharpExpressionType(node SyntaxNode, reason RawRoslynTypeReason) ITypeSymbol? -> nil

    @EffectiveTypeFunnel("Audited raw escape hatch")
    func GetRawCSharpDeclarationType(symbol ISymbol, reason RawRoslynTypeReason) ITypeSymbol? -> nil
}

internal class EffectiveTypeResolver {
    @EffectiveTypeFunnel("Funnel entry point")
    func GetExpressionType(node SyntaxNode) EffectiveType -> default(EffectiveType)

    @EffectiveTypeFunnel("Funnel entry point")
    func GetDeclarationType(symbol ISymbol) EffectiveType -> default(EffectiveType)
}

internal class ManagedReferenceArrayNullableState {
    prop ManagedReferenceArrayProjectedLocalType Dictionary[ILocalSymbol, ITypeSymbol?] ->
        Dictionary[ILocalSymbol, ITypeSymbol?]()
    prop ManagedReferenceArrayProjectedMethodByCall Dictionary[SyntaxNode, IMethodSymbol?] ->
        Dictionary[SyntaxNode, IMethodSymbol?]()
    prop ProjectedBaseIndex object? { get; set; }
}

internal class DocumentTranslationState {
    prop ProjectedCallableParameterType Dictionary[IParameterSymbol, ITypeSymbol] ->
        Dictionary[IParameterSymbol, ITypeSymbol]()
    prop ProjectedQueryBindingType Dictionary[ISymbol, ITypeSymbol] ->
        Dictionary[ISymbol, ITypeSymbol]()
    prop EmittedParameterTypes Dictionary[IParameterSymbol, object] ->
        Dictionary[IParameterSymbol, object]()
    prop EmittedLocalStorageAcceptsNil Dictionary[ILocalSymbol, bool] ->
        Dictionary[ILocalSymbol, bool]()
    prop EmittedLocalGSharpNullability Dictionary[ILocalSymbol, bool] ->
        Dictionary[ILocalSymbol, bool]()
    prop FreshLocalArrayPromotedToNullableElement Dictionary[ILocalSymbol, bool] ->
        Dictionary[ILocalSymbol, bool]()
    prop EnumerateOnlyNullableElementArrayLocal Dictionary[ILocalSymbol, bool] ->
        Dictionary[ILocalSymbol, bool]()
    prop NilableOnlyInEmittedGSharpLocals Dictionary[ILocalSymbol, bool] ->
        Dictionary[ILocalSymbol, bool]()
    prop NilableOnlyInEmittedGSharpNodes Dictionary[SyntaxNode, bool] ->
        Dictionary[SyntaxNode, bool]()
}

internal class ObliviousContainerFlow {
    prop Destinations Dictionary[ISymbol, HashSet[string]] -> Dictionary[ISymbol, HashSet[string]]()
    prop Inferred Dictionary[ISymbol, object] -> Dictionary[ISymbol, object]()
    prop LambdaParameters Dictionary[SyntaxNode, HashSet[string]] -> Dictionary[SyntaxNode, HashSet[string]]()
    prop AnonymousShapePositions Dictionary[string, object] -> Dictionary[string, object]()
    prop FrozenParams HashSet[ISymbol] -> HashSet[ISymbol]()
}

// ---8<--- cs2gs:next-compilation-unit ---
`

    @Fact
    func ReportsGetTypeInfoCallsMethodGroupsAndTypeInfoProperties() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System

internal class Consumer {
    internal func Bypass(ctx TranslationContext, model SemanticModel, node SyntaxNode) bool {
        let infoA = [|ctx.GetTypeInfo(node)|]
        let a = [|infoA.Type|]
        let infoB = [|ModelExtensions.GetTypeInfo(model, node)|]
        let b = [|infoB.ConvertedType|]
        let c = [|CSharpExtensions.GetTypeInfo(model, node)|]
        let d = [|model.GetTypeInfo(node)|]
        let e = [|c.Type|]
        let f = [|d.ConvertedType|]
        let fn Func[SyntaxNode, TypeInfo] = [|ctx.GetTypeInfo|]
        let matched = c is { [|Type: var _|] }
        return a != nil || b != nil || e != nil || f != nil || fn != nil || matched
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            EffectiveTypeFunnelAnalyzer(),
            source,
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010"
        )
    }

    @Fact
    func ReportsIOperationTypeIncludingDerivedInterfacesAndTypeParameters() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis

internal class OpConsumer {
    internal func ReadOps[TOp IOperation](
        op IOperation,
        conv IConversionOperation,
        coll ICollectionExpressionOperation,
        genericOp TOp
    ) bool {
        let a = [|op.Type|]
        let b = [|conv.Type|]
        let c = [|coll.Type|]
        let d = [|genericOp.Type|]
        let e = conv is { [|Type: var _|] }
        return a != nil || b != nil || c != nil || d != nil || e
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            EffectiveTypeFunnelAnalyzer(),
            source,
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010"
        )
    }

    @Fact
    func ReportsRawDeclarationSymbolTypeReadsAndAllowsTypeStructureInspection() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis

internal class DeclConsumer {
    internal func ReadDecls(
        local ILocalSymbol,
        param IParameterSymbol,
        field IFieldSymbol,
        propSym IPropertySymbol,
        evt IEventSymbol,
        method IMethodSymbol,
        arr IArrayTypeSymbol,
        named INamedTypeSymbol
    ) bool {
        let a = [|local.Type|]
        let b = [|param.Type|]
        let c = [|field.Type|]
        let d = [|propSym.Type|]
        let e = [|evt.Type|]
        let f = [|method.ReturnType|]
        // Allowed: type-structure inspection on already-resolved ITypeSymbol values.
        let elem = arr.ElementType
        let args = named.TypeArguments
        return a != nil || b != nil || c != nil || d != nil || e != nil || f != nil || elem != nil || args.Length > 0
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            EffectiveTypeFunnelAnalyzer(),
            source,
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010"
        )
    }

    @Fact
    func ReportsDirectProjectionTableReadsAndWrites() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis

internal class TableConsumer {
    internal func Bypass(
        mra ManagedReferenceArrayNullableState,
        state DocumentTranslationState,
        flow ObliviousContainerFlow,
        local ILocalSymbol
    ) bool {
        let localMap = [|mra.ManagedReferenceArrayProjectedLocalType|]
        let a = localMap.Count
        [|mra.ProjectedBaseIndex = nil|]
        let paramTypes = [|state.EmittedParameterTypes|]
        let b = paramTypes.Count
        let acceptsNil = [|state.EmittedLocalStorageAcceptsNil|]
        let c = acceptsNil.ContainsKey(local)
        let gsNull = [|state.EmittedLocalGSharpNullability|]
        let d = gsNull.Count
        let freshArr = [|state.FreshLocalArrayPromotedToNullableElement|]
        let e = freshArr.Count
        let enumArr = [|state.EnumerateOnlyNullableElementArrayLocal|]
        let f = enumArr.Count
        let queryTypes = [|state.ProjectedQueryBindingType|]
        let g = queryTypes.Count
        let callableTypes = [|state.ProjectedCallableParameterType|]
        let h = callableTypes.Count
        let nilLocals = [|state.NilableOnlyInEmittedGSharpLocals|]
        let i = nilLocals.Count
        let nilNodes = [|state.NilableOnlyInEmittedGSharpNodes|]
        let j = nilNodes.Count
        let dests = [|flow.Destinations|]
        let inferred = [|flow.Inferred|]
        let lambdaParams = [|flow.LambdaParameters|]
        let anonShapes = [|flow.AnonymousShapePositions|]
        let frozenParams = [|flow.FrozenParams|]
        let k = dests.Count + inferred.Count + lambdaParams.Count + anonShapes.Count + frozenParams.Count
        return a + b + d + e + f + g + h + i + j + k > 0 || c
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            EffectiveTypeFunnelAnalyzer(),
            source,
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010"
        )
    }

    @Fact
    func AllowsFunnelAttributedMembersAndEscapeHatchesButChecksUnmarkedSiblings() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis

internal class PartialFunnel {
    @EffectiveTypeFunnel("Explicitly exempt funnel method")
    internal func AllowedFunnelMethod(
        ctx TranslationContext,
        node SyntaxNode,
        local ILocalSymbol,
        op IOperation,
        state DocumentTranslationState
    ) bool {
        let info = ctx.GetTypeInfo(node)
        return info.Type != nil &&
            info.ConvertedType != nil &&
            local.Type != nil &&
            op.Type != nil &&
            state.EmittedLocalStorageAcceptsNil.Count >= 0
    }

    @EffectiveTypeFunnel("Explicitly exempt funnel property")
    internal prop AllowedFunnelProperty bool {
        get {
            let ctx = TranslationContext()
            return ctx.GetTypeInfo(SyntaxNode()).Type != nil
        }
    }

    internal func AllowedConsumer(
        ctx TranslationContext,
        resolver EffectiveTypeResolver,
        node SyntaxNode,
        local ILocalSymbol
    ) bool {
        let eff = resolver.GetExpressionType(node).EffectiveRoslynType
        let decl = resolver.GetDeclarationType(local).EffectiveRoslynType
        let rawExpr = ctx.GetRawCSharpExpressionType(node, RawRoslynTypeReason.SyntaxDispatch)
        let rawDecl = ctx.GetRawCSharpDeclarationType(local, RawRoslynTypeReason.OverloadResolution)
        return eff != nil || decl != nil || rawExpr != nil || rawDecl != nil
    }

    internal func UnmarkedSiblingStillChecked(ctx TranslationContext, node SyntaxNode, local ILocalSymbol) bool {
        let info = [|ctx.GetTypeInfo(node)|]
        let raw = [|info.Type|]
        return raw != nil && [|local.Type|] != nil
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            EffectiveTypeFunnelAnalyzer(),
            source,
            "GSA0010",
            "GSA0010",
            "GSA0010"
        )
    }

    @Fact
    func DoesNotFlagOutsideTranslatorNamespaceAndRejectsSpoofedAttribute() Task {
        let source = Preamble + `package Other.Tool

import Microsoft.CodeAnalysis
import System

@AttributeUsage(AttributeTargets.Method, Inherited: false)
internal class EffectiveTypeFunnelAttribute : Attribute {
    init(reason string) { }
}

internal class NonTranslatorConsumer {
    internal func Allowed(model SemanticModel, node SyntaxNode, local ILocalSymbol, op IOperation) bool {
        return model.GetTypeInfo(node).Type != nil && local.Type != nil && op.Type != nil
    }
}

// ---8<--- cs2gs:next-compilation-unit ---
package Cs2Gs.Translator.SubArea

import Microsoft.CodeAnalysis
import Other.Tool

internal class SpoofedConsumer {
    @Other.Tool.EffectiveTypeFunnel("Spoofed attribute from another namespace must not exempt")
    internal func StillReported(model SemanticModel, node SyntaxNode) bool {
        let info = [|model.GetTypeInfo(node)|]
        return [|info.Type|] != nil
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(EffectiveTypeFunnelAnalyzer(), source, "GSA0010", "GSA0010")
    }

    @Fact
    func ReportsHistoricalRegressionShapesFromPr4545Issue6053AndIssue6264() Task {
        let source = Preamble + `package Cs2Gs.Translator

import Microsoft.CodeAnalysis

internal class HistoricalRegressions {
    // PR #4545: expression consumer reading raw GetTypeInfo instead of EffectiveTypeResolver.
    internal func Pr4545RawConsumer(ctx TranslationContext, expr SyntaxNode) ITypeSymbol? {
        let info = [|ctx.GetTypeInfo(expr)|]
        return [|info.Type|]
    }

    // Issue #6053: capture-cell planning stitching multiple raw declaration-storage tables by hand.
    internal func Issue6053CaptureCellStitch(
        state DocumentTranslationState,
        mra ManagedReferenceArrayNullableState,
        param IParameterSymbol,
        local ILocalSymbol
    ) bool {
        let paramMap = [|state.EmittedParameterTypes|]
        let localNilMap = [|state.EmittedLocalStorageAcceptsNil|]
        let projectedLocals = [|mra.ManagedReferenceArrayProjectedLocalType|]
        return paramMap.ContainsKey(param) || localNilMap.ContainsKey(local) || projectedLocals.ContainsKey(local)
    }

    // Issue #6264: container declaration reading raw local.Type while initializer reads raw ICollectionExpressionOperation.Type.
    internal func Issue6264ContainerInvarianceMismatch(
        local ILocalSymbol,
        collectionOp ICollectionExpressionOperation
    ) bool {
        let declType = [|local.Type|]
        let initType = [|collectionOp.Type|]
        return declType != nil && initType != nil
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(
            EffectiveTypeFunnelAnalyzer(),
            source,
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010",
            "GSA0010"
        )
    }

    @Fact
    func ReportsSameOwnerAutoPropertyReadsAndWritesOnProjectionTableOwner() Task {
        let source = `package Microsoft.CodeAnalysis

internal interface ISymbol { }

// ---8<--- cs2gs:next-compilation-unit ---
package Cs2Gs.Translator

import Microsoft.CodeAnalysis
import System
import System.Collections.Generic

@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method | AttributeTargets.Constructor, Inherited: false)
internal class EffectiveTypeFunnelAttribute : Attribute {
    init(reason string) {
        Reason = reason
    }
    prop Reason string { get; }
}

internal class ObliviousContainerFlow {
    prop Destinations Dictionary[ISymbol, HashSet[string]] { get; }
    prop Inferred Dictionary[ISymbol, object] { get; set; }

    init() {
        this.Destinations = Dictionary[ISymbol, HashSet[string]]()
    }

    @EffectiveTypeFunnel("Explicitly exempt funnel read")
    internal func ExemptCount() int32 -> this.Destinations.Count

    internal func UnmarkedRead() int32 {
        let dests = [|this.Destinations|]
        return dests.Count
    }

    internal func UnmarkedWrite(replacement Dictionary[ISymbol, object]) {
        [|this.Inferred = replacement|]
    }
}
`
        return AnalyzerTestHelper.AssertDiagnosticsAsync(EffectiveTypeFunnelAnalyzer(), source, "GSA0010", "GSA0010")
    }
}
