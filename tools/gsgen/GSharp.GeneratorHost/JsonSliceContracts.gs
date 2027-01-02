package GSharp.GeneratorHost

import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System.Collections.Generic
import System.Linq

// System.Text.Json uses one CLR contract for types that differ only in reference nullability (#7169, #7305).
// For arrays, use the member's element type in metadata. Give the serializer a read-only view of the array.
// For other types, cast through object where a member meets the contract. Do not replace types in other places.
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
            for node in source.SyntaxTree.GetRoot().DescendantNodes() {
                this.Bridge(model, stub, node)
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
    // A '[]T' parameter of a generic accessor cannot: its CLR signature must match the declaring type's.
    // There, view the value with the erased type at the call.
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
                if SymbolEqualityComparer.Default.Equals(accessor.OriginalDefinition.Parameters[1].Type, erased) {
                    edits[array] = argument
                } else {
                    let value = call.ArgumentList.Arguments[1].Expression
                    edits[value] = SyntaxFactory.ParseExpression(
                        "(${erased.ToDisplayString(typeFormat)})(object)${value}"
                    )
                }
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

    // One node reads or writes a stub member. Cast the value if the nested nullability differs.
    private func Bridge(model SemanticModel, stub SyntaxTree, node SyntaxNode) {
        var value ExpressionSyntax? = nil
        var target ITypeSymbol? = nil
        var targetSymbol ISymbol? = nil
        var nullableResult = false
        if node is LambdaExpressionSyntax lambda &&
            lambda.ExpressionBody is {} body &&
            body is not AssignmentExpressionSyntax &&
            model.GetTypeInfo(lambda).ConvertedType is INamedTypeSymbol{DelegateInvokeMethod: {} invoke} {
            value = body
            target = invoke.ReturnType
            nullableResult = true
        } else if node is ArgumentSyntax argument &&
            argument.RefKindKeyword.RawKind == 0 &&
            model.GetOperation(argument) is IArgumentOperation{Parameter: {} parameter} {
            value = argument.Expression
            target = parameter.Type
            targetSymbol = parameter
        } else if node is AssignmentExpressionSyntax assignment {
            value = assignment.Right
            target = model.GetTypeInfo(assignment.Left).Type
            targetSymbol = model.GetSymbolInfo(assignment.Left).Symbol
        }
        if value == nil || target == nil {
            return
        }
        let symbol = model.GetSymbolInfo(value).Symbol
        let type = if symbol is IPropertySymbol property {
            property.Type
        } else if symbol is IFieldSymbol field {
            field.Type
        } else {
            model.GetTypeInfo(value).Type
        }
        if type == nil ||
            !(IsDeclaredIn(symbol, stub) || IsDeclaredIn(targetSymbol, stub)) ||
            !SymbolEqualityComparer.Default.Equals(type, target) ||
            !NeedsCast(value, type, target) {
            return
        }
        var typeName = target.ToDisplayString(typeFormat)
        if nullableResult && target.IsReferenceType && !typeName.EndsWith("?") {
            typeName += "?"
        }
        edits[value] = SyntaxFactory.ParseExpression("((${typeName})(object?)(${value}))")
    }

    shared {
        private func IsDeclaredIn(symbol ISymbol?, stub SyntaxTree) bool ->
        symbol != nil && symbol.Locations.Any((location Location) -> location.SourceTree == stub)

        // NullableElementSlice adapts these array pairs where a stub member is read. A cast is not such a read.
        // The parameterized object creator casts `args[i]` to the contract type (#7360).
        private func NeedsCast(value ExpressionSyntax, type ITypeSymbol, target ITypeSymbol) bool ->
        if IsSlicePair(type, target) {
            value is CastExpressionSyntax
        } else {
            HasNestedNullabilityDifference(type, target)
        }

        private func IsSlicePair(left ITypeSymbol, right ITypeSymbol) bool ->
        left is IArrayTypeSymbol{IsSZArray: true, ElementType: {IsReferenceType: true} element} &&
            right is IArrayTypeSymbol rightArray &&
            element is not IArrayTypeSymbol &&
            element.NullableAnnotation != rightArray.ElementType.NullableAnnotation &&
            !HasNestedNullabilityDifference(element, rightArray.ElementType)

        // The two types are the same CLR type.
        private func HasNestedNullabilityDifference(left ITypeSymbol, right ITypeSymbol) bool {
            if left is IArrayTypeSymbol leftArray && right is IArrayTypeSymbol rightArray {
                return HasNullabilityDifference(leftArray.ElementType, rightArray.ElementType)
            }
            if left is INamedTypeSymbol leftNamed && right is INamedTypeSymbol rightNamed {
                var i int32 = 0
                while i < leftNamed.TypeArguments.Length {
                    if HasNullabilityDifference(leftNamed.TypeArguments[i], rightNamed.TypeArguments[i]) {
                        return true
                    }
                    i++
                }
            }
            return false
        }

        private func HasNullabilityDifference(left ITypeSymbol, right ITypeSymbol) bool ->
        !left.IsValueType && (left.NullableAnnotation == NullableAnnotation.Annotated) !=
        (right.NullableAnnotation == NullableAnnotation.Annotated) || HasNestedNullabilityDifference(left, right)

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
