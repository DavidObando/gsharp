// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.CodeModel.Ast
import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Linq
import System.Reflection
import Xunit

open class Adr0233EffectiveTypeFunnelTests {
    @Fact
    func StrictDelta_UnprojectedShapesAndMixedCandidatesReportWasProjectedFalse() {
        let (resolver, _, _, _, document) = CreateProbe(`
#nullable enable
using System.Collections.Generic;
using Gsharp.Values;
public static class P {
    private static string?[] AlreadyNullable() => new string?[1];
    public static void Run(string?[] nullableArray) {
        List<int> ints = [1, 2];
        long widened = 1;
        var plain = new { Name = "hi", Arr = new string?[1] };
        Sink(nullableArray);
        Sink(ints);
        Sink(widened);
        Sink(plain.Name);
        Sink(AlreadyNullable());
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let collection = Assert.Single(root.DescendantNodes().OfType[CollectionExpressionSyntax]())
        let collectionExpr = resolver.GetExpressionType(collection)
        Assert.Null(collectionExpr.RawRoslynType)
        Assert.NotNull(collectionExpr.BaselineRoslynType)
        Assert.False(collectionExpr.WasProjected)
        Assert.Equal(EffectiveTypeProjectionKind.None, collectionExpr.ProjectionKinds)

        let collectionConverted = resolver.GetConvertedType(collection)
        Assert.False(collectionConverted.WasProjected)
        Assert.Equal(EffectiveTypeProjectionKind.None, collectionConverted.ProjectionKinds)

        let intLiteral = root
            .DescendantNodes()
            .OfType[VariableDeclaratorSyntax]()
            .Single((decl VariableDeclaratorSyntax) -> decl.Identifier.ValueText == "widened")
            .Initializer!!.Value
        let convertedLiteral = resolver.GetConvertedType(intLiteral)
        Assert.Equal(SpecialType.System_Int32, convertedLiteral.RawRoslynType!!.SpecialType)
        Assert.Equal(SpecialType.System_Int64, convertedLiteral.BaselineRoslynType!!.SpecialType)
        Assert.Equal(SpecialType.System_Int64, convertedLiteral.EffectiveRoslynType!!.SpecialType)
        Assert.False(convertedLiteral.WasProjected)

        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(5, sinkArgs.Length)

        let nullableArrayType = resolver.GetExpressionType(sinkArgs[0])
        Assert.False(nullableArrayType.WasProjected)
        Assert.True(nullableArrayType.ElementAcceptsNilInEmittedGSharp)

        let anonNameType = resolver.GetExpressionType(sinkArgs[3])
        Assert.False(anonNameType.WasProjected)

        let methodCallType = resolver.GetExpressionType(sinkArgs[4])
        Assert.False(methodCallType.WasProjected)
        let alreadyNullableMethod = Assert.IsAssignableFrom[IMethodSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[4]).Symbol
        )
        let methodReturnDecl = resolver.GetDeclarationType(alreadyNullableMethod)
        Assert.False(methodReturnDecl.WasProjected)
        Assert.True(methodReturnDecl.ElementAcceptsNilInEmittedGSharp)

        // Independent normalization of Roslyn-domain and G#-only flags on mixed candidates (ADR-0233 D1).
        let stringType = document.SemanticModel.Compilation.GetSpecialType(SpecialType.System_String)
        let baseRef = NamedTypeReference("string")
        let widenedRef = NamedTypeReference("string"){IsNullable = true}
        let noDeltaMixed = EffectiveType.Create(
            stringType,
            stringType,
            stringType,
            baseRef,
            baseRef,
            EffectiveTypeProjectionKind.DeclarationNullabilityWidening | EffectiveTypeProjectionKind.SharedCaptureCell,
            false,
            false
        )
        Assert.False(noDeltaMixed.WasProjected)
        Assert.Equal(EffectiveTypeProjectionKind.None, noDeltaMixed.ProjectionKinds)

        let gsharpOnlyMixed = EffectiveType.Create(
            stringType,
            stringType,
            stringType,
            widenedRef,
            baseRef,
            EffectiveTypeProjectionKind.DeclarationNullabilityWidening | EffectiveTypeProjectionKind.SharedCaptureCell,
            true,
            false
        )
        Assert.True(gsharpOnlyMixed.WasProjected)
        Assert.Equal(EffectiveTypeProjectionKind.SharedCaptureCell, gsharpOnlyMixed.ProjectionKinds)

        // No-op ObliviousContainerStorage candidate on already-nullable List<string?> is stripped.
        let listOfNullableString = document
            .SemanticModel
            .Compilation
            .GetTypeByMetadataName("System.Collections.Generic.List`1")!!.Construct(
                stringType.WithNullableAnnotation(NullableAnnotation.Annotated)
            )
        let listRef = NamedTypeReference("List", []GTypeReference{widenedRef})
        let noOpOblivious = EffectiveType.Create(
            listOfNullableString,
            listOfNullableString,
            listOfNullableString,
            listRef,
            listRef,
            EffectiveTypeProjectionKind.ObliviousContainerStorage,
            false,
            false,
            hasRoslynObliviousCandidate: true,
            hasGSharpObliviousCandidate: true
        )
        Assert.False(noOpOblivious.WasProjected)
        Assert.Equal(EffectiveTypeProjectionKind.None, noOpOblivious.ProjectionKinds)
    }

