// Copyright (C) GSharp Authors. All rights reserved.

package Cs2Gs.Tests

import Cs2Gs.Translator
import Cs2Gs.Translator.Loading
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Linq
import System.Reflection
import Xunit

open class Issue4570ProjectedTypeStrictDeltaTests {
    @Fact
    func ArgumentProjection_ReturnsNullWhenUnprojectedAndPreservesEffectiveFallback() {
        let (visitor, state, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public static class P {
    public static void Run(string text, string? nullableText, string?[] nullableArray) {
        var managed = new ManagedRef<int>[1];
        Use(text, nullableText, nullableArray, managed, 42);
    }
    private static void Use(string a, string? b, string?[] c, ManagedRef<int>[] d, int e) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let call = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Single((node InvocationExpressionSyntax) -> node.Expression.ToString() == "Use")
        let args = call.ArgumentList.Arguments.Select((arg ArgumentSyntax) -> arg.Expression).ToArray()

        // Unprojected expressions return nil from TryGet... and raw Roslyn types from GetEffectiveArgumentType.
        Assert.Null(QueryProjectedArgument(visitor, args[0]))
        Assert.Equal(
            "string",
            QueryEffectiveArgument(visitor, args[0])!!.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat)
        )
        Assert.Null(QueryProjectedArgument(visitor, args[1]))
        Assert.NotNull(QueryEffectiveArgument(visitor, args[1]))
        Assert.Null(QueryProjectedArgument(visitor, args[2]))
        let effectiveNullableArray = Assert.IsAssignableFrom[IArrayTypeSymbol](QueryEffectiveArgument(visitor, args[2]))
        Assert.Equal(NullableAnnotation.Annotated, effectiveNullableArray.ElementNullableAnnotation)
        Assert.Null(QueryProjectedArgument(visitor, args[4]))
        Assert.Equal(SpecialType.System_Int32, QueryEffectiveArgument(visitor, args[4])!!.SpecialType)

        // Genuinely projected ManagedRef<int>[] returns ManagedRef<int>?[] from both helpers.
        let projectedManaged = Assert.IsAssignableFrom[IArrayTypeSymbol](QueryProjectedArgument(visitor, args[3]))
        Assert.Equal(NullableAnnotation.Annotated, projectedManaged.ElementNullableAnnotation)
        Assert.True(
            SymbolEqualityComparer.IncludeNullability.Equals(projectedManaged, QueryEffectiveArgument(visitor, args[3]))
        )

        // Nullable foreach binding widens non-null string to string?, but does not re-claim an already-nullable string?.
        let textParam = Assert.IsAssignableFrom[IParameterSymbol](document.SemanticModel.GetSymbolInfo(args[0]).Symbol)
        let nullableTextParam = Assert.IsAssignableFrom[IParameterSymbol](
            document.SemanticModel.GetSymbolInfo(args[1]).Symbol
        )
        state.NullableForEachBindings.Add(textParam)
        state.NullableForEachBindings.Add(nullableTextParam)
        let widenedText = Assert.IsAssignableFrom[ITypeSymbol](QueryProjectedArgument(visitor, args[0]))
        Assert.Equal(NullableAnnotation.Annotated, widenedText.NullableAnnotation)
        Assert.Null(QueryProjectedArgument(visitor, args[1]))
    }

    @Fact
    func ArrayArm_ReturnsNullForAlreadyDeclaredNullableArraysAndProjectsWidenedArrays() {
        let (visitor, state, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public static class P {
    public static void Run(string?[] alreadyNullable, int?[] nullableValues, string[] nonNull) {
        string[] fresh;
        fresh = new string[1];
        var managed = new ManagedRef<int>[1];
        var alreadyNullableManaged = new ManagedRef<int>?[1];
        Sink(alreadyNullable);
        Sink(nullableValues);
        Sink(nonNull);
        Sink(fresh);
        Sink(managed);
        Sink(alreadyNullableManaged);
    }
    private static void Sink(object value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let args = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((node InvocationExpressionSyntax) -> node.Expression.ToString() == "Sink")
            .Select((node InvocationExpressionSyntax) -> node.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(6, args.Length)

        // Already-declared string?[], int?[], non-promoted string[], and ManagedRef<int>?[] are not projected.
        Assert.Null(QueryProjectedExpression(visitor, args[0]))
        Assert.Null(QueryProjectedExpression(visitor, args[1]))
        Assert.Null(QueryProjectedExpression(visitor, args[2]))
        Assert.Null(QueryProjectedExpression(visitor, args[5]))

        // Genuinely promoted fresh local string[] -> string?[] and ManagedRef<int>[] -> ManagedRef<int>?[] return projected arrays.
        let freshLocal = Assert.IsAssignableFrom[ILocalSymbol](document.SemanticModel.GetSymbolInfo(args[3]).Symbol)
        state.FreshLocalArrayPromotedToNullableElement[freshLocal] = true
        let projectedFresh = Assert.IsAssignableFrom[IArrayTypeSymbol](QueryProjectedExpression(visitor, args[3]))
        Assert.Equal(NullableAnnotation.Annotated, projectedFresh.ElementNullableAnnotation)

        let projectedManaged = Assert.IsAssignableFrom[IArrayTypeSymbol](QueryProjectedExpression(visitor, args[4]))
        Assert.Equal(NullableAnnotation.Annotated, projectedManaged.ElementNullableAnnotation)
    }

    @Fact
    func ArrayArm_ProjectsPromotedObliviousStringArrayWithoutClaimingUnpromotedObliviousArray() {
        let (visitor, state, document) = CreateProbe(`
#nullable disable
using Gsharp.Values;
public static class P {
    public static void Run(string[] plainOblivious) {
        string[] promotedOblivious;
        promotedOblivious = new string[1];
        var obliviousManaged = new ManagedRef<int>[1];
        Sink(plainOblivious);
        Sink(promotedOblivious);
        Sink(obliviousManaged);
    }
    private static void Sink(object value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let args = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((node InvocationExpressionSyntax) -> node.Expression.ToString() == "Sink")
            .Select((node InvocationExpressionSyntax) -> node.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(3, args.Length)

        // Plain oblivious string[] is not projected.
        Assert.Null(QueryProjectedExpression(visitor, args[0]))

        // Oblivious string[] promoted to []string? must still report a projection despite Roslyn's oblivious equality.
        let promotedLocal = Assert.IsAssignableFrom[ILocalSymbol](document.SemanticModel.GetSymbolInfo(args[1]).Symbol)
        state.FreshLocalArrayPromotedToNullableElement[promotedLocal] = true
        let projectedOblivious = Assert.IsAssignableFrom[IArrayTypeSymbol](QueryProjectedExpression(visitor, args[1]))
        Assert.Equal(NullableAnnotation.Annotated, projectedOblivious.ElementNullableAnnotation)

        let projectedManaged = Assert.IsAssignableFrom[IArrayTypeSymbol](QueryProjectedExpression(visitor, args[2]))
        Assert.Equal(NullableAnnotation.Annotated, projectedManaged.ElementNullableAnnotation)
    }

    @Fact
    func CollectionExpressionArm_ReturnsNullWhenUnprojectedAndProjectsWidenedCollection() {
        let (visitor, _, document) = CreateProbe(`
#nullable enable
using System.Collections.Generic;
using Gsharp.Values;
public static class P {
    public static void Run() {
        List<int> ints = [1, 2];
        List<string?> strings = ["a", null];
        var source = new ManagedRef<int>[1];
        List<ManagedRef<int>> projected = [source[0]];
        _ = ints;
        _ = strings;
        _ = projected;
    }
}`)
        let root = document.SyntaxTree.GetRoot()
        let collections = root.DescendantNodes().OfType[CollectionExpressionSyntax]().ToArray()
        Assert.Equal(3, collections.Length)

        // Unprojected List<int> and List<string?> collection expressions return nil.
        let intTarget = Assert.IsAssignableFrom[INamedTypeSymbol](
            document.SemanticModel.GetTypeInfo(collections[0]).ConvertedType
        )
        Assert.Null(QueryProjectedCollection(visitor, collections[0], intTarget))
        Assert.Null(QueryProjectedExpression(visitor, collections[0]))

        let stringTarget = Assert.IsAssignableFrom[INamedTypeSymbol](
            document.SemanticModel.GetTypeInfo(collections[1]).ConvertedType
        )
        Assert.Null(QueryProjectedCollection(visitor, collections[1], stringTarget))
        Assert.Null(QueryProjectedExpression(visitor, collections[1]))

        // Collection expression widened by ManagedRef<int>? element returns List<ManagedRef<int>?>.
        let managedTarget = Assert.IsAssignableFrom[INamedTypeSymbol](
            document.SemanticModel.GetTypeInfo(collections[2]).ConvertedType
        )
        let projectedCollection = Assert.IsAssignableFrom[INamedTypeSymbol](
            QueryProjectedCollection(visitor, collections[2], managedTarget)
        )
        Assert.Equal(NullableAnnotation.Annotated, projectedCollection.TypeArgumentNullableAnnotations[0])
        let projectedExpression = Assert.IsAssignableFrom[INamedTypeSymbol](
            QueryProjectedExpression(visitor, collections[2])
        )
        Assert.Equal(NullableAnnotation.Annotated, projectedExpression.TypeArgumentNullableAnnotations[0])
    }

    @Fact
    func AnonymousMemberArm_ReturnsNullWhenUnprojectedAndProjectsWidenedAnonymousProperty() {
        let (visitor, _, document) = CreateProbe(`
#nullable enable
using Gsharp.Values;
public static class P {
    public static void Run() {
        var plain = new { Name = "hi", Count = 1, Maybe = (string?)null, Arr = new string?[1] };
        var projected = new { Refs = new ManagedRef<int>[1] };
        var opaque = Identity(plain);
        Sink(plain.Name);
        Sink(plain.Count);
        Sink(plain.Maybe);
        Sink(plain.Arr);
        Sink(opaque.Name);
        Sink(projected.Refs);
    }
    private static T Identity<T>(T value) => value;
    private static void Sink(object? value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let args = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((node InvocationExpressionSyntax) -> node.Expression.ToString() == "Sink")
            .Select((node InvocationExpressionSyntax) -> node.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(6, args.Length)

        // Unprojected anonymous-type members (both creation-terminal and fallback paths) return nil.
        Assert.Null(QueryProjectedExpression(visitor, args[0]))
        Assert.Null(QueryProjectedExpression(visitor, args[1]))
        Assert.Null(QueryProjectedExpression(visitor, args[2]))
        Assert.Null(QueryProjectedExpression(visitor, args[3]))
        Assert.Null(QueryProjectedExpression(visitor, args[4]))

        // Genuinely projected anonymous-type member returns ManagedRef<int>?[].
        let projectedRefs = Assert.IsAssignableFrom[IArrayTypeSymbol](QueryProjectedExpression(visitor, args[5]))
        Assert.Equal(NullableAnnotation.Annotated, projectedRefs.ElementNullableAnnotation)
    }

    @Fact
    func SourceArrayReturningMethodArm_ReturnsNullForAlreadyNullableReturnAndProjectsWidenedReturn() {
        let (visitor, _, document) = CreateProbe(`
#nullable enable
using System;
public static class P {
    private static string?[] AlreadyNullable() => new string?[1];
#nullable disable
    private static string[] WidenedOblivious() => new string[] { null };
#nullable enable
    public static void Run() {
        Sink(AlreadyNullable());
        Sink(WidenedOblivious());
    }
    private static void Sink(object value) {}
}`)
        let root = document.SyntaxTree.GetRoot()
        let args = root
            .DescendantNodes()
            .OfType[InvocationExpressionSyntax]()
            .Where((node InvocationExpressionSyntax) -> node.Expression.ToString() == "Sink")
            .Select((node InvocationExpressionSyntax) -> node.ArgumentList.Arguments[0].Expression)
            .ToArray()
        Assert.Equal(2, args.Length)

        // Already-declared string?[] M() is not projected.
        Assert.Null(QueryProjectedExpression(visitor, args[0]))

        // Oblivious string[] M() widened by MapReturnType to []string? reports projected string?[].
        let projectedReturn = Assert.IsAssignableFrom[IArrayTypeSymbol](QueryProjectedExpression(visitor, args[1]))
        Assert.Equal(NullableAnnotation.Annotated, projectedReturn.ElementNullableAnnotation)
    }

    shared {
        private func QueryProjectedExpression(visitor object, expression ExpressionSyntax) ITypeSymbol? {
            let query = Assert.IsAssignableFrom[MethodInfo](
                visitor
                    .GetType()
                    .GetMethod(
                        "GetManagedReferenceArrayProjectedExpressionType",
                        BindingFlags.Instance | BindingFlags.NonPublic
                    )
            )
            return query.Invoke(visitor, []object? {expression}) as ITypeSymbol
        }

        private func QueryProjectedArgument(visitor object, argument ExpressionSyntax) ITypeSymbol? {
            let query = Assert.IsAssignableFrom[MethodInfo](
                visitor
                    .GetType()
                    .GetMethod(
                        "TryGetManagedReferenceArrayProjectedArgumentType",
                        BindingFlags.Instance | BindingFlags.NonPublic
                    )
            )
            return query.Invoke(visitor, []object? {argument}) as ITypeSymbol
        }

        private func QueryEffectiveArgument(visitor object, argument ExpressionSyntax) ITypeSymbol? {
            let query = Assert.IsAssignableFrom[MethodInfo](
                visitor.GetType().GetMethod("GetEffectiveArgumentType", BindingFlags.Instance | BindingFlags.NonPublic)
            )
            return query.Invoke(visitor, []object? {argument}) as ITypeSymbol
        }

        private func QueryProjectedCollection(
            visitor object,
            collection CollectionExpressionSyntax,
            target INamedTypeSymbol
        ) INamedTypeSymbol? {
            let query = Assert.IsAssignableFrom[MethodInfo](
                visitor
                    .GetType()
                    .GetMethod(
                        "TryGetManagedReferenceArrayProjectedCollectionType",
                        BindingFlags.Instance | BindingFlags.NonPublic
                    )
            )
            return query.Invoke(visitor, []object? {collection, target}) as INamedTypeSymbol
        }

        private func CreateProbe(source string)(object, DocumentTranslationState, LoadedDocument) {
            let references = List[MetadataReference](
                CSharpProjectLoader.RuntimeReferences()
            ){MetadataReference.CreateFromFile(typeof(Gsharp.Values.ManagedRef[_]).Assembly.Location)}
            let project = CSharpProjectLoader.LoadInMemory([](string, string){("StrictDelta.cs", source)}, references)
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
            arguments[0] = TranslationContext(project.Compilation, document.SemanticModel, document.FilePath)
            arguments[1] = CSharpTypeMapper()
            let visitor = constructor.Invoke(arguments)
            let stateField = Assert.IsAssignableFrom[FieldInfo](
                visitorType.GetField("state", BindingFlags.Instance | BindingFlags.NonPublic)
            )
            return (visitor, Assert.IsType[DocumentTranslationState](stateField.GetValue(visitor)), document)
        }
    }
}
