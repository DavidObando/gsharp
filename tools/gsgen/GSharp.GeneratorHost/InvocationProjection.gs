package GSharp.GeneratorHost

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GsConversion = GSharp.Core.CodeAnalysis.Binding.Conversion
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Reflection
import System.Text

/// Projects static calls independently of executable bodies. See ADR-0237.
internal class InvocationProjection : BoundTreeWalker {
    private let calls List[BoundImportedCallExpression] = List[BoundImportedCallExpression]()

    private let initializers Dictionary[VariableSymbol, BoundExpression] = Dictionary[VariableSymbol, BoundExpression]()

    protected override func VisitVariableDeclaration(node BoundVariableDeclaration) {
        if node.Initializer is {} initializer && node.Variable.IsReadOnly {
            initializers[node.Variable] = initializer
        }
        base.VisitVariableDeclaration(node)
    }

    private func HandlerFunction(expression BoundExpression) FunctionSymbol? {
        var current = expression
        let seen = HashSet[VariableSymbol]()
        while true {
            if current is BoundConversionExpression conversion {
                if conversion.Expression is not BoundFunctionLiteralExpression &&
                    !GsConversion.Classify(conversion.Expression.Type, conversion.Type).IsImplicit {
                    return nil
                }
                current = conversion.Expression
            } else if current is BoundVariableExpression variable &&
                seen.Add(variable.Variable) &&
                initializers.TryGetValue(variable.Variable, out var initializer) {
                current = initializer
            } else {
                break
            }
        }
        return switch current {
            case literal is BoundFunctionLiteralExpression: literal.Function
            default: default(FunctionSymbol?)
        }
    }

    override func VisitExpression(node BoundExpression?) {
        if node is BoundFunctionLiteralExpression literal {
            VisitStatement(literal.Body)
        }
        base.VisitExpression(node)
    }

    protected override func VisitImportedCallExpression(node BoundImportedCallExpression) {
        if !node.IsElidedConditionalCall && InvocationInterception.CallSyntax(node.Syntax) != nil {
            calls.Add(node)
        }
        base.VisitImportedCallExpression(node)
    }

    shared {
        private func IsIdentifier(name string) bool -> SyntaxFacts.IsValidIdentifier(name) ||
            SyntaxFacts.GetKeywordKind(name) != SyntaxKind.None ||
            SyntaxFacts.GetContextualKeywordKind(name) != SyntaxKind.None

        private func EscapeIdentifier(name string) string -> if SyntaxFacts.GetKeywordKind(name) != SyntaxKind.None ||
            SyntaxFacts.GetContextualKeywordKind(name) != SyntaxKind.None {
            "@" + name
        } else {
            name
        }

        private func IsWitnessTypeAccessible(type TypeSymbol) bool -> IsWitnessTypeAccessibleCore(
            type,
            HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        )

        private func IsWitnessTypeAccessibleCore(type TypeSymbol, seen HashSet[TypeSymbol]) bool {
            let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type) ?? type
            if !seen.Add(bare) {
                return true
            }
            if bare is NullableTypeSymbol nullable {
                return IsWitnessTypeAccessibleCore(nullable.UnderlyingType, seen)
            }
            let accessibility = switch bare {
                case source is StructSymbol when ImportedSymbolQueries.IsSourceAggregate(source): source.Accessibility
                case source is InterfaceSymbol when ImportedSymbolQueries.IsSourceAggregate(
                    source
                ): source.Accessibility
                case source is EnumSymbol when ImportedSymbolQueries.IsSourceAggregate(source): source.Accessibility
                case source is DelegateTypeSymbol: source.Accessibility
                default: Accessibility.Public
            }
            if accessibility != Accessibility.Public && accessibility != Accessibility.Internal {
                return false
            }
            let metadata = switch bare {
                case definition is MetadataTypeSymbol: definition
                case constructed is ConstructedMetadataTypeSymbol: constructed.Definition
                default: default(MetadataTypeSymbol?)
            }
            if metadata != nil {
                for var current MetadataTypeSymbol? = metadata; current != nil; current = current?.EnclosingType {
                    let visibility = current.Attributes & TypeAttributes.VisibilityMask
                    if visibility != TypeAttributes.Public && visibility != TypeAttributes.NestedPublic {
                        return false
                    }
                }
            } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && !clr.IsVisible {
                return false
            }
            if bare.ContainingType is {} containing && !IsWitnessTypeAccessibleCore(containing, seen) {
                return false
            }
            for element in bare.GetElementPositions() {
                if !IsWitnessTypeAccessibleCore(element, seen) {
                    return false
                }
            }
            return true
        }

