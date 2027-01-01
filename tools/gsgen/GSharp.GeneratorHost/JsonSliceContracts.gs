package GSharp.GeneratorHost

import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System.Collections.Generic
import System.Linq

// System.Text.Json uses one CLR contract for arrays that differ only in reference nullability (#7169).
// Use the member's element type in metadata. Give the serializer a read-only view of the array.
internal class JsonSliceContracts {
    private let edits Dictionary[SyntaxNode, SyntaxNode] = Dictionary[SyntaxNode, SyntaxNode]()
    private let models Dictionary[SyntaxTree, SemanticModel] = Dictionary[SyntaxTree, SemanticModel]()
    private let nullableGenericExact Dictionary[ITypeSymbol, ITypeSymbol] = Dictionary[ITypeSymbol, ITypeSymbol]()
    private let typeFormat SymbolDisplayFormat = SymbolDisplayFormat.FullyQualifiedFormat.AddMiscellaneousOptions(
        SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier
    )

    init(compilation CSharpCompilation, stub SyntaxTree, sources IEnumerable[GeneratedSourceResult]) {
        for source in sources {
            models.Add(source.SyntaxTree, compilation.GetSemanticModel(source.SyntaxTree))
        }
        for source in sources {
            let model = models[source.SyntaxTree]
            for call in source.SyntaxTree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]() {
                if model.GetSymbolInfo(call).Symbol is IMethodSymbol method {
                    if method.Name == "CreatePropertyInfo" &&
                        method
                            .ContainingType
                            .ToDisplayString() == "System.Text.Json.Serialization.Metadata.JsonMetadataServices" {
                        this.AdaptMetadata(model, stub, call, method)
                    } else {
                        this.AdaptSerialization(model, stub, call, method)
                    }
                }
            }
        }
    }

    internal func Rewrite(root SyntaxNode) SyntaxNode {
        if models.TryGetValue(root.SyntaxTree, out var model) {
            for entry in nullableGenericExact {
                RewriteNullableGenericOccurrences(model, root, entry.Value)
            }
        }
        let rootEdits = edits.Keys.Where((node SyntaxNode) -> node.SyntaxTree == root.SyntaxTree).ToList()
        return if rootEdits.Count == 0 {
            root
        } else {
            root.ReplaceNodes[SyntaxNode, SyntaxNode](
                rootEdits,
                (original SyntaxNode, _ SyntaxNode) -> edits[original].WithTriviaFrom(original)
            )
        }
    }

    private func AdaptMetadata(
        model SemanticModel,
        stub SyntaxTree,
        call InvocationExpressionSyntax,
        method IMethodSymbol
    ) {
        if call.Expression is not MemberAccessExpressionSyntax access ||
            access.Name is not GenericNameSyntax callName ||
            call.ArgumentList.Arguments.Count != 2 ||
            model.GetSymbolInfo(call.ArgumentList.Arguments[1].Expression).Symbol is not ILocalSymbol local ||
            local.DeclaringSyntaxReferences.Length != 1 ||
            local.DeclaringSyntaxReferences[0].GetSyntax() is not VariableDeclaratorSyntax variable ||
            variable.Initializer?.Value is not ObjectCreationExpressionSyntax creation ||
            creation.Initializer is not{} initializer ||
            creation.Type.DescendantNodesAndSelf().OfType[GenericNameSyntax]().FirstOrDefault() is not{} infoName ||
            method.TypeArguments.Length != 1 {
            return
        }
        for entry in initializer.Expressions.OfType[AssignmentExpressionSyntax]() {
            if entry.Right is not LambdaExpressionSyntax lambda || entry.Left is not IdentifierNameSyntax name {
                continue
            }
            let member ExpressionSyntax? = if name.Identifier.ValueText == "Getter" {
                lambda.ExpressionBody
            } else if name.Identifier.ValueText == "Setter" &&
                lambda.ExpressionBody is AssignmentExpressionSyntax setter {
                setter.Left
            } else {
                nil
            }
            if member != nil && NullableElementSlice(model, stub, member, method.TypeArguments[0]) is {} array {
                let argument = SyntaxFactory.ParseTypeName(array.ElementType.ToDisplayString(typeFormat) + "[]")
                edits[infoName.TypeArgumentList.Arguments[0]] = argument
                edits[callName.TypeArgumentList.Arguments[0]] = argument
                return
            }
            if member != nil && NullableGenericTypeArgument(model, stub, member, method.TypeArguments[0]) is {} exact {
                RememberNullableGenericTypes(method.TypeArguments[0], exact)
                let argument = SyntaxFactory.ParseTypeName(exact.ToDisplayString(typeFormat))
                edits[infoName.TypeArgumentList.Arguments[0]] = argument
                edits[callName.TypeArgumentList.Arguments[0]] = argument
                return
            }
        }
    }

    private func AdaptSerialization(
        model SemanticModel,
        stub SyntaxTree,
        call InvocationExpressionSyntax,
        method IMethodSymbol
    ) {
        if method.DeclaredAccessibility != Accessibility.Private ||
            method.Parameters.Length != 2 ||
            call.ArgumentList.Arguments.Count != 2 ||
            method.Parameters[0].Type.ToDisplayString() != "System.Text.Json.Utf8JsonWriter" ||
            method.DeclaringSyntaxReferences.Length != 1 ||
            method.DeclaringSyntaxReferences[0].GetSyntax() is not MethodDeclarationSyntax declaration ||
            !models.TryGetValue(declaration.SyntaxTree, out var handlerModel) {
            return
        }
        if NullableGenericTypeArgument(
            model,
            stub,
            call.ArgumentList.Arguments[1].Expression,
            method.Parameters[1].Type
        ) is {} exact &&
            declaration.ParameterList.Parameters[1].Type is {} parameterType &&
            !edits.ContainsKey(parameterType) {
            RememberNullableGenericTypes(method.Parameters[1].Type, exact)
            edits[parameterType] = SyntaxFactory.ParseTypeName(exact.ToDisplayString(typeFormat))
        }
        if NullableElementSlice(
            model,
            stub,
            call.ArgumentList.Arguments[1].Expression,
            method.Parameters[1].Type
        ) is not{} array ||
            declaration.ParameterList.Parameters[1].Type is not NullableTypeSyntax parameterType ||
            edits.ContainsKey(parameterType) {
            return
        }
        let lengths = List[SimpleNameSyntax]()
        for name in declaration.DescendantNodes().OfType[IdentifierNameSyntax]() {
            if !SymbolEqualityComparer.Default.Equals(handlerModel.GetSymbolInfo(name).Symbol, method.Parameters[1]) {
                continue
            }
            if name.Parent is MemberAccessExpressionSyntax access && access.Name.Identifier.ValueText == "Length" {
                lengths.Add(access.Name)
            } else if !(
                name.Parent is IsPatternExpressionSyntax{
                    Pattern: ConstantPatternSyntax{Expression: LiteralExpressionSyntax literal}
                } &&
                    literal.IsKind(SyntaxKind.NullLiteralExpression)
            ) &&
                !(
                    name.Parent is ElementAccessExpressionSyntax index &&
                        index.Parent is ArgumentSyntax argument &&
                        argument.RefKindKeyword.RawKind == 0
                ) {
                return
            }
        }
        edits[parameterType] = SyntaxFactory.ParseTypeName(
            "global::System.Collections.Generic.IReadOnlyList<${array.ElementType.ToDisplayString(typeFormat)}>?"
        )
        for name in lengths {
            edits[name] = SyntaxFactory.IdentifierName("Count")
        }
    }

    private func RememberNullableGenericTypes(erased ITypeSymbol, exact ITypeSymbol) {
        if exact is not INamedTypeSymbol exactNamed ||
            erased is not INamedTypeSymbol erasedNamed ||
            !SymbolEqualityComparer.Default.Equals(exactNamed.OriginalDefinition, erasedNamed.OriginalDefinition) ||
            exactNamed.TypeArguments.Length != erasedNamed.TypeArguments.Length {
            return
        }
        if HasNullableGenericDifference(exact, erased) && !nullableGenericExact.ContainsKey(erased) {
            nullableGenericExact.Add(erased, exact)
        }
        var i int32 = 0
        while i < exactNamed.TypeArguments.Length {
            RememberNullableGenericTypes(erasedNamed.TypeArguments[i], exactNamed.TypeArguments[i])
            i++
        }
    }

    shared {
        private func NullableElementSlice(
            model SemanticModel,
            stub SyntaxTree,
            expression ExpressionSyntax,
            erased ITypeSymbol
        ) IArrayTypeSymbol? {
            let symbol = model.GetSymbolInfo(expression).Symbol
            let type = if symbol is IPropertySymbol property {
                property.Type
            } else if symbol is IFieldSymbol field {
                field.Type
            } else {
                nil
            }
            return if symbol != nil &&
                type is IArrayTypeSymbol{IsSZArray: true, ElementType: {IsReferenceType: true} element} array &&
                erased is IArrayTypeSymbol erasedArray &&
                symbol.Locations.Any((location Location) -> location.SourceTree == stub) &&
                SymbolEqualityComparer.Default.Equals(array, erasedArray) &&
                !SymbolEqualityComparer.IncludeNullability.Equals(element, erasedArray.ElementType) &&
                SymbolEqualityComparer.IncludeNullability.Equals(
                    element,
                    erasedArray.ElementType.WithNullableAnnotation(NullableAnnotation.Annotated)
                ) &&
                element is not IArrayTypeSymbol {
                array
            } else {
                nil
            }
        }

        private func NullableGenericTypeArgument(
            model SemanticModel,
            stub SyntaxTree,
            expression ExpressionSyntax,
            erased ITypeSymbol
        ) ITypeSymbol? {
            let symbol = model.GetSymbolInfo(expression).Symbol
            let type = if symbol is IPropertySymbol property {
                property.Type
            } else if symbol is IFieldSymbol field {
                field.Type
            } else {
                nil
            }
            return if symbol != nil &&
                type is INamedTypeSymbol &&
                erased is INamedTypeSymbol &&
                symbol.Locations.Any((location Location) -> location.SourceTree == stub) &&
                HasNullableGenericDifference(type, erased) {
                type
            } else {
                nil
            }
        }

        private func HasNullableGenericDifference(exact ITypeSymbol, erased ITypeSymbol) bool {
            if exact is INamedTypeSymbol exactNamed &&
                erased is INamedTypeSymbol erasedNamed &&
                exactNamed.IsGenericType &&
                erasedNamed.IsGenericType &&
                SymbolEqualityComparer.Default.Equals(exactNamed.OriginalDefinition, erasedNamed.OriginalDefinition) &&
                exactNamed.TypeArguments.Length == erasedNamed.TypeArguments.Length {
                var i int32 = 0
                while i < exactNamed.TypeArguments.Length {
                    let exactArgument = exactNamed.TypeArguments[i]
                    let erasedArgument = erasedNamed.TypeArguments[i]
                    if !SymbolEqualityComparer.IncludeNullability.Equals(exactArgument, erasedArgument) &&
                        (
                            SymbolEqualityComparer.IncludeNullability.Equals(
                                exactArgument,
                                erasedArgument.WithNullableAnnotation(NullableAnnotation.Annotated)
                            ) ||
                                HasNullableGenericDifference(exactArgument, erasedArgument)
                        ) {
                        return true
                    }
                    i++
                }
            }
            return false
        }

        private func NullableGenericSymbolMatch(exact ITypeSymbol, actual ITypeSymbol) bool ->
        HasNullableGenericDifference(exact, actual)
    }

    private func RewriteNullableGenericOccurrences(model SemanticModel, root SyntaxNode, exact ITypeSymbol) {
        for type in root.DescendantNodesAndSelf().OfType[NameSyntax]() {
            let actual = if model.GetSymbolInfo(type).Symbol is INamedTypeSymbol named { named } else { nil }
            if actual != nil &&
                NullableGenericSymbolMatch(exact, actual) &&
                type.Parent is not NullableTypeSyntax &&
                type.Parent is not QualifiedNameSyntax &&
                type.Parent is not AliasQualifiedNameSyntax &&
                !type.Ancestors().OfType[TypeOfExpressionSyntax]().Any() &&
                !edits.ContainsKey(type) {
                edits[type] = SyntaxFactory.ParseTypeName(
                    exact.WithNullableAnnotation(NullableAnnotation.NotAnnotated).ToDisplayString(typeFormat)
                )
            }
        }
        for type in root.DescendantNodesAndSelf().OfType[NullableTypeSyntax]() {
            let actual = model.GetTypeInfo(type).Type
            if actual != nil &&
                NullableGenericSymbolMatch(exact, actual) &&
                !type.Ancestors().OfType[TypeOfExpressionSyntax]().Any() &&
                !edits.ContainsKey(type) {
                edits[type] = SyntaxFactory.ParseTypeName(exact.ToDisplayString(typeFormat))
            }
        }
        for call in root.DescendantNodesAndSelf().OfType[InvocationExpressionSyntax]() {
            if call.Expression is not MemberAccessExpressionSyntax access ||
                access.Name is not GenericNameSyntax genericName ||
                model.GetSymbolInfo(call).Symbol is not IMethodSymbol method ||
                method.ContainingType.ToDisplayString() !=
            "System.Text.Json.Serialization.Metadata.JsonMetadataServices" ||
                method.TypeArguments.Length < 2 ||
                exact is not INamedTypeSymbol exactCollection ||
                method.TypeArguments[0] is not INamedTypeSymbol actualCollection ||
                !SymbolEqualityComparer.Default.Equals(
                    exactCollection.OriginalDefinition,
                    actualCollection.OriginalDefinition
                ) ||
                exactCollection.TypeArguments.Length != method.TypeArguments.Length - 1 ||
                exactCollection.TypeArguments.Length != genericName.TypeArgumentList.Arguments.Count - 1 ||
                !NullableGenericSymbolMatch(exact, actualCollection) {
                continue
            }
            var i int32 = 0
            while i < exactCollection.TypeArguments.Length {
                let actualArgument = method.TypeArguments[i + 1]
                let exactArgument = exactCollection.TypeArguments[i]
                let argumentSyntax = genericName.TypeArgumentList.Arguments[i + 1]
                if SymbolEqualityComparer.Default.Equals(exactArgument, actualArgument) &&
                    !SymbolEqualityComparer.IncludeNullability.Equals(exactArgument, actualArgument) &&
                    !edits.ContainsKey(argumentSyntax) {
                    edits[argumentSyntax] = SyntaxFactory.ParseTypeName(exactArgument.ToDisplayString(typeFormat))
                }
                i++
            }
        }
    }
}
