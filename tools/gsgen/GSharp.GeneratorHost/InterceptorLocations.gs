package GSharp.GeneratorHost

import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Linq

/// Replaces Roslyn projection identities with checksum-bound G# identities.
internal class InterceptorLocations : CSharpSyntaxRewriter {
    private let locations Dictionary[string, string]

    init(locations Dictionary[string, string]) {
        this.locations = locations
    }

    internal prop SourceModel SemanticModel? {
        get;
        set;
    }

    internal prop HasUnmappedLocation bool {
        get;
        private set;
    }

    override func VisitAttribute(node AttributeSyntax) SyntaxNode? {
        if SourceModel is {} model && model.GetSymbolInfo(node).Symbol is IMethodSymbol constructor &&
            constructor
            .ContainingType
            .ToDisplayString() == "System.Runtime.CompilerServices.InterceptsLocationAttribute" {
            let arguments = node.ArgumentList?.Arguments
            if arguments is {} args &&
                args.Count == 2 &&
                args[0].Expression is LiteralExpressionSyntax version &&
                version.Token.Value is int32 value &&
                value == 1 &&
                args[1].Expression is LiteralExpressionSyntax data &&
                data.Token.Value is string encoded {
                if !locations.TryGetValue(encoded, out var mapped) {
                    HasUnmappedLocation = true
                    return node
                }
                return node.WithArgumentList(
                    node.ArgumentList!!.WithArguments(
                        args.Replace(
                            args[1],
                            args[1].WithExpression(
                                SyntaxFactory.LiteralExpression(
                                    SyntaxKind.StringLiteralExpression,
                                    SyntaxFactory.Literal(mapped)
                                )
                            )
                        )
                    )
                )
            }
        }
        return base.VisitAttribute(node)
    }

    shared {
        func Create(compilation CSharpCompilation, tree SyntaxTree) InterceptorLocations {
            let locations = Dictionary[string, string](StringComparer.Ordinal)
            let model = compilation.GetSemanticModel(tree)
            for call in tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]() {
                for trivia in call.Expression.GetTrailingTrivia() {
                    let comment = trivia.ToString()
                    if comment.StartsWith("/*gsharp-v1:", StringComparison.Ordinal) {
                        let location = model.GetInterceptableLocation(call)
                        if location != nil {
                            locations[location.Data] = comment.Substring(2, comment.Length - 4)
                        }
                    }
                }
            }
            return InterceptorLocations(locations)
        }
    }
}