        func Append(compilation Compilation, stub string) string {
            let walker = InvocationProjection()
            for pair in BoundProgramOrder.Functions(compilation.BoundProgram) {
                walker.VisitStatement(pair.Value)
            }
            walker.VisitStatement(compilation.BoundProgram.Statement)
            let builder = StringBuilder(stub)
            let seen = HashSet[string](StringComparer.Ordinal)
            var index = 0
            let unit = CSharpSyntaxTree.ParseText(stub).GetCompilationUnitRoot()
            let names = HashSet[string](StringComparer.Ordinal)
            for member in unit.Members {
                if member is BaseNamespaceDeclarationSyntax namespace_ {
                    names.Add(namespace_.Name.GetFirstToken().ValueText)
                } else if member is BaseTypeDeclarationSyntax type {
                    names.Add(type.Identifier.ValueText)
                } else if member is DelegateDeclarationSyntax delegate_ {
                    names.Add(delegate_.Identifier.ValueText)
                }
            }
            var helper = "__GsgenInvocations"
            var suffix = 0
            while names.Contains(helper) {
                suffix++
                helper = "__GsgenInvocations" + suffix.ToString(CultureInfo.InvariantCulture)
            }
            builder.Append("internal static class ").Append(helper).AppendLine(" {")
            for call in walker.calls.OrderBy(
                (call BoundImportedCallExpression) -> InvocationInterception.Key(call.Syntax)!!,
                StringComparer.Ordinal
            ) {
                let key = InvocationInterception.Key(call.Syntax)!!
                if !seen.Add(key) {
                    continue
                }
                let method = call.Function.Method
                if call.Arguments.Any((argument BoundExpression) -> TypeSymbol.ContainsTypeParameter(argument.Type)) {
                    continue
                }
                let methodName = method.Name
                if !IsIdentifier(methodName) {
                    continue
                }
                let declaringType = method.DeclaringType
                if declaringType is not{} ownerType ||
                    !method.IsStatic ||
                    !method.IsPublic ||
                    !ownerType.IsVisible ||
                    method.IsGenericMethod ||
                    ownerType.IsGenericType ||
                    ownerType.ContainsGenericParameters ||
                    method.GetParameters().Length != call.Arguments.Length ||
                    !call.ArgumentRefKinds.IsDefaultOrEmpty &&
                    call.ArgumentRefKinds.Any((kind RefKind) -> kind != RefKind.None) {
                    continue
                }
                let speller = GsToCSharpTypeSpeller()
                let parameters = List[string]()
                let arguments = List[string]()
                var supported = true
                for var i = 0; i < call.Arguments.Length; i++ {
                    var argument = call.Arguments[i]
                    if method.GetParameters()[i].ParameterType.FullName == "System.Delegate" &&
                        argument is BoundConversionExpression conversion &&
                        MetadataTypeSymbolQueries.GetFullNameOrName(conversion.Type) == "System.Delegate" {
                        argument = conversion.Expression
                    }
                    if TypeSymbol.ContainsTypeParameter(argument.Type) || !IsWitnessTypeAccessible(argument.Type) {
                        supported = false
                        break
                    }
                    let name = "arg" + i.ToString(CultureInfo.InvariantCulture)
                    let parameterSymbol = ClrNullability.GetParameterTypeSymbol(method.GetParameters()[i])
                    if !IsWitnessTypeAccessible(parameterSymbol) {
                        supported = false
                        break
                    }
                    let parameterType = speller.Spell(parameterSymbol)
                    let handler = if method.GetParameters()[i].ParameterType.FullName == "System.Delegate" {
                        walker.HandlerFunction(argument)
                    } else {
                        default(FunctionSymbol?)
                    }
                    if method.GetParameters()[i].ParameterType.FullName == "System.Delegate" && handler == nil {
                        supported = false
                        break
                    }
                    if handler != nil {
                        if !handler.Attributes.IsDefaultOrEmpty ||
                            handler.Parameters.Any(
                                (parameter ParameterSymbol) -> !parameter.Attributes.IsDefaultOrEmpty ||
                                    parameter.HasExplicitDefaultValue ||
                                    parameter.IsScoped ||
                                    parameter.IsVariadic ||
                                    parameter.RefKind == RefKind.RefReadOnly
                            ) {
                            supported = false
                            break
                        }
                        if handler.Parameters.Any((parameter ParameterSymbol) -> !IsIdentifier(parameter.Name)) {
                            supported = false
                            break
                        }
                        let target = argument.Type.StripReferenceNullability(deep: false) as DelegateTypeSymbol
                        if target != nil &&
                            (
                                !IsWitnessTypeAccessible(target.ReturnType) ||
                                    target.Parameters.Any(
                                        (parameter ParameterSymbol) -> !IsWitnessTypeAccessible(parameter.Type) ||
                                            parameter.IsScoped ||
                                            parameter.IsVariadic ||
                                            parameter.RefKind == RefKind.RefReadOnly ||
                                            !IsIdentifier(parameter.Name)
                                    )
                            ) {
                            supported = false
                            break
                        }
                        var lambdaParameters = string.Join(
                            ", ",
                            handler.Parameters.Select((parameter ParameterSymbol) -> EscapeIdentifier(parameter.Name))
                        )
                        if handler.Parameters.Any((parameter ParameterSymbol) -> parameter.RefKind != RefKind.None) {
                            // Explicitly typed lambda parameters must match the delegate being cast to,
                            // not a possibly variant delegate from which the handler was converted.
                            if target == nil || target.Parameters.Length != handler.Parameters.Length {
                                supported = false
                                break
                            }
                            lambdaParameters = GsStubRenderer(speller).RenderParameters(
                                target.Parameters,
                                includeDefaults: false,
                                escapeIdentifiers: true,
                                parameterNames: handler.Parameters
                            )
                        }
                        arguments.Add(
                            "(global::System.Delegate)(" +
                                speller.Spell(argument.Type) +
                                ")((" +
                                lambdaParameters +
                                ") => throw null!)"
                        )
                        continue
                    } else {
                        parameters.Add(speller.Spell(argument.Type) + " " + name)
                    }
                    if argument is BoundLiteralExpression literal && literal.Value is string value {
                        arguments.Add("(" + parameterType + ")" + SymbolDisplay.FormatLiteral(value, true))
                    } else {
                        arguments.Add("(" + parameterType + ")" + name)
                    }
                }
                if !supported || speller.Fallbacks.Count != 0 {
                    continue
                }
                let ownerParts = ownerType.FullName!!.Replace('+', '.').Split('.')
                if ownerParts.Any((part string) -> !IsIdentifier(part)) {
                    continue
                }
                let owner = string.Join(".", ownerParts.Select(EscapeIdentifier))
                let witness = StringBuilder()
                witness
                    .Append("static void Site")
                    .Append(index.ToString(CultureInfo.InvariantCulture))
                    .Append('(')
                    .Append(string.Join(", ", parameters))
                    .AppendLine(") {")
                witness
                    .Append("global::")
                    .Append(owner)
                    .Append('.')
                    .Append(EscapeIdentifier(methodName))
                    .Append("/*")
                    .Append(key)
                    .Append("*/(")
                    .Append(string.Join(", ", arguments))
                    .AppendLine("); }")
                let witnessTree = CSharpSyntaxTree.ParseText("class __Witness {" + witness.ToString() + "}")
                if witnessTree.GetRoot().DescendantNodes().OfType[PointerTypeSyntax]().Any() ||
                    witnessTree.GetRoot().DescendantNodes().OfType[FunctionPointerTypeSyntax]().Any() ||
                    witnessTree
                        .GetDiagnostics()
                        .Any(
                            (diagnostic Microsoft.CodeAnalysis.Diagnostic) ->
                            diagnostic.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error
                        ) {
                    continue
                }
                builder.Append(witness)
                index++
            }
            builder.AppendLine("}")
            return builder.ToString()
        }
    }
}