    @Fact
    func PostfixNullForgiving_RestoresUnprojectedForTopLevelWideningAndKeepsInnerProjection() {
        let (resolver, state, _, _, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public static class P {
    public static void Run(string text) {
        var managed = new ManagedRef<int>[1];
        Sink(text);
        Sink(text!);
        Sink(managed);
        Sink(managed!);
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(4, sinkArgs.Length)

        // Widen `text` top-level only (DeclarationNullabilityWidening).
        let textParam = Assert.IsAssignableFrom[IParameterSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[0]).Symbol
        )
        state.EmittedParameterTypes[textParam] = NamedTypeReference("string"){IsNullable = true}
        let widenedText = resolver.GetExpressionType(sinkArgs[0])
        Assert.True(widenedText.WasProjected)
        Assert.True(widenedText.HasProjection(EffectiveTypeProjectionKind.DeclarationNullabilityWidening))
        Assert.True(widenedText.AcceptsNilInEmittedGSharp)

        // `text!` strips top-level nullability back to raw `string` -> WasProjected == false.
        let forgivenText = resolver.GetExpressionType(sinkArgs[1])
        Assert.False(forgivenText.WasProjected)
        Assert.False(forgivenText.AcceptsNilInEmittedGSharp)

        // Widen `managed` top-level while it also carries ManagedReferenceArrayElement promotion.
        let managedLocal = Assert.IsAssignableFrom[ILocalSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[2]).Symbol
        )
        state.EmittedLocalStorageAcceptsNil[managedLocal] = true
        let widenedManaged = resolver.GetExpressionType(sinkArgs[2])
        Assert.True(widenedManaged.WasProjected)
        Assert.True(widenedManaged.AcceptsNilInEmittedGSharp)
        Assert.True(widenedManaged.ElementAcceptsNilInEmittedGSharp)

        // `managed!` clears top-level nullability while preserving inner ManagedReferenceArrayElement projection.
        let forgivenManaged = resolver.GetExpressionType(sinkArgs[3])
        Assert.True(forgivenManaged.WasProjected)
        Assert.True(forgivenManaged.HasProjection(EffectiveTypeProjectionKind.ManagedReferenceArrayElement))
        Assert.False(forgivenManaged.AcceptsNilInEmittedGSharp)
        Assert.True(forgivenManaged.ElementAcceptsNilInEmittedGSharp)
    }

    @Fact
    func DifferentialAgreement_DeclarationAndUnnarrowedReadsAgreeAndFlowNarrowingScopesToUseSite() {
        let (resolver, state, _, _, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public static class P {
    public static void Run(string guarded, params string[] items) {
        var managed = new ManagedRef<int>[1];
        string[] fresh = new string[1];
        Sink(managed);
        Sink(fresh);
        Sink(items);
        Sink(guarded);
        if (guarded != null) {
            Sink(guarded);
        }
    }
    private static void Sink(object? value) {}
}`, analyzerApiMode: false)
        let root = document.SyntaxTree.GetRoot()
        let method = Assert.Single(
            root
                .DescendantNodes()
                .OfType[MethodDeclarationSyntax]()
                .Where((decl MethodDeclarationSyntax) -> decl.Identifier.ValueText == "Run")
        )
        state.CurrentBodyScope = method.Body
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(5, sinkArgs.Length)

        // Family 1: ManagedReferenceArrayElement.
        let managedLocal = Assert.IsAssignableFrom[ILocalSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[0]).Symbol
        )
        let managedDecl = resolver.GetDeclarationType(managedLocal, DeclarationTypeView.Storage)
        let managedExpr = resolver.GetExpressionType(sinkArgs[0])
        Assert.True(managedDecl.WasProjected)
        Assert.True(managedDecl.HasProjection(EffectiveTypeProjectionKind.ManagedReferenceArrayElement))
        Assert.Equal(managedDecl.ProjectionKinds, managedExpr.ProjectionKinds)
        Assert.True(
            EffectiveType.HasSameProjectedNullability(managedDecl.EffectiveRoslynType, managedExpr.EffectiveRoslynType)
        )
        Assert.Equal(managedDecl.ElementAcceptsNilInEmittedGSharp, managedExpr.ElementAcceptsNilInEmittedGSharp)

        // Family 4: LocalArrayRepair.
        let freshLocal = Assert.IsAssignableFrom[ILocalSymbol](document.SemanticModel.GetSymbolInfo(sinkArgs[1]).Symbol)
        state.FreshLocalArrayPromotedToNullableElement[freshLocal] = true
        let freshDecl = resolver.GetDeclarationType(freshLocal, DeclarationTypeView.Storage)
        let freshExpr = resolver.GetExpressionType(sinkArgs[1])
        Assert.True(freshDecl.WasProjected)
        Assert.True(freshDecl.HasProjection(EffectiveTypeProjectionKind.LocalArrayRepair))
        Assert.True(freshDecl.ElementAcceptsNilInEmittedGSharp)
        Assert.Equal(freshDecl.ProjectionKinds, freshExpr.ProjectionKinds)
        Assert.True(
            EffectiveType.HasSameProjectedNullability(freshDecl.EffectiveRoslynType, freshExpr.EffectiveRoslynType)
        )

        // Family 5: ParamsArrayStorage (Storage view = []string vs Signature view = string).
        let paramsParam = Assert.IsAssignableFrom[IParameterSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[2]).Symbol
        )
        let paramsSignature = resolver.GetDeclarationType(paramsParam, DeclarationTypeView.Signature)
        let paramsStorage = resolver.GetDeclarationType(paramsParam, DeclarationTypeView.Storage)
        Assert.True(paramsSignature.WasProjected)
        Assert.True(paramsSignature.HasProjection(EffectiveTypeProjectionKind.ParamsArrayStorage))
        Assert.Equal(SpecialType.System_String, paramsSignature.EffectiveRoslynType!!.SpecialType)
        Assert.IsType[ArrayTypeReference](paramsStorage.EmittedGSharpType)
        Assert.IsType[NamedTypeReference](paramsSignature.EmittedGSharpType)
        // Re-querying Signature after Storage returns the exact Signature entry (no view aliasing).
        Assert.Equal(
            paramsSignature.ProjectionKinds,
            resolver.GetDeclarationType(paramsParam, DeclarationTypeView.Signature).ProjectionKinds
        )

        // Family 2 + G# flow narrowing: unnarrowed read matches declaration; guarded read narrows to non-null.
        let guardedParam = Assert.IsAssignableFrom[IParameterSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[3]).Symbol
        )
        state.EmittedParameterTypes[guardedParam] = NamedTypeReference("string"){IsNullable = true}
        let guardedDecl = resolver.GetDeclarationType(guardedParam, DeclarationTypeView.Storage)
        let unnarrowedRead = resolver.GetExpressionType(sinkArgs[3])
        let narrowedRead = resolver.GetExpressionType(sinkArgs[4])
        Assert.True(guardedDecl.AcceptsNilInEmittedGSharp)
        Assert.True(unnarrowedRead.AcceptsNilInEmittedGSharp)
        Assert.Equal(guardedDecl.ProjectionKinds, unnarrowedRead.ProjectionKinds)
        Assert.False(narrowedRead.AcceptsNilInEmittedGSharp)
        // Declaration storage remains nullable after narrowed read query.
        Assert.True(resolver.GetDeclarationType(guardedParam, DeclarationTypeView.Storage).AcceptsNilInEmittedGSharp)

        // Family 6: SharedCaptureCell agrees with MaterializeDeclarationStorageType.
        let cellElement = resolver.MaterializeDeclarationStorageType(freshLocal, nil)
        Assert.NotNull(cellElement)
        state.SharedCaptureCells[freshLocal] = SharedCaptureCellInfo(freshLocal, "freshCell", RefKind.Ref){
            ElementType = cellElement
        }
        let capturedDecl = resolver.GetDeclarationType(freshLocal, DeclarationTypeView.Storage)
        let capturedRead = resolver.GetExpressionType(sinkArgs[1])
        Assert.True(capturedDecl.HasProjection(EffectiveTypeProjectionKind.SharedCaptureCell))
        Assert.Equal(capturedDecl.ProjectionKinds, capturedRead.ProjectionKinds)
        Assert.True(EffectiveType.GTypeReferenceEquals(cellElement, capturedDecl.EmittedGSharpType))
    }

    @Fact
    func AnalyzerApiRemapping_StructLocalReportsGSharpOnlyProjectionAndMatchesIdentifierRead() {
        let (resolver, state, _, _, document) = CreateProbe(`
#nullable enable
public struct FakeSyntaxToken { public int Kind; }
public static class P {
    public static void Run() {
        FakeSyntaxToken token = default;
        Sink(token);
    }
    private static void Sink(object? value) {}
}`, analyzerApiMode: true)
        let root = document.SyntaxTree.GetRoot()
        let tokenUse = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Single((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .ArgumentList
            .Arguments[0]
            .Expression
        let tokenLocal = Assert.IsAssignableFrom[ILocalSymbol](document.SemanticModel.GetSymbolInfo(tokenUse).Symbol)
        state.EmittedLocalGSharpNullability[tokenLocal] = true

        let decl = resolver.GetDeclarationType(tokenLocal, DeclarationTypeView.Storage)
        let expr = resolver.GetExpressionType(tokenUse)
        Assert.True(decl.WasProjected)
        Assert.True(decl.HasProjection(EffectiveTypeProjectionKind.AnalyzerApiRemapping))
        Assert.True(decl.AcceptsNilInEmittedGSharp)
        Assert.True(decl.EmittedGSharpType!!.IsNullable)
        Assert.Equal(decl.ProjectionKinds, expr.ProjectionKinds)
        Assert.Equal(decl.AcceptsNilInEmittedGSharp, expr.AcceptsNilInEmittedGSharp)
        Assert.True(EffectiveType.GTypeReferenceEquals(decl.EmittedGSharpType, expr.EmittedGSharpType))
    }

    @Fact
    func DeclarationCache_DistinguishesConstructedMembersByTypeArgumentNullability() {
        let (resolver, _, _, _, document) = CreateProbe(`
#nullable enable
public sealed class Box<T> {
    public T Value = default!;
}
public static class P {
    public static void Run(Box<string> nonNullBox, Box<string?> nullableBox) {
        Sink(nonNullBox.Value);
        Sink(nullableBox.Value);
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(2, sinkArgs.Length)

        let nonNullValue = Assert.IsAssignableFrom[IFieldSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[0]).Symbol
        )
        let nullableValue = Assert.IsAssignableFrom[IFieldSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[1]).Symbol
        )
        let first = resolver.GetDeclarationType(nonNullValue, DeclarationTypeView.Storage)
        let second = resolver.GetDeclarationType(nullableValue, DeclarationTypeView.Storage)

        Assert.False(first.AcceptsNilInEmittedGSharp)
        Assert.True(second.AcceptsNilInEmittedGSharp)
        Assert.Equal(2, resolver.DeclarationCacheCount)
    }

    @Fact
    func InspectionPurity_DoesNotMutateImportsAnonymousShapesOrDiagnostics() {
        let (resolver, _, context, typeMapper, document) = CreateProbe(`
#nullable enable
using System;
using System.Reflection;
using Gsharp.Values;
public static class P {
    private static ParameterInfo[] GetParameters() => Array.Empty<ParameterInfo>();
    public static void Run(ParameterInfo[] parameters) {
        var anon = new { Label = "x", Refs = new ManagedRef<int>[1] };
        var simple = new { P = 1 };
        var box = new { Items = new[] { new { R = 2 } } };
        Sink(anon);
        Sink(parameters);
        Sink(anon.Label);
        Sink(anon.Refs);
        Sink(simple.P);
        Sink(GetParameters());
        Sink(new[] { new { Q = 1 } });
        Sink(box.Items);
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(8, sinkArgs.Length)

        let importsBefore = typeMapper.ShortenedNamespaces.Count
        let pendingAnonBefore = typeMapper.PendingAnonymousDataClasses.Count
        let diagnosticsBefore = context.Diagnostics.Count

        let anonType = resolver.GetExpressionType(sinkArgs[0])
        let anonGSharp = anonType.EmittedGSharpType
        Assert.NotNull(anonGSharp)
        let paramsType = resolver.GetExpressionType(sinkArgs[1])
        let paramsGSharp = paramsType.EmittedGSharpType
        Assert.NotNull(paramsGSharp)
        let anonLabel = resolver.GetExpressionType(sinkArgs[2])
        let anonRefs = resolver.GetExpressionType(sinkArgs[3])
        let simpleProp = resolver.GetExpressionType(sinkArgs[4])
        let sourceArrayCall = resolver.GetExpressionType(sinkArgs[5])
        let anonArrayCreation = resolver.GetExpressionType(sinkArgs[6])
        let anonArrayMember = resolver.GetExpressionType(sinkArgs[7])

        Assert.IsType[NamedTypeReference](anonGSharp)
        Assert.IsType[ArrayTypeReference](paramsGSharp)
        Assert.False(anonLabel.WasProjected)
        Assert.True(anonRefs.WasProjected)
        Assert.False(simpleProp.WasProjected)
        Assert.False(sourceArrayCall.WasProjected)
        Assert.False(anonArrayCreation.WasProjected)
        Assert.False(anonArrayMember.WasProjected)
        Assert.Equal(importsBefore, typeMapper.ShortenedNamespaces.Count)
        Assert.Equal(pendingAnonBefore, typeMapper.PendingAnonymousDataClasses.Count)
        Assert.Equal(diagnosticsBefore, context.Diagnostics.Count)
    }

    @Fact
    func MemoizationAndOverlayEpoch_CachesAndInvalidatesAcrossOverlayAndBodyScopeChanges() {
        let (resolver, state, _, _, document) = CreateProbe(`
#nullable enable
public static class P {
    public static void First(object[] input) {
        var a = input;
        Sink(a);
    }
    public static void Second(object[] input) {
        Sink(input);
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let methods = root.DescendantNodes().OfType[MethodDeclarationSyntax]().ToArray()
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(2, sinkArgs.Length)

        state.CurrentBodyScope = methods[0].Body
        let epochBefore = resolver.OverlayEpochVersion
        let initial = resolver.GetExpressionType(sinkArgs[0])
        Assert.False(initial.WasProjected)
        Assert.True(resolver.ExpressionCacheCount > 0)
        // Repeated query hits the cache without advancing the overlay epoch.
        let epochAfterFirst = resolver.OverlayEpochVersion
        let cached = resolver.GetExpressionType(sinkArgs[0])
        Assert.False(cached.WasProjected)
        Assert.Equal(epochAfterFirst, resolver.OverlayEpochVersion)
        Assert.True(epochAfterFirst >= epochBefore)

        // Installing an overlay via the funnel bumps epoch and reflects immediately.
        let localA = Assert.IsAssignableFrom[ILocalSymbol](document.SemanticModel.GetSymbolInfo(sinkArgs[0]).Symbol)
        let projectedArray = document
            .SemanticModel
            .Compilation
            .CreateArrayTypeSymbol(
                document.SemanticModel.Compilation.GetSpecialType(SpecialType.System_Object),
                1,
                NullableAnnotation.Annotated
            )
        resolver.SetProjectedLocalType(localA, projectedArray)
        Assert.True(resolver.OverlayEpochVersion > epochAfterFirst)
        let afterOverlay = resolver.GetExpressionType(sinkArgs[0])
        Assert.True(afterOverlay.WasProjected)
        Assert.True(afterOverlay.ElementAcceptsNilInEmittedGSharp)

        // Removing the overlay restores unprojected behavior immediately.
        Assert.True(resolver.RemoveProjectedLocalType(localA))
        let afterRemoval = resolver.GetExpressionType(sinkArgs[0])
        Assert.False(afterRemoval.WasProjected)

        // Switching CurrentBodyScope clears body-scoped expression cache.
        state.CurrentBodyScope = methods[1].Body
        let secondExpr = resolver.GetExpressionType(sinkArgs[1])
        Assert.False(secondExpr.WasProjected)
        Assert.Equal(1, resolver.ExpressionCacheCount)
    }

    @Fact
    func ProjectedCallableAndRawEscapeHatches_ReportHonestProjectionAndRawRoslynTypes() {
        let (resolver, _, context, _, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public static class P {
    private static T Identity<T>(T value) => value;
    public static void Run() {
        var managed = new ManagedRef<int>[1];
        long converted = 1;
        _ = Identity(42);
        _ = Identity(managed);
        _ = converted;
    }
}`)
        let root = document.SyntaxTree.GetRoot()
        let calls = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Identity")
            .ToArray()
        Assert.Equal(2, calls.Length)

        let unprojectedCall = resolver.GetProjectedCallable(calls[0])
        Assert.False(unprojectedCall.WasProjected)
        Assert.Null(unprojectedCall.ProjectedMethod)
        Assert.False(unprojectedCall.EffectiveReturnType.WasProjected)
        Assert.Single(unprojectedCall.EffectiveParameterTypes)

        let projectedCall = resolver.GetProjectedCallable(calls[1])
        Assert.True(projectedCall.WasProjected)
        Assert.NotNull(projectedCall.ProjectedMethod)
        Assert.True(projectedCall.EffectiveReturnType.WasProjected)
        Assert.True(projectedCall.EffectiveReturnType.ElementAcceptsNilInEmittedGSharp)
        Assert.Single(projectedCall.EffectiveParameterTypes)
        Assert.True(projectedCall.EffectiveParameterTypes[0].WasProjected)

        // Audited direct-ITypeSymbol? escape hatches return unprojected Roslyn types.
        let literal = root
            .DescendantNodes()
            .OfType[VariableDeclaratorSyntax]()
            .Single((decl VariableDeclaratorSyntax) -> decl.Identifier.ValueText == "converted")
            .Initializer!!.Value
        Assert.Equal(
            SpecialType.System_Int32,
            context.GetRawCSharpExpressionType(
                literal,
                RawRoslynTypeReason.CSharpConversionClassification
            )!!.SpecialType
        )
        Assert.Equal(
            SpecialType.System_Int64,
            context.GetRawCSharpConvertedType(literal, RawRoslynTypeReason.CSharpConversionClassification)!!.SpecialType
        )
        let managedLocal = Assert.IsAssignableFrom[ILocalSymbol](
            document.SemanticModel.GetDeclaredSymbol(
                root
                    .DescendantNodes()
                    .OfType[VariableDeclaratorSyntax]()
                    .Single((decl VariableDeclaratorSyntax) -> decl.Identifier.ValueText == "managed")
            )
        )
        let rawManagedDecl = Assert.IsAssignableFrom[IArrayTypeSymbol](
            context.GetRawCSharpDeclarationType(managedLocal, RawRoslynTypeReason.SyntaxDispatch)
        )
        Assert.Equal(NullableAnnotation.NotAnnotated, rawManagedDecl.ElementNullableAnnotation)
        let literalOp = document.SemanticModel.GetOperation(literal)
        Assert.Equal(
            SpecialType.System_Int32,
            context.GetRawCSharpOperationType(literalOp, RawRoslynTypeReason.SyntaxDispatch)!!.SpecialType
        )
    }

    @Fact
    func AsyncMethodReturn_PreservesTaskEnvelopeAndDoesNotMarkTaskNullable() {
        let (resolver, _, _, _, document) = CreateProbe(`
#nullable enable
using System.Threading.Tasks;
public static class P {
    private static async Task<string?> FetchAsync() {
        await Task.Yield();
        return null;
    }
    public static Task<string?> Run() => FetchAsync();
}`)
        let root = document.SyntaxTree.GetRoot()
        let call = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Single((node InvocationExpressionSyntax) -> node.Expression.ToString() == "FetchAsync")
        let method = Assert.IsAssignableFrom[IMethodSymbol](document.SemanticModel.GetSymbolInfo(call).Symbol)

        let declReturn = resolver.GetDeclarationType(method, DeclarationTypeView.Storage)
        let callableReturn = resolver.GetProjectedCallable(call).EffectiveReturnType

        Assert.False(declReturn.WasProjected)
        Assert.False(declReturn.AcceptsNilInEmittedGSharp)
        let emittedDecl = Assert.IsType[NamedTypeReference](declReturn.EmittedGSharpType)
        Assert.Equal("Task", emittedDecl.Name)
        Assert.False(emittedDecl.IsNullable)
        Assert.Single(emittedDecl.TypeArguments)
        Assert.True(emittedDecl.TypeArguments[0].IsNullable)

        Assert.False(callableReturn.WasProjected)
        Assert.False(callableReturn.AcceptsNilInEmittedGSharp)
        Assert.True(EffectiveType.GTypeReferenceEquals(emittedDecl, callableReturn.EmittedGSharpType))
    }

    @Fact
    func Coalesce_PreservesWiderBaselineAndProjectsCompatibleCommonType() {
        let (resolver, _, _, _, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public static class P {
    public static void Run(ManagedRef<int>[]? maybeRefs) {
        object wide = maybeRefs ?? (object)"fallback";
        ManagedRef<int>[] same = maybeRefs ?? new ManagedRef<int>[1];
        _ = wide;
        _ = same;
    }
}`)
        let root = document.SyntaxTree.GetRoot()
        let coalesces = root
            .DescendantNodes()
            .OfType[BinaryExpressionSyntax]()
            .Where((node BinaryExpressionSyntax) -> node.IsKind(SyntaxKind.CoalesceExpression))
            .ToArray()
        Assert.Equal(2, coalesces.Length)

        let wideType = resolver.GetExpressionType(coalesces[0])
        Assert.Equal(SpecialType.System_Object, wideType.BaselineRoslynType!!.SpecialType)
        Assert.Equal(SpecialType.System_Object, wideType.EffectiveRoslynType!!.SpecialType)
        Assert.False(wideType.WasProjected)
        Assert.Null(wideType.StructuralProjectedRoslynType)

        let sameType = resolver.GetExpressionType(coalesces[1])
        Assert.True(sameType.WasProjected)
        Assert.True(sameType.ElementAcceptsNilInEmittedGSharp)
        let sameArray = Assert.IsAssignableFrom[IArrayTypeSymbol](sameType.EffectiveRoslynType)
        Assert.Equal(NullableAnnotation.Annotated, sameArray.ElementNullableAnnotation)
    }

    @Fact
    func ManagedReferenceArrayDeclarations_AgreeAcrossParameterFieldPropertyReadsAndCallable() {
        let (resolver, _, _, _, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public sealed class Holder {
    public ManagedRef<int>[] Field = new ManagedRef<int>[1];
    public ManagedRef<int>[] Prop { get; } = new ManagedRef<int>[1];
    public void Run(ManagedRef<int>[] param) {
        Sink(param);
        Sink(Field);
        Sink(Prop);
        Run(Field);
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(3, sinkArgs.Length)

        let paramSym = Assert.IsAssignableFrom[IParameterSymbol](
            document.SemanticModel.GetSymbolInfo(sinkArgs[0]).Symbol
        )
        let fieldSym = Assert.IsAssignableFrom[IFieldSymbol](document.SemanticModel.GetSymbolInfo(sinkArgs[1]).Symbol)
        let propSym = Assert.IsAssignableFrom[IPropertySymbol](document.SemanticModel.GetSymbolInfo(sinkArgs[2]).Symbol)

        for (sym, expr) in[](ISymbol, ExpressionSyntax){
            (paramSym, sinkArgs[0]),
            (fieldSym, sinkArgs[1]),
            (propSym, sinkArgs[2])
        } {
            let decl = resolver.GetDeclarationType(sym, DeclarationTypeView.Storage)
            let read = resolver.GetExpressionType(expr)
            Assert.True(decl.WasProjected)
            Assert.True(decl.HasProjection(EffectiveTypeProjectionKind.ManagedReferenceArrayElement))
            Assert.True(decl.ElementAcceptsNilInEmittedGSharp)
            Assert.Equal(decl.ProjectionKinds, read.ProjectionKinds)
            Assert.True(EffectiveType.HasSameProjectedNullability(decl.EffectiveRoslynType, read.EffectiveRoslynType))
        }

        let selfCall = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Single((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Run")
        let callableParam = Assert.Single(resolver.GetProjectedCallable(selfCall).EffectiveParameterTypes)
        Assert.True(callableParam.WasProjected)
        Assert.True(callableParam.HasProjection(EffectiveTypeProjectionKind.ManagedReferenceArrayElement))
        Assert.True(callableParam.ElementAcceptsNilInEmittedGSharp)
    }

    @Fact
    func QualifiedMemberRead_AgreesWithBareReadAndDeclarationForAllowNullProperty() {
        let (resolver, _, _, _, document) = CreateProbe(`
#nullable enable
using System.Diagnostics.CodeAnalysis;
public sealed class Box {
    [AllowNull]
    public string Value { get; set; } = "";
    public void Run() {
        Sink(Value);
        Sink(this.Value);
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(2, sinkArgs.Length)

        let propSym = Assert.IsAssignableFrom[IPropertySymbol](document.SemanticModel.GetSymbolInfo(sinkArgs[0]).Symbol)
        let decl = resolver.GetDeclarationType(propSym, DeclarationTypeView.Storage)
        let bareRead = resolver.GetExpressionType(sinkArgs[0])
        let qualifiedRead = resolver.GetExpressionType(sinkArgs[1])

        Assert.True(decl.WasProjected)
        Assert.True(decl.HasProjection(EffectiveTypeProjectionKind.DeclarationNullabilityWidening))
        Assert.True(decl.AcceptsNilInEmittedGSharp)
        Assert.Equal(decl.ProjectionKinds, bareRead.ProjectionKinds)
        Assert.Equal(decl.ProjectionKinds, qualifiedRead.ProjectionKinds)
        Assert.True(qualifiedRead.AcceptsNilInEmittedGSharp)
        Assert.True(
            EffectiveType.HasSameProjectedNullability(decl.EffectiveRoslynType, qualifiedRead.EffectiveRoslynType)
        )
    }

    @Fact
    func IdentityExplicitOverlay_StillNormalizesToWasProjectedFalse() {
        let (resolver, _, _, _, document) = CreateProbe(`
#nullable enable
public static class P {
    public static void Run() {
        string text = "hi";
        Sink(text);
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let textUse = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Single((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .ArgumentList
            .Arguments[0]
            .Expression
        let textLocal = Assert.IsAssignableFrom[ILocalSymbol](document.SemanticModel.GetSymbolInfo(textUse).Symbol)

        resolver.SetProjectedLocalType(textLocal, textLocal.Type)
        let decl = resolver.GetDeclarationType(textLocal, DeclarationTypeView.Storage)
        let expr = resolver.GetExpressionType(textUse)
        Assert.False(decl.WasProjected)
        Assert.Equal(EffectiveTypeProjectionKind.None, decl.ProjectionKinds)
        Assert.False(expr.WasProjected)
        Assert.Equal(EffectiveTypeProjectionKind.None, expr.ProjectionKinds)
    }

    @Fact
    func OverlayMutation_InvalidatesDependentCompositeAndCallableCaches() {
        let (resolver, state, _, _, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public sealed class Box<T> {}
public static class P {
    private static T Identity<T>(T value) => value;
    public static void Run(bool flag, Box<ManagedRef<int>> input) {
        var a = input;
        Sink(flag ? a : a);
        Sink(Identity(a));
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let method = root
            .DescendantNodes()
            .OfType[MethodDeclarationSyntax]()
            .Single((decl MethodDeclarationSyntax) -> decl.Identifier.ValueText == "Run")
        state.CurrentBodyScope = method.Body
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(2, sinkArgs.Length)
        let conditionalExpr = Assert.IsType[ConditionalExpressionSyntax](sinkArgs[0])
        let callExpr = Assert.IsType[InvocationExpressionSyntax](sinkArgs[1])
        let localA = Assert.IsAssignableFrom[ILocalSymbol](
            document.SemanticModel.GetSymbolInfo(conditionalExpr.WhenTrue).Symbol
        )

        // Warm both dependent caches (`ManagedReferenceArrayProjectedCompositeType` and `MethodByCall`) with negative results.
        Assert.False(resolver.GetExpressionType(conditionalExpr).WasProjected)
        Assert.False(resolver.GetProjectedCallable(callExpr).WasProjected)

        let boxDef = document.SemanticModel.Compilation.GetTypeByMetadataName("Box`1")!!
        let managedRefInt = document
            .SemanticModel
            .Compilation
            .GetTypeByMetadataName("Gsharp.Values.ManagedRef`1")!!
            .Construct(document.SemanticModel.Compilation.GetSpecialType(SpecialType.System_Int32))
            .WithNullableAnnotation(NullableAnnotation.Annotated)
        let projectedBox = boxDef.Construct(managedRefInt)
        resolver.SetProjectedLocalType(localA, projectedBox)

        let afterOverlayComposite = resolver.GetExpressionType(conditionalExpr)
        let afterOverlayCall = resolver.GetProjectedCallable(callExpr)
        Assert.True(afterOverlayComposite.WasProjected)
        Assert.True(EffectiveType.HasSameProjectedNullability(projectedBox, afterOverlayComposite.EffectiveRoslynType))
        Assert.True(afterOverlayCall.WasProjected)
        Assert.NotNull(afterOverlayCall.ProjectedMethod)

        Assert.True(resolver.RemoveProjectedLocalType(localA))
        Assert.False(resolver.GetExpressionType(conditionalExpr).WasProjected)
        Assert.False(resolver.GetProjectedCallable(callExpr).WasProjected)
    }

    @Fact
    func FlowNarrowing_NarrowsBothEffectiveAndStructuralTypesIncludingOverlaidStorage() {
        let (resolver, state, _, _, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public static class P {
    public static void Run(ManagedRef<int>[]? refs, string? text) {
        string? localText = text;
        if (refs != null) {
            Sink(refs);
        }
        if (localText != null) {
            Sink(localText);
        }
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let method = root
            .DescendantNodes()
            .OfType[MethodDeclarationSyntax]()
            .Single((decl MethodDeclarationSyntax) -> decl.Identifier.ValueText == "Run")
        state.CurrentBodyScope = method.Body
        let sinkArgs = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .Select((call InvocationExpressionSyntax) -> call.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(2, sinkArgs.Length)

        let narrowedRefs = resolver.GetExpressionType(sinkArgs[0])
        Assert.True(narrowedRefs.WasProjected)
        Assert.False(narrowedRefs.AcceptsNilInEmittedGSharp)
        Assert.True(narrowedRefs.ElementAcceptsNilInEmittedGSharp)
        let effArray = Assert.IsAssignableFrom[IArrayTypeSymbol](narrowedRefs.EffectiveRoslynType)
        Assert.Equal(NullableAnnotation.NotAnnotated, effArray.NullableAnnotation)
        Assert.Equal(NullableAnnotation.Annotated, effArray.ElementNullableAnnotation)
        let structuralArray = Assert.IsAssignableFrom[IArrayTypeSymbol](narrowedRefs.StructuralProjectedRoslynType)
        Assert.Equal(NullableAnnotation.NotAnnotated, structuralArray.NullableAnnotation)
        Assert.Equal(NullableAnnotation.Annotated, structuralArray.ElementNullableAnnotation)

        let localText = Assert.IsAssignableFrom[ILocalSymbol](document.SemanticModel.GetSymbolInfo(sinkArgs[1]).Symbol)
        resolver.SetProjectedLocalType(localText, localText.Type)
        let narrowedOverlaid = resolver.GetExpressionType(sinkArgs[1])
        Assert.False(narrowedOverlaid.AcceptsNilInEmittedGSharp)
        Assert.Equal(NullableAnnotation.NotAnnotated, narrowedOverlaid.EffectiveRoslynType!!.NullableAnnotation)
    }

    @Fact
    func ProjectedCallable_PreservesDeclarationContractsOnNonSubstitutedParametersAndReturn() {
        let (resolver, _, _, _, document) = CreateProbe(`
#nullable enable
using System.Diagnostics.CodeAnalysis;
using Gsharp.Values;
public static class P {
#nullable disable
    private static string WidenedReturn<T>(T value, string unused) {
        if (value == null) return null;
        return unused;
    }
#nullable enable
    private static T Mix<T>(T value, [AllowNull] string text) => value;
    public static void Run() {
        var managed = new ManagedRef<int>[1];
        _ = Mix(managed, "hi");
        _ = WidenedReturn(managed, "ok");
    }
}`)
        let root = document.SyntaxTree.GetRoot()
        let mixCall = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Single((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Mix")
        let mixCallable = resolver.GetProjectedCallable(mixCall)
        Assert.True(mixCallable.WasProjected)
        Assert.Equal(2, mixCallable.EffectiveParameterTypes.Length)
        Assert.True(mixCallable.EffectiveParameterTypes[0].WasProjected)
        Assert.True(
            mixCallable.EffectiveParameterTypes[0].HasProjection(EffectiveTypeProjectionKind.ProjectedCallableSignature)
        )
        Assert.True(mixCallable.EffectiveParameterTypes[0].ElementAcceptsNilInEmittedGSharp)

        let allowNullParam = mixCallable.EffectiveParameterTypes[1]
        Assert.True(allowNullParam.WasProjected)
        Assert.True(allowNullParam.HasProjection(EffectiveTypeProjectionKind.DeclarationNullabilityWidening))
        Assert.True(allowNullParam.AcceptsNilInEmittedGSharp)
        Assert.True(allowNullParam.EmittedGSharpType!!.IsNullable)

        let returnCall = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Single((call InvocationExpressionSyntax) -> call.Expression.ToString() == "WidenedReturn")
        let returnCallable = resolver.GetProjectedCallable(returnCall)
        Assert.True(returnCallable.WasProjected)
        Assert.True(returnCallable.EffectiveReturnType.WasProjected)
        Assert.True(
            returnCallable.EffectiveReturnType.HasProjection(EffectiveTypeProjectionKind.DeclarationNullabilityWidening)
        )
        Assert.True(returnCallable.EffectiveReturnType.AcceptsNilInEmittedGSharp)
    }

    @Fact
    func EmittedParameterTypesMutation_InvalidatesDependentCompositeCache() {
        let (resolver, state, _, _, document) = CreateProbe(`
#nullable enable
public static class P {
    public static void Run(bool flag, object[] p) {
        Sink(flag ? p : p);
    }
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let method = root
            .DescendantNodes()
            .OfType[MethodDeclarationSyntax]()
            .Single((decl MethodDeclarationSyntax) -> decl.Identifier.ValueText == "Run")
        state.CurrentBodyScope = method.Body
        let conditionalExpr = Assert.IsType[ConditionalExpressionSyntax](
            root
                .DescendantNodes()
                .OfType[InvocationExpressionSyntax]()
                .Single((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
                .ArgumentList
                .Arguments[0]
                .Expression
        )
        let paramP = Assert.IsAssignableFrom[IParameterSymbol](
            document.SemanticModel.GetSymbolInfo(conditionalExpr.WhenTrue).Symbol
        )

        Assert.False(resolver.GetExpressionType(conditionalExpr).WasProjected)

        state.EmittedParameterTypes[paramP] = ArrayTypeReference(NamedTypeReference("object"){IsNullable = true}, 1)
        let afterParamUpdate = resolver.GetExpressionType(conditionalExpr)
        Assert.True(afterParamUpdate.WasProjected)
        Assert.True(afterParamUpdate.ElementAcceptsNilInEmittedGSharp)
    }

    @Fact
    func InspectionPurity_NestedAnonymousContractVariantMatchesEmittedTypeName() {
        let source = `
#nullable enable
public static class P {
    public static void Run() {
        var outer = new { Inner = new { Text = (string?)null } };
        Sink(outer);
    }
    private static void Sink(object? value) {}
}`
        let (resolver, _, context, typeMapper, document) = CreateProbe(source)
        let root = document.SyntaxTree.GetRoot()
        let outerExpr = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Single((call InvocationExpressionSyntax) -> call.Expression.ToString() == "Sink")
            .ArgumentList
            .Arguments[0]
            .Expression

        // Pure inspection on a fresh mapper must not publish declarations, imports, or diagnostics.
        let inspectedType = resolver.GetExpressionType(outerExpr)
        let inspectedRef = Assert.IsType[NamedTypeReference](inspectedType.EmittedGSharpType)
        Assert.Empty(typeMapper.PendingAnonymousDataClasses)
        Assert.Empty(typeMapper.ShortenedNamespaces)
        Assert.Empty(context.Diagnostics)

        // Emission on the same mapper (and on a fresh mapper) must produce the exact same outer type name.
        let emittedRef = Assert.IsType[NamedTypeReference](
            typeMapper.Map(inspectedType.EffectiveRoslynType!!, context, outerExpr.GetLocation())
        )
        Assert.Equal(emittedRef.Name, inspectedRef.Name)
        Assert.Equal(2, typeMapper.PendingAnonymousDataClasses.Count)
        Assert.Contains(
            typeMapper.PendingAnonymousDataClasses,
            (decl TypeDeclaration) -> decl.Name == inspectedRef.Name
        )
    }

    shared {
        private func CreateProbe(source string, analyzerApiMode bool = false)(
            EffectiveTypeResolver,
            DocumentTranslationState,
            TranslationContext,
            CSharpTypeMapper,
            LoadedDocument
        ) {
            let references = List[MetadataReference](
                CSharpProjectLoader.RuntimeReferences()
            ){MetadataReference.CreateFromFile(typeof(Gsharp.Values.ManagedRef[_]).Assembly.Location)}
            let project = CSharpProjectLoader.LoadInMemory(
                [](string, string){("EffectiveTypeFunnel.cs", source)},
                references
            )
            Assert.True(project.BoundWithoutErrors, string.Join(Environment.NewLine, project.ErrorDiagnostics))
            let document = Assert.Single(project.Documents)
            let visitorType = Assert.IsAssignableFrom[Type](
                typeof(CSharpToGSharpTranslator).GetNestedType("DeclarationVisitor", BindingFlags.NonPublic)
            )
            let constructor = Assert.Single(
                visitorType.GetConstructors(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
            )
            let arguments = constructor
                .GetParameters()
                .Select(
                    (parameter ParameterInfo) -> if parameter.HasDefaultValue {
                        parameter.DefaultValue
                    } else {
                        nil
                    }
                )
                .ToArray()
            let context = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            let typeMapper = CSharpTypeMapper(){AnalyzerApiMode = analyzerApiMode}
            arguments[0] = context
            arguments[1] = typeMapper
            let visitor = constructor.Invoke(arguments)
            let stateField = Assert.IsAssignableFrom[FieldInfo](
                visitorType.GetField("state", BindingFlags.Instance | BindingFlags.NonPublic)
            )
            let resolverProp = Assert.IsAssignableFrom[PropertyInfo](
                visitorType.GetProperty("EffectiveTypes", BindingFlags.Instance | BindingFlags.NonPublic)
            )
            let state = Assert.IsType[DocumentTranslationState](stateField.GetValue(visitor))
            let resolver = Assert.IsType[EffectiveTypeResolver](resolverProp.GetValue(visitor))
            return (resolver, state, context, typeMapper, document)
        }
    }
}
