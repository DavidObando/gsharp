package GSharp.GeneratorHost

import DiagnosticSeverity = Microsoft.CodeAnalysis.DiagnosticSeverity
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GsConversion = GSharp.Core.CodeAnalysis.Binding.Conversion
import IMethodSymbol = Microsoft.CodeAnalysis.IMethodSymbol
import MetadataReference = Microsoft.CodeAnalysis.MetadataReference
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import NullableContextOptions = Microsoft.CodeAnalysis.NullableContextOptions
import OutputKind = Microsoft.CodeAnalysis.OutputKind
import RoslynSyntaxTree = Microsoft.CodeAnalysis.SyntaxTree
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
        private func IsExtensionMethod(method MethodInfo) bool {
            try {
                return method
                    .GetCustomAttributesData()
                    .Any(
                        (attribute CustomAttributeData) -> attribute.AttributeType.FullName ==
                        "System.Runtime.CompilerServices.ExtensionAttribute"
                    )
            } catch (Exception) {
                return false
            }
        }

        private func ReceiverSyntax(argument BoundExpression) GSharp.Core.CodeAnalysis.Syntax.SyntaxNode? {
            var current = argument
            while current is BoundConversionExpression conversion {
                current = conversion.Expression
            }
            return current.Syntax
        }

        /// Strips the conversions the binder inserted around an argument (which carry no syntax,
        /// the operand's syntax, or the call's syntax), leaving the expression the user wrote; a
        /// user-written cast keeps its own syntax node.
        private func Written(
            argument BoundExpression,
            callSyntax GSharp.Core.CodeAnalysis.Syntax.SyntaxNode?
        ) BoundExpression {
            var current = argument
            while current is BoundConversionExpression conversion &&
                (
                    conversion.Syntax == nil ||
                        object.ReferenceEquals(conversion.Syntax, conversion.Expression.Syntax) ||
                        object.ReferenceEquals(conversion.Syntax, callSyntax)
                ) {
                current = conversion.Expression
            }
            return current
        }

        /// Projects a G# function literal as an explicitly typed C# lambda with an explicit return
        /// type taken from the bound delegate's `Invoke`. Generators that classify arguments by
        /// syntax (for example the OpenAPI generator) still see a lambda, and the parameter and
        /// return types pin the overload that G# bound.
        private func LambdaWitness(
            argument BoundExpression,
            parameterType Type,
            speller GsToCSharpTypeSpeller
        ) string? {
            var current = argument
            while current is BoundConversionExpression conversion {
                current = conversion.Expression
            }
            if current is not BoundFunctionLiteralExpression literal {
                return nil
            }
            let invoke = parameterType.GetMethod("Invoke")
            if invoke == nil ||
                invoke.ReturnType.IsByRef ||
                invoke.GetParameters().Length != literal.Function.Parameters.Length ||
                literal.Function.Parameters.Any((parameter ParameterSymbol) -> !IsIdentifier(parameter.Name)) {
                return nil
            }
            let parts = List[string]()
            let invokeParameters = invoke.GetParameters()
            for var i = 0; i < invokeParameters.Length; i++ {
                let parameter = invokeParameters[i]
                let type = ClrNullability.GetParameterTypeSymbol(parameter)
                if !IsWitnessTypeAccessible(type) {
                    return nil
                }
                let modifier = if !parameter.ParameterType.IsByRef {
                    ""
                } else if parameter.IsOut {
                    "out "
                } else if parameter.IsIn {
                    "in "
                } else {
                    "ref "
                }
                parts.Add(modifier + speller.Spell(type) + " " + EscapeIdentifier(literal.Function.Parameters[i].Name))
            }
            var returnType = "void"
            if invoke.ReturnType.FullName != "System.Void" {
                let symbol = ClrNullability.GetReturnTypeSymbol(invoke)
                if !IsWitnessTypeAccessible(symbol) {
                    return nil
                }
                returnType = speller.Spell(symbol)
            }
            return returnType + " (" + string.Join(", ", parts) + ") => throw null!"
        }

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

        private func Walk(compilation Compilation) InvocationProjection {
            let walker = InvocationProjection()
            // #6631: one enumeration of every bound root that holds user calls, so an initializer
            // kind cannot be missed here while the interceptor pass rewrites it.
            BoundProgramOrder.VisitUserCode(
                compilation.BoundProgram,
                (node BoundExpression) -> {
                    walker.VisitExpression(node)
                    return node
                },
                (node BoundStatement) -> {
                    walker.VisitStatement(node)
                    return node
                }
            )
            return walker
        }

        /// Maps each call key to the method G# bound, so tests can check that Roslyn resolves
        /// every witness to the same method.
        internal func BoundTargets(compilation Compilation) Dictionary[string, MethodInfo] {
            let targets = Dictionary[string, MethodInfo](StringComparer.Ordinal)
            for call in Walk(compilation).calls {
                targets.TryAdd(InvocationInterception.Key(call.Syntax)!!, call.Function.Method)
            }
            return targets
        }

        func Append(compilation Compilation, stub string) string {
            return Append(compilation, stub, DerivedReferences(compilation), List[GeneratorHostDiagnostic]())
        }

        /// The metadata references of the G# compilation, for callers that do not pass the
        /// generator references: its explicit assemblies, then the host BCL for any assembly
        /// they do not name (the policy of (cref:ReferenceResolver)).
        private func DerivedReferences(compilation Compilation) IReadOnlyList[MetadataReference] {
            let paths = List[string]()
            if compilation.References is {} resolver {
                for assembly in resolver.Assemblies {
                    if ReferenceResolver.TryGetAssemblyPath(assembly, out var path) {
                        paths.Add(path)
                    }
                }
            }
            let names = HashSet[string](paths.Select(System.IO.Path.GetFileName), StringComparer.OrdinalIgnoreCase)
            for path in ReferenceResolver.HostTrustedPlatformAssemblyPaths() {
                if names.Add(System.IO.Path.GetFileName(path)) {
                    paths.Add(path)
                }
            }
            return paths
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
                .ToList()
        }

        /// Appends one witness per projectable call. Each call's forms are tried in a fixed order,
        /// from the syntax-preserving form to the most explicit one, and the first form that
        /// Roslyn resolves to the method G# bound is kept. A call without such a form gets no
        /// witness and a GS9211 note, so a generator can never intercept a different method.
        func Append(
            compilation Compilation,
            stub string,
            references IReadOnlyList[MetadataReference],
            diagnostics List[GeneratorHostDiagnostic]
        ) string {
            let walker = Walk(compilation)
            let builder = StringBuilder(stub)
            let seen = HashSet[string](StringComparer.Ordinal)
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
            let options = CSharpParseOptions(LanguageVersion.Latest)
            let sites = List[(Call BoundImportedCallExpression, Key string, First RoslynSyntaxTree, FirstForm int32)]()
            for call in walker.calls.OrderBy(
                (call BoundImportedCallExpression) -> InvocationInterception.Key(call.Syntax)!!,
                StringComparer.Ordinal
            ) {
                let key = InvocationInterception.Key(call.Syntax)!!
                if !seen.Add(key) {
                    continue
                }
                for var form = 0; form < 4; form++ {
                    if Witness(
                        walker,
                        call,
                        key,
                        helper,
                        sites.Count,
                        options,
                        (form & 1) != 0,
                        (form & 2) != 0
                    ) is {} witness {
                        sites.Add((call, key, witness, form))
                        break
                    }
                }
            }
            for witness in ResolveForms(stub, references, walker, helper, options, sites, diagnostics) {
                builder.Append(witness)
            }
            return builder.ToString()
        }

        /// Picks, for each site, the first form that Roslyn resolves to the bound method. Each
        /// witness is its own syntax tree, so a fallback replaces one tree in the compilation.
        /// Sites are checked in key order and forms in their fixed order. O(f·s) semantic
        /// queries, f the forms per site (at most 4) and s the sites.
        private func ResolveForms(
            stub string,
            references IReadOnlyList[MetadataReference],
            walker InvocationProjection,
            helper string,
            options CSharpParseOptions,
            sites List[(Call BoundImportedCallExpression, Key string, First RoslynSyntaxTree, FirstForm int32)],
            diagnostics List[GeneratorHostDiagnostic]
        ) IReadOnlyList[string] {
            let chosen = List[string]()
            if sites.Count == 0 {
                return chosen
            }
            let trees = [sites.Count]RoslynSyntaxTree
            for var i = 0; i < sites.Count; i++ {
                trees[i] = sites[i].First
            }
            var roslyn = CSharpCompilation.Create(
                GeneratorRunner.StubAssemblyName,
                trees.Prepend(CSharpSyntaxTree.ParseText(stub, options)),
                references,
                CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
                    .WithNullableContextOptions(NullableContextOptions.Enable)
                    .WithAllowUnsafe(true)
            )
            var fallbacks = 0
            for var i = 0; i < sites.Count; i++ {
                let site = sites[i]
                let expected = DocumentationIdProvider.GetDocumentationId(site.Call.Function.Method)
                var witness = site.First.GetText().ToString()
                var resolved = false
                var tried HashSet[string]? = nil
                for var form = site.FirstForm; form < 4; form++ {
                    if form > site.FirstForm {
                        // Render alternatives only when Roslyn rejected the previous form.
                        tried ??= HashSet[string](StringComparer.Ordinal){witness}
                        if Witness(
                            walker,
                            site.Call,
                            site.Key,
                            helper,
                            i,
                            options,
                            (form & 1) != 0,
                            (form & 2) != 0
                        ) is not{} next {
                            continue
                        }
                        let text = next.GetText().ToString()
                        if !tried.Add(text) {
                            continue
                        }
                        witness = text
                        roslyn = roslyn.ReplaceSyntaxTree(trees[i], next)
                        trees[i] = next
                        fallbacks++
                    }
                    if ResolvedId(roslyn, trees[i]) == expected {
                        chosen.Add(witness)
                        resolved = true
                        break
                    }
                }
                if !resolved {
                    let method = sites[i].Call.Function.Method
                    diagnostics.Add(
                        GeneratorHostDiagnostic(
                            "GS9211",
                            "No C# form of this call resolves to '${method.DeclaringType?.FullName}.${method.Name}', the method G# bound, so generators cannot intercept it.",
                            sites[i].Call.Syntax!!.Location,
                            DiagnosticSeverity.Info
                        )
                    )
                }
            }
            CompilationMeasurements.Count("generator.witness.sites", sites.Count)
            CompilationMeasurements.Count("generator.witness.fallbacks", fallbacks)
            CompilationMeasurements.Count("generator.witness.unresolved", sites.Count - chosen.Count)
            return chosen
        }

        /// The documentation ID of the method a witness tree's call resolves to, or nil.
        private func ResolvedId(roslyn CSharpCompilation, tree RoslynSyntaxTree) string? {
            let invocation = tree.GetRoot().DescendantNodes().OfType[InvocationExpressionSyntax]().FirstOrDefault()
            if invocation == nil {
                return nil
            }
            if roslyn.GetSemanticModel(tree).GetSymbolInfo(invocation).Symbol is not IMethodSymbol method {
                return nil
            }
            return (method.ReducedFrom ?? method).OriginalDefinition.GetDocumentationCommentId()
        }

        /// The C# text of one witness argument, typed by a cast to `type`. A string literal keeps
        /// its literal form, so generators that read constant values see the value G# was given;
        /// other arguments use the helper parameter `name`.
        private func ArgumentText(argument BoundExpression, type string, name string) string {
            if argument is BoundLiteralExpression literal && literal.Value is string value {
                return "(" + type + ")" + SymbolDisplay.FormatLiteral(value, true)
            }
            return "(" + type + ")" + name
        }

        /// Renders one witness form for a call, or nil when the call has no C# form. The flags select
        /// the more explicit fallbacks: a delegate cast around each lambda argument, and a reduced
        /// receiver converted to the extension's declared parameter type.
        private func Witness(
            walker InvocationProjection,
            call BoundImportedCallExpression,
            key string,
            helper string,
            index int32,
            options CSharpParseOptions,
            castLambdas bool,
            convertReceiver bool
        ) RoslynSyntaxTree? {
            let method = call.Function.Method
            if call.Arguments.Any((argument BoundExpression) -> TypeSymbol.ContainsTypeParameter(argument.Type)) {
                return nil
            }
            let methodName = method.Name
            if !IsIdentifier(methodName) {
                return nil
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
                return nil
            }
            // Keep the reduced form of an extension call: generators match `receiver.Name(...)`
            // and classify by the remaining argument count.
            let reduced = call.Arguments.Length > 0 &&
                IsExtensionMethod(method) &&
                !method.GetParameters()[0].ParameterType.IsByRef &&
                call.Syntax is GSharp.Core.CodeAnalysis.Syntax.CallExpressionSyntax callSyntax &&
                ReceiverSyntax(call.Arguments[0]) is {} receiver &&
                receiver.Span.Start < callSyntax.OpenParenthesisToken.Span.Start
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
                if LambdaWitness(argument, method.GetParameters()[i].ParameterType, speller) is {} lambda {
                    parameters.RemoveAt(parameters.Count - 1)
                    arguments.Add(
                        if castLambdas || i == 0 && reduced {
                            "((" + parameterType + ")(" + lambda + "))"
                        } else {
                            lambda
                        }
                    )
                } else if i == 0 && reduced {
                    // The receiver keeps its own static type so reduced lookup sees the
                    // members G# saw (a cast could expose an explicit interface member).
                    let written = Written(argument, call.Syntax)
                    let receiverType = if convertReceiver ||
                        written.Type is FunctionTypeSymbol ||
                        TypeSymbol.ContainsTypeParameter(written.Type) ||
                        !IsWitnessTypeAccessible(written.Type) {
                        speller.Spell(argument.Type)
                    } else {
                        speller.Spell(written.Type)
                    }
                    parameters[parameters.Count - 1] = receiverType + " " + name
                    arguments.Add(ArgumentText(argument, receiverType, name))
                } else {
                    arguments.Add(ArgumentText(argument, parameterType, name))
                }
            }
            if !supported || speller.Fallbacks.Count != 0 {
                return nil
            }
            let ownerParts = ownerType.FullName!!.Replace('+', '.').Split('.')
            if ownerParts.Any((part string) -> !IsIdentifier(part)) {
                return nil
            }
            let owner = string.Join(".", ownerParts.Select(EscapeIdentifier))
            let witness = StringBuilder()
            witness
                .Append("namespace ")
                .Append(helper)
                .Append(".Site")
                .Append(index.ToString(CultureInfo.InvariantCulture))
                .AppendLine(" {")
            if reduced && !string.IsNullOrEmpty(ownerType.Namespace) {
                witness
                    .Append("using global::")
                    .Append(string.Join(".", ownerType.Namespace!!.Split('.').Select(EscapeIdentifier)))
                    .AppendLine(";")
            }
            witness
                .Append("internal static class Witness { static void Run(")
                .Append(string.Join(", ", parameters))
                .AppendLine(") {")
            if reduced {
                witness
                    .Append("(")
                    .Append(arguments[0])
                    .Append(").")
                    .Append(EscapeIdentifier(methodName))
                    .Append("/*")
                    .Append(key)
                    .Append("*/(")
                    .Append(string.Join(", ", arguments.Skip(1)))
                    .AppendLine("); } } }")
            } else {
                witness
                    .Append("global::")
                    .Append(owner)
                    .Append('.')
                    .Append(EscapeIdentifier(methodName))
                    .Append("/*")
                    .Append(key)
                    .Append("*/(")
                    .Append(string.Join(", ", arguments))
                    .AppendLine("); } } }")
            }
            let witnessTree = CSharpSyntaxTree.ParseText(witness.ToString(), options)
            if witnessTree.GetRoot().DescendantNodes().OfType[PointerTypeSyntax]().Any() ||
                witnessTree.GetRoot().DescendantNodes().OfType[FunctionPointerTypeSyntax]().Any() ||
                witnessTree
                    .GetDiagnostics()
                    .Any(
                        (diagnostic Microsoft.CodeAnalysis.Diagnostic) ->
                        diagnostic.Severity == Microsoft.CodeAnalysis.DiagnosticSeverity.Error
                    ) {
                return nil
            }
            return witnessTree
        }
    }
}
