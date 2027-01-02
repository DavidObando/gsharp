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

    internal func Rewrite(root SyntaxNode) SyntaxNode -> root.ReplaceNodes[SyntaxNode, SyntaxNode](
        edits.Keys.Where((node SyntaxNode) -> node.SyntaxTree == root.SyntaxTree),
        (original SyntaxNode, _ SyntaxNode) -> edits[original].WithTriviaFrom(original)
    )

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
                this.AdaptAccessor(model, initializer, method.TypeArguments[0], argument)
                return
            }
        }
    }

    // An init-only member is set by a call to a generated '@UnsafeAccessor' function, not by an assignment (#7420).
    // The setter passes it the adapted value, so its parameter takes the member's element type too.
    private func AdaptAccessor(
        model SemanticModel,
        initializer InitializerExpressionSyntax,
        erased ITypeSymbol,
        argument TypeSyntax
    ) {
        for entry in initializer.Expressions.OfType[AssignmentExpressionSyntax]() {
            if entry.Left is IdentifierNameSyntax name &&
                name.Identifier.ValueText == "Setter" &&
                entry.Right is LambdaExpressionSyntax lambda &&
                lambda.ExpressionBody is InvocationExpressionSyntax call &&
                model.GetSymbolInfo(call).Symbol is IMethodSymbol accessor &&
                accessor.IsExtern &&
                accessor.Parameters.Length == 2 &&
                SymbolEqualityComparer.Default.Equals(accessor.Parameters[1].Type, erased) &&
                accessor.Parameters[1].DeclaringSyntaxReferences.Length == 1 &&
                accessor.Parameters[1].DeclaringSyntaxReferences[0].GetSyntax() is ParameterSyntax parameter &&
                parameter.Type?.DescendantNodesAndSelf().OfType[ArrayTypeSyntax]().FirstOrDefault() is {} array {
                edits[array] = argument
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
            !models.TryGetValue(declaration.SyntaxTree, out var handlerModel) ||
            NullableElementSlice(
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
    }
}
