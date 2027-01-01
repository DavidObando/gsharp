// <copyright file="CSharpToGSharpTranslator.ObliviousSequenceRepairs.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System
import System.Collections.Generic
import System.Linq

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        // Issue #6409: oblivious sequence, selector, and null-checked covariant
        // parameter repairs for strict inner nullability (#6265).

        private func SeedNullCheckedCovariantSequenceParameters(compilation Compilation, flow ObliviousContainerFlow) {
            let enumerableType = compilation.GetTypeByMetadataName("System.Linq.Enumerable")
            if enumerableType == nil {
                return
            }
            for root in TranslationContext.GetEffectiveSyntaxRoots(compilation) {
                let model = this.context.GetOwnedSemanticModel(root.SyntaxTree, cast[CSharpCompilation](compilation))
                for invocation in TranslationContext
                    .GetEffectiveNodes(root, compilation)
                    .OfType[InvocationExpressionSyntax]() {
                    if invocation.Expression is not MemberAccessExpressionSyntax member ||
                        model.GetSymbolInfo(invocation).Symbol is not IMethodSymbol method {
                        continue
                    }
                    let original = method.ReducedFrom ?? method
                    if !SymbolEqualityComparer.Default.Equals(original.ContainingType, enumerableType) {
                        continue
                    }
                    if original.Name is not("Any" or "All") {
                        continue
                    }
                    if invocation.ArgumentList.Arguments.Count != 1 ||
                        invocation
                            .ArgumentList
                            .Arguments[0]
                            .Expression is not AnonymousFunctionExpressionSyntax predicate {
                        continue
                    }
                    let predicateParam ParameterSyntax? = switch predicate {
                        case simple is SimpleLambdaExpressionSyntax: simple.Parameter
                        case paren is ParenthesizedLambdaExpressionSyntax when paren
                            .ParameterList
                            .Parameters
                            .Count == 1: paren
                            .ParameterList
                            .Parameters[0]
                        default: default(ParameterSyntax?)
                    }
                    if predicateParam == nil ||
                        model.GetDeclaredSymbol(predicateParam) is not IParameterSymbol elemParam {
                        continue
                    }
                    if !LambdaBodyIsDirectNullCheckOnParameter(predicate.Body, elemParam, model) {
                        continue
                    }
                    if model.GetSymbolInfo(Unparenthesize(member.Expression)).Symbol is not IParameterSymbol seqParam ||
                        !IsObliviousContainerStorageCandidate(UnreducedDefinition(seqParam), compilation) ||
                        !IsCovariantOneArgReferenceSequence(
                            TranslationContext.GetRawCSharpParameterType(seqParam, RawRoslynTypeReason.PrePassAnalysis)
                        ) {
                        continue
                    }
                    let key ISymbol? = SignatureKey(flow, UnreducedDefinition(seqParam), compilation)
                    if key != nil {
                        let seeded = ObliviousPositionSet()
                        seeded.Nullable.Add("0")
                        AddDeclaredPositions(flow, key, StorageType(key), seeded)
                    }
                }
            }
        }

        private func ResolveRawTupleElementType(value ExpressionSyntax?, rootType ITypeSymbol?) ITypeSymbol? {
            let tupleIndices = List[int32]()
            let _ = OutermostTransparentNode(value, tupleIndices, stopAtAssignment: true)
            if tupleIndices.Count == 0 {
                return nil
            }
            var current ITypeSymbol? = rootType
            for var i = tupleIndices.Count - 1; i >= 0; i-- {
                if current is INamedTypeSymbol{
                    OriginalDefinition: {SpecialType: SpecialType.System_Nullable_T},
                    TypeArguments: {Length: 1}
                } nullableTuple {
                    current = nullableTuple.TypeArguments[0]
                }
                if current is not INamedTypeSymbol{IsTupleType: true} tupleType {
                    return nil
                }
                let index = tupleIndices[i]
                if index < 0 || index >= tupleType.TupleElements.Length {
                    return nil
                }
                current = TranslationContext.GetRawCSharpFieldType(
                    tupleType.TupleElements[index],
                    RawRoslynTypeReason.PrePassAnalysis
                )
            }
            return current
        }

        private func IsPromotedRuntimeLambdaResultExpression(expression ExpressionSyntax?) bool {
            if expression == nil {
                return false
            }
            if this.IsNullablePromotedValue(expression) {
                return true
            }
            switch expression {
                case paren is ParenthesizedExpressionSyntax {
                    return this.IsPromotedRuntimeLambdaResultExpression(paren.Expression)
                }
                case ternary is ConditionalExpressionSyntax {
                    return this.IsPromotedRuntimeLambdaResultExpression(ternary.WhenTrue) ||
                        this.IsPromotedRuntimeLambdaResultExpression(ternary.WhenFalse)
                }
                case switchExpr is SwitchExpressionSyntax {
                    return switchExpr.Arms.Any(
                        (arm SwitchExpressionArmSyntax) -> this.IsPromotedRuntimeLambdaResultExpression(arm.Expression)
                    )
                }
                default {
                    return false
                }
            }
        }

        private func MethodGroupNeedsPromotedSelectorReturnBridge(
            argument ArgumentSyntax,
            method IMethodSymbol?,
            effectiveInvoke IMethodSymbol?
        ) bool {
            if method == nil ||
                effectiveInvoke == nil ||
                !this.IsObliviousCompilation() ||
                this.IsWithinExpressionTreeLambda(argument.Expression) ||
                method.ReturnsVoid ||
                !TranslationContext
                    .GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                    .IsReferenceType ||
                NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                ) ||
                NullabilityImportAdapter.IsDeclaredNullable(
                    TranslationContext.GetRawCSharpReturnType(effectiveInvoke, RawRoslynTypeReason.PrePassAnalysis)
                ) ||
                !this.ShouldPromoteToNullableReference(method) ||
                argument.Parent?.Parent is not InvocationExpressionSyntax invocation {
                return false
            }
            let selectorParam IParameterSymbol? = this.GetArgumentParameter(argument)
            if selectorParam?.ContainingSymbol is not IMethodSymbol selectorMethod ||
                !ReturnsGenericSelectorResult(
                    selectorMethod.OriginalDefinition,
                    selectorParam.Ordinal,
                    isAsync: false
                ) {
                return false
            }
            if this.LambdaResultFeedsNullFilteringInvocation(invocation, includeNullHelperPredicates: true) {
                return false
            }
            return this.MethodGroupSelectorRequiresNonNullContract(
                invocation,
                TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
            )
        }

        private func MethodGroupSelectorRequiresNonNullContract(
            invocation InvocationExpressionSyntax,
            resultType ITypeSymbol
        ) bool {
            var current SyntaxNode = invocation
            var producesScalarElement = false
            while true {
                if current.Parent is ParenthesizedExpressionSyntax or CastExpressionSyntax {
                    current = current.Parent!!
                    continue
                }
                if !producesScalarElement &&
                    current.Parent is MemberAccessExpressionSyntax member &&
                    member.Expression == current &&
                    member.Parent is InvocationExpressionSyntax outerInvocation {
                    if current is InvocationExpressionSyntax currentInvocation &&
                        this.LambdaResultFeedsNullFilteringInvocation(
                            currentInvocation,
                            includeNullHelperPredicates: true
                        ) {
                        return false
                    }
                    let outerSymbol = this.context.GetSymbolInfo(outerInvocation).Symbol as IMethodSymbol
                    let outerOriginal = outerSymbol?.ReducedFrom ?? outerSymbol
                    let outerName string? = outerOriginal?.Name
                    let outerContainingType = outerOriginal?.ContainingType
                    let isLinqOrImmutable = outerContainingType != nil &&
                        (
                            SymbolEqualityComparer.Default.Equals(
                                outerContainingType,
                                this.context.Compilation.GetTypeByMetadataName("System.Linq.Enumerable")
                            ) ||
                                outerContainingType.ToDisplayString() is (
                                    "System.Collections.Immutable.ImmutableArray" or
                                        "System.Collections.Immutable.ImmutableList"
                                )
                        )
                    if isLinqOrImmutable &&
                        outerName is (
                            "ToList" or
                                "ToArray" or
                                "ToHashSet" or
                                "ToImmutableArray" or
                                "ToImmutableList" or
                                "Where" or
                                "Distinct" or
                                "OrderBy" or
                                "OrderByDescending" or
                                "ThenBy" or
                                "ThenByDescending" or
                                "Reverse" or
                                "Skip" or
                                "Take" or
                                "SkipWhile" or
                                "TakeWhile" or
                                "SkipLast" or
                                "TakeLast" or
                                "Concat" or
                                "Union" or
                                "Intersect" or
                                "Except" or
                                "Append" or
                                "Prepend" or
                                "AsEnumerable"
                        ) {
                        current = outerInvocation
                        continue
                    }
                    if isLinqOrImmutable &&
                        outerName is (
                            "First" or
                                "FirstOrDefault" or
                                "Single" or
                                "SingleOrDefault" or
                                "Last" or
                                "LastOrDefault" or
                                "ElementAt" or
                                "ElementAtOrDefault"
                        ) {
                        current = outerInvocation
                        producesScalarElement = true
                        continue
                    }
                    return false
                }
                break
            }
            if current is not ExpressionSyntax expression {
                return false
            }
            if producesScalarElement && IsLeftOperandOfCoalesce(expression) {
                return false
            }
            if this
                .SinkNullablePositions(
                    expression,
                    this.context.GetRawCSharpExpressionType(expression, RawRoslynTypeReason.PrePassAnalysis)
                )
                .Contains("0") {
                return false
            }
            let sink ISymbol? = this.ResolveValueSink(expression)
            if sink == nil {
                return false
            }
            if !producesScalarElement &&
                expression.Parent is ArgumentSyntax &&
                sink is IParameterSymbol paramSink &&
                this
                    .context
                    .GetRawCSharpExpressionType(expression, RawRoslynTypeReason.PrePassAnalysis)
                    ?.IsReferenceType == true &&
                IsBridgeableOneArgReferenceSequenceInterface(
                    TranslationContext.GetRawCSharpParameterType(paramSink, RawRoslynTypeReason.PrePassAnalysis)
                ) {
                return false
            }
            if sink is ILocalSymbol localSink && IsImplicitlyTypedLocal(localSink) {
                return false
            }
            if this.ObliviousContainerPositions(sink)?.Contains("0") == true {
                return false
            }
            let sinkType ITypeSymbol? = switch sink {
                case m is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                    m,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                case p is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    p,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                case f is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(f, RawRoslynTypeReason.PrePassAnalysis)
                case l is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(l, RawRoslynTypeReason.PrePassAnalysis)
                case param is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                    param,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                default: default(ITypeSymbol?)
            }
            if sinkType == nil || !sinkType.IsReferenceType {
                return false
            }
            let strippedResult = NullabilityImportAdapter.WithDeclaredOblivious(resultType)
            if producesScalarElement {
                let scalarConv = this
                    .context
                    .Compilation
                    .ClassifyConversion(strippedResult, NullabilityImportAdapter.WithDeclaredOblivious(sinkType))
                return scalarConv.IsImplicit &&
                    (scalarConv.IsIdentity || scalarConv.IsReference) &&
                    this.TargetWillRemainNonNullableReference(sinkType, sink)
            }
            if sinkType is INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} sinkCollection {
                let sinkElem = sinkCollection.TypeArguments[0]
                if !sinkElem.IsReferenceType ||
                    sinkElem.TypeKind == TypeKind.TypeParameter ||
                    NullabilityImportAdapter.IsDeclaredNullable(sinkElem) {
                    return false
                }
                let elemConv = this
                    .context
                    .Compilation
                    .ClassifyConversion(strippedResult, NullabilityImportAdapter.WithDeclaredOblivious(sinkElem))
                return elemConv.IsImplicit && (elemConv.IsIdentity || elemConv.IsReference)
            }
            if sinkType is IArrayTypeSymbol{Rank: 1} sinkArray {
                let sinkElem = sinkArray.ElementType
                if !sinkElem.IsReferenceType ||
                    sinkElem.TypeKind == TypeKind.TypeParameter ||
                    NullabilityImportAdapter.IsElementDeclaredNullable(sinkArray) ||
                    NullabilityImportAdapter.IsDeclaredNullable(sinkElem) {
                    return false
                }
                let elemConv = this
                    .context
                    .Compilation
                    .ClassifyConversion(strippedResult, NullabilityImportAdapter.WithDeclaredOblivious(sinkElem))
                return elemConv.IsImplicit && (elemConv.IsIdentity || elemConv.IsReference)
            }
            return false
        }

        private func TryTranslateObliviousSequenceMaterializer(
            invocation InvocationExpressionSyntax,
            out translated GExpression?
        ) bool {
            translated = nil
            if !this.IsObliviousCompilation() ||
                this.IsWithinExpressionTreeLambda(invocation) ||
                invocation.Expression is not MemberAccessExpressionSyntax member ||
                invocation.ArgumentList.Arguments.Count != 0 ||
                this.context.GetSymbolInfo(invocation).Symbol is not IMethodSymbol method {
                return false
            }
            let original = method.ReducedFrom ?? method
            if original.Name is not("ToList" or "ToArray") ||
                !SymbolEqualityComparer.Default.Equals(
                    original.ContainingType,
                    this.context.Compilation.GetTypeByMetadataName("System.Linq.Enumerable")
                ) {
                return false
            }
            let receiverExpr = Unparenthesize(member.Expression)
            if receiverExpr == nil {
                return false
            }
            let invocationType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                invocation,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if receiverExpr is InvocationExpressionSyntax whereCall &&
                this.IsNullExcludingWhereOverNullableSequence(whereCall, out var sequenceElementType) {
                if !this.MaterializerSinkRequiresNonNullElement(
                    invocation,
                    invocationType,
                    allowImplicitNonNullLocal: true
                ) {
                    return false
                }
                let nonNullElement = this.typeMapper.Map(
                    NullabilityImportAdapter.WithDeclaredNonNull(sequenceElementType!!),
                    this.context,
                    invocation.GetLocation()
                )
                if nonNullElement == nil {
                    return false
                }
                this.typeMapper.TrackSubstitutedNamespace("System.Linq")
                let whereTranslated = this.TranslateReceiverWithNullForgiveness(member.Expression)
                let ofTypeCall = InvocationExpression(
                    MemberAccessExpression(whereTranslated, "OfType"),
                    Array.Empty[GExpression](),
                    []GTypeReference{nonNullElement}
                )
                translated = InvocationExpression(
                    MemberAccessExpression(ofTypeCall, original.Name),
                    Array.Empty[GExpression]()
                )
                return true
            }
            if original.Name != "ToList" || !this.MaterializerSinkRequiresNonNullElement(invocation, invocationType) {
                return false
            }
            if this.context.GetRawCSharpExpressionType(
                receiverExpr,
                RawRoslynTypeReason.PrePassAnalysis
            ) is not IArrayTypeSymbol arrayType ||
                !arrayType.ElementType.IsReferenceType ||
                NullabilityImportAdapter.IsDeclaredNullable(arrayType.ElementType) ||
                !this.ExpressionIsObliviousWidenedArray(receiverExpr) {
                return false
            }
            let mappedElement GTypeReference? = this.typeMapper.Map(
                NullabilityImportAdapter.WithDeclaredNonNull(arrayType.ElementType),
                this.context,
                invocation.GetLocation()
            )
            if mappedElement == nil {
                return false
            }
            let nullableElement = MakeNullable(mappedElement)!!
            let receiverTranslated = this.TranslateReceiverWithNullForgiveness(member.Expression)
            let selectCall = this.BuildNonNullSelectExpression(
                receiverTranslated,
                nullableElement,
                member.Expression,
                this.ResolveValueSink(invocation),
                arrayType.ElementType
            )
            translated = InvocationExpression(MemberAccessExpression(selectCall, "ToList"), Array.Empty[GExpression]())
            return true
        }

        private func MaterializerSinkRequiresNonNullElement(
            invocation InvocationExpressionSyntax,
            invocationType ITypeSymbol?,
            allowImplicitNonNullLocal bool = false
        ) bool {
            if this.SinkNullablePositions(invocation, invocationType).Contains("0") {
                return false
            }
            let sink ISymbol? = this.ResolveValueSink(invocation)
            if sink == nil {
                return false
            }
            if sink is ILocalSymbol localSink && IsImplicitlyTypedLocal(localSink) {
                if !allowImplicitNonNullLocal || this.IsLocalReassigned(localSink) {
                    return false
                }
                return this.ImplicitMaterializerLocalFlowsToNonNullSink(localSink)
            }
            if this.ObliviousContainerPositions(sink)?.Contains("0") == true {
                return false
            }
            let sinkType ITypeSymbol? = switch sink {
                case m is IMethodSymbol: TranslationContext.GetRawCSharpReturnType(
                    m,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                case p is IPropertySymbol: TranslationContext.GetRawCSharpPropertyType(
                    p,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                case f is IFieldSymbol: TranslationContext.GetRawCSharpFieldType(f, RawRoslynTypeReason.PrePassAnalysis)
                case l is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(l, RawRoslynTypeReason.PrePassAnalysis)
                case param is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                    param,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                default: default(ITypeSymbol?)
            }
            if sinkType is IArrayTypeSymbol sinkArray && sinkArray.Rank == 1 {
                let elem = sinkArray.ElementType
                return elem.IsReferenceType &&
                    elem.TypeKind != TypeKind.TypeParameter &&
                    !NullabilityImportAdapter.IsElementDeclaredNullable(sinkArray) &&
                    !NullabilityImportAdapter.IsDeclaredNullable(elem)
            }
            if sinkType is not INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} namedSink {
                return false
            }
            let elem = namedSink.TypeArguments[0]
            return elem.IsReferenceType &&
                elem.TypeKind != TypeKind.TypeParameter &&
                !NullabilityImportAdapter.IsDeclaredNullable(elem)
        }

        private func ImplicitMaterializerLocalFlowsToNonNullSink(local ILocalSymbol) bool {
            let decl = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax()
            if decl == nil || decl.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                return false
            }
            let enclosingScope SyntaxNode? = decl
                .Ancestors()
                .FirstOrDefault(
                    (n SyntaxNode) -> n is BaseMethodDeclarationSyntax or
                        AccessorDeclarationSyntax or
                        AnonymousFunctionExpressionSyntax or
                        LocalFunctionStatementSyntax or
                        CompilationUnitSyntax
                )
            if enclosingScope == nil {
                return false
            }
            var sawNonNullConsumer = false
            for id in enclosingScope.DescendantNodes().OfType[IdentifierNameSyntax]() {
                if id.Identifier.ValueText != local.Name ||
                    !SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(id).Symbol, local) {
                    continue
                }
                if this
                    .SinkNullablePositions(
                        id,
                        TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.PrePassAnalysis)
                    )
                    .Contains("0") {
                    return false
                }
                if id.Parent is ArgumentSyntax arg &&
                    arg.Expression == id &&
                    this.context.SemanticModel.GetOperation(arg) is IArgumentOperation{Parameter: {} param} {
                    let paramType = TranslationContext.GetRawCSharpParameterType(
                        param,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    if paramType is IArrayTypeSymbol paramArray && paramArray.Rank == 1 {
                        if NullabilityImportAdapter.IsElementDeclaredNullable(paramArray) ||
                            NullabilityImportAdapter.IsDeclaredNullable(paramArray.ElementType) {
                            return false
                        }
                        if paramArray.ElementType.IsReferenceType &&
                            paramArray.ElementType.TypeKind != TypeKind.TypeParameter {
                            sawNonNullConsumer = true
                        }
                    } else if paramType is INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} paramSeq {
                        let elem = paramSeq.TypeArguments[0]
                        if NullabilityImportAdapter.IsDeclaredNullable(elem) ||
                            this.ObliviousContainerPositions(param)?.Contains("0") == true {
                            return false
                        }
                        if elem.IsReferenceType && elem.TypeKind != TypeKind.TypeParameter {
                            sawNonNullConsumer = true
                        }
                    }
                }
            }
            return sawNonNullConsumer
        }

        // Issue #6450: bridges an oblivious reference-type sequence or 1D array
        // whose tuple element has a promoted nullable reference field (e.g.
        // `IEnumerable[(Name string?, Id int32)]`) into a fixed non-null target
        // (`IEnumerable[(Name string, Id int32)]`) via zero-copy `Unsafe.As[Target]`.
        // CLR erases reference-type nullability and tuple element names, so both
        // types share identical runtime representation.
        private func TryBridgeObliviousNullableTupleSequenceValue(
            value ExpressionSyntax?,
            alreadyTranslated GExpression?,
            targetType ITypeSymbol?,
            targetSymbol ISymbol?
        ) GExpression? {
            if value == nil ||
                targetType == nil ||
                !this.IsObliviousCompilation() ||
                this.IsWithinExpressionTreeLambda(value) ||
                !targetType.IsReferenceType ||
                (targetSymbol is ILocalSymbol localTarget && IsImplicitlyTypedLocal(localTarget)) ||
                (targetSymbol is IParameterSymbol paramTarget && paramTarget.RefKind != RefKind.None) {
                return nil
            }
            let targetTuple INamedTypeSymbol? = if targetType is INamedTypeSymbol{
                IsReferenceType: true,
                TypeArguments: {Length: 1}
            } targetNamed &&
                HasSingleFlattenedTypeArgument(targetNamed) &&
                targetNamed.TypeArguments[0] is INamedTypeSymbol{IsTupleType: true} namedTuple {
                namedTuple
            } else if targetType is IArrayTypeSymbol{Rank: 1} targetArr &&
                targetArr.ElementType is INamedTypeSymbol{IsTupleType: true} arrayTuple {
                arrayTuple
            } else {
                default(INamedTypeSymbol?)
            }
            if targetTuple == nil {
                return nil
            }
            let unwrapped = Unparenthesize(value)
            if unwrapped == nil || IsNullOrDefaultLiteral(unwrapped) {
                return nil
            }
            let argType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                unwrapped,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if argType == nil ||
                !argType.IsReferenceType ||
                !this.IsIdentityOrImplicitClrReferenceConversionWithoutUserDefined(value, argType, targetType) {
                return nil
            }
            let unsafeType = this.context.Compilation.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe")
            if unsafeType == nil {
                return nil
            }
            let srcNullable = HashSet[string](System.StringComparer.Ordinal)
            if this.ObliviousPositionsOf(
                unwrapped,
                this.context.SemanticModel,
                this.ObliviousContainerFlowState()
            ) is {} exprPositions {
                srcNullable.UnionWith(exprPositions.Nullable)
            }
            if this.context.GetSymbolInfo(unwrapped).Symbol is {} argSymbol &&
                this.ObliviousContainerPositions(argSymbol) is {} symbolPositions {
                srcNullable.UnionWith(symbolPositions)
            }
            if srcNullable.Count == 0 {
                return nil
            }
            let sinkPositions = this.SinkNullablePositions(value, targetType)
            let slotPrefix = if targetSymbol != nil &&
                this.TryResolveTargetSlotPositionPrefix(value, targetSymbol, targetType, out var resolvedPrefix) {
                resolvedPrefix
            } else {
                ""
            }
            let targetPromotedPositions = if targetSymbol != nil {
                this.ObliviousContainerPositions(targetSymbol)
            } else {
                default(HashSet[string]?)
            }
            var needsBridge = false
            for pos in srcNullable {
                if !pos.StartsWith("0.", System.StringComparison.Ordinal) {
                    continue
                }
                let targetPosType ITypeSymbol? = PositionType(targetType, pos)
                if targetPosType == nil ||
                    !targetPosType.IsReferenceType ||
                    NullabilityImportAdapter.IsDeclaredNullable(targetPosType) {
                    continue
                }
                if sinkPositions.Contains(pos) {
                    continue
                }
                if targetSymbol != nil {
                    let fullPos = JoinPosition(slotPrefix, pos)
                    if targetPromotedPositions?.Contains(fullPos) == true {
                        continue
                    }
                    if TryTuplePathFromClrPosition(targetTuple, pos.Substring(2), out var elemPath) {
                        let taintPath = List[int32](elemPath.Count + 1){0}
                        taintPath.AddRange(elemPath)
                        if ObliviousNullabilityAnalyzer.IsTupleElementTainted(
                            this.context.Compilation,
                            targetSymbol,
                            taintPath,
                            this.context.SiblingCompilations
                        ) {
                            continue
                        }
                    }
                }
                needsBridge = true
                break
            }
            if !needsBridge {
                return nil
            }
            var mappedTarget GTypeReference? = this.typeMapper.Map(targetType, this.context, value.GetLocation())
            if mappedTarget == nil {
                return nil
            }
            if targetSymbol != nil && targetPromotedPositions != nil && targetPromotedPositions.Count > 0 {
                let relativePromoted = HashSet[string](System.StringComparer.Ordinal)
                if slotPrefix.Length == 0 {
                    relativePromoted.UnionWith(targetPromotedPositions)
                } else {
                    SubtreeInto(targetPromotedPositions, slotPrefix, relativePromoted)
                }
                relativePromoted.Remove("")
                if relativePromoted.Count > 0 {
                    mappedTarget = PromoteNestedPositions(mappedTarget, targetType, relativePromoted, "")
                }
            }
            let targetAllowsOuterNil = !this.TargetWillRemainNonNullableReference(targetType, targetSymbol, value)
            let bridgeTargetRef GTypeReference = if targetAllowsOuterNil && !mappedTarget!!.IsNullable {
                MakeNullable(mappedTarget)!!
            } else {
                mappedTarget!!
            }
            let rawExpr GExpression? = if alreadyTranslated != nil {
                alreadyTranslated
            } else if targetAllowsOuterNil {
                this.TranslateExpression(value)
            } else {
                this.TranslateReceiverWithNullForgiveness(value)
            }
            if rawExpr == nil || IsExistingUnsafeAsBridge(UnwrapTranslatedValue(rawExpr), bridgeTargetRef) {
                return nil
            }
            let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, value.GetLocation())
            let bridge = InvocationExpression(
                MemberAccessExpression(unsafeReceiver, "As"),
                []GExpression{rawExpr},
                []GTypeReference{bridgeTargetRef}
            )
            this.state.SynthesizedUnsafeAsBridges.Add(bridge)
            return bridge
        }

        private func TryBridgeObliviousNullableSequenceArgument(
            argument ArgumentSyntax,
            targetType ITypeSymbol?,
            targetParameter IParameterSymbol?,
            out translated GExpression?
        ) bool {
            translated = nil
            if !this.IsObliviousCompilation() ||
                this
                    .context
                    .SemanticModel
                    .GetNullableContext(argument.SpanStart)
                    .HasFlag(NullableContext.AnnotationsEnabled) ||
                this.IsWithinExpressionTreeLambda(argument.Expression) ||
                targetType == nil ||
                (targetParameter != nil && targetParameter.RefKind != RefKind.None) ||
                !argument.RefKindKeyword.IsKind(SyntaxKind.None) {
                return false
            }
            if this.TryBridgeObliviousNullableTupleSequenceValue(
                argument.Expression,
                nil,
                targetType,
                targetParameter
            ) is {} tupleBridge {
                translated = tupleBridge
                return true
            }
            if !TryGetNonNullSequenceTargetElementType(
                targetType,
                out var targetElementType,
                out var needsMaterializedArray
            ) {
                return false
            }
            if targetParameter != nil && this.ObliviousContainerPositions(targetParameter)?.Contains("0") == true {
                return false
            }
            if targetType is IArrayTypeSymbol &&
                targetParameter != nil &&
                (
                    this.IsWidenedArrayElementStorage(targetParameter, "0") ||
                        (
                            targetParameter.IsParams &&
                                (
                                    this.ObliviousParamsElementIsPromoted(targetParameter) ||
                                        this.IsParamsElementTaintedUnfrozen(targetParameter)
                                )
                        )
                ) {
                return false
            }
            if this.SinkNullablePositions(argument.Expression, targetType).Contains("0") {
                return false
            }
            if argument.Parent?.Parent is InvocationExpressionSyntax receiverCall &&
                receiverCall.Expression is MemberAccessExpressionSyntax receiverMember &&
                targetParameter != nil &&
                MentionsTypeParameter(
                    TranslationContext.GetRawCSharpParameterType(
                        targetParameter.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                ) &&
                this.context.GetSymbolInfo(Unparenthesize(receiverMember.Expression)).Symbol is {} receiverSymbol &&
                this.StoredValueContractRequiresType(receiverSymbol) {
                return false
            }
            if argument.Parent?.Parent is BaseObjectCreationExpressionSyntax objCreation &&
                this
                    .EffectiveCreationPositions(
                        objCreation,
                        this.context.GetRawCSharpExpressionType(objCreation, RawRoslynTypeReason.PrePassAnalysis)
                    )
                    .Nullable
                    .Contains("0") {
                return false
            }
            let argExpr = Unparenthesize(argument.Expression)
            if argExpr == nil {
                return false
            }
            let argType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                argExpr,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if !this.IsIdentityOrImplicitClrReferenceConversionWithoutUserDefined(
                argument.Expression,
                argType,
                targetType
            ) {
                return false
            }
            // Shape 1: oblivious widened 1D `[]T?` (e.g. `params ...T?`, ordinary array
            // parameter, local widened array, or expression) passed to a non-null
            // covariant sequence parameter (`IEnumerable[T]`, `IReadOnlyCollection[T]`,
            // `IReadOnlyList[T]`). CLR erases reference-type element nullability on 1D
            // arrays, so `Unsafe.As[[]T]` bridges zero-copy while preserving reference
            // identity and any null elements without eager `!!` evaluation.
            if this.context.GetRawCSharpExpressionType(
                argExpr,
                RawRoslynTypeReason.PrePassAnalysis
            ) is IArrayTypeSymbol arrayType &&
                arrayType.ElementType.IsReferenceType &&
                !NullabilityImportAdapter.IsDeclaredNullable(arrayType.ElementType) &&
                this.ExpressionIsObliviousWidenedArray(argExpr) {
                let mappedElement GTypeReference? = this.typeMapper.Map(
                    NullabilityImportAdapter.WithDeclaredNonNull(arrayType.ElementType),
                    this.context,
                    argument.GetLocation()
                )
                if mappedElement == nil {
                    return false
                }
                if arrayType.Rank == 1 &&
                    this
                        .context
                        .Compilation
                        .GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe") is {} unsafeType {
                    let mappedTargetElement GTypeReference? = this.typeMapper.Map(
                        NullabilityImportAdapter.WithDeclaredNonNull(targetElementType!!),
                        this.context,
                        argument.GetLocation()
                    )
                    if mappedTargetElement == nil {
                        return false
                    }
                    let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, argument.Expression.GetLocation())
                    let targetAllowsOuterNil = !this.TargetWillRemainNonNullableReference(
                        targetType,
                        targetParameter,
                        argument.Expression
                    )
                    let rawExpr = if targetAllowsOuterNil {
                        this.TranslateExpression(argument.Expression)
                    } else {
                        this.TranslateReceiverWithNullForgiveness(argument.Expression)
                    }
                    let targetArrayRef GTypeReference = if targetAllowsOuterNil {
                        MakeNullable(ArrayTypeReference(mappedTargetElement, 1))!!
                    } else {
                        ArrayTypeReference(mappedTargetElement, 1)
                    }
                    let bridge = InvocationExpression(
                        MemberAccessExpression(unsafeReceiver, "As"),
                        []GExpression{rawExpr!!},
                        []GTypeReference{targetArrayRef}
                    )
                    this.state.SynthesizedUnsafeAsBridges.Add(bridge)
                    translated = bridge
                    return true
                }
                if needsMaterializedArray {
                    return false
                }
                let rawTranslated = this.TranslateReceiverWithNullForgiveness(argument.Expression)
                translated = this.BuildNonNullSelectExpression(
                    rawTranslated,
                    MakeNullable(mappedElement)!!,
                    argument.Expression,
                    targetParameter,
                    targetElementType
                )
                return true
            }
            // Shape 1b: oblivious widened reference-type sequence container (`List[T?]`,
            // `IReadOnlyList[T?]`, `IEnumerable[T?]`, etc. — strictly reference types,
            // never value-type containers like `ImmutableArray<T>`) passed to a non-null
            // covariant sequence parameter (`IEnumerable[T]`, `IReadOnlyCollection[T]`,
            // `IReadOnlyList[T]`). CLR erases reference-type element nullability so
            // `Unsafe.As[TargetSequence]` bridges zero-copy while preserving reference
            // identity and null elements without eager `!!` assertions.
            if this.context.GetRawCSharpExpressionType(
                argExpr,
                RawRoslynTypeReason.PrePassAnalysis
            ) is INamedTypeSymbol argNamed &&
                argNamed.IsReferenceType &&
                !(
                    !needsMaterializedArray &&
                        argExpr is InvocationExpressionSyntax whereCandidate &&
                        this.IsNullExcludingWhereOverNullableSequence(whereCandidate, out _)
                ) &&
                (
                    this
                        .ObliviousPositionsOf(argExpr, this.context.SemanticModel, this.ObliviousContainerFlowState())
                        ?.Nullable
                        .Contains("0") == true ||
                        (
                            this.context.GetSymbolInfo(argExpr).Symbol is {} argSymbol &&
                                this.ObliviousContainerPositions(argSymbol)?.Contains("0") == true
                        )
                ) &&
                targetType is INamedTypeSymbol targetNamed &&
                this
                    .context
                    .Compilation
                    .GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe") is {} unsafeSeqType {
                let nonNullTargetNamed = targetNamed.OriginalDefinition.Construct(
                    NullabilityImportAdapter.WithDeclaredNonNull(targetElementType!!)
                )
                let mappedTarget GTypeReference? = this.typeMapper.Map(
                    nonNullTargetNamed,
                    this.context,
                    argument.GetLocation()
                )
                if mappedTarget != nil {
                    let unsafeReceiver = this.StaticQualifierReceiver(unsafeSeqType, argument.Expression.GetLocation())
                    let targetAllowsOuterNil = !this.TargetWillRemainNonNullableReference(
                        targetType,
                        targetParameter,
                        argument.Expression
                    )
                    let rawExpr = if targetAllowsOuterNil {
                        this.TranslateExpression(argument.Expression)
                    } else {
                        this.TranslateReceiverWithNullForgiveness(argument.Expression)
                    }
                    let bridgeTargetRef GTypeReference = if targetAllowsOuterNil {
                        MakeNullable(mappedTarget)!!
                    } else {
                        mappedTarget
                    }
                    let bridge = InvocationExpression(
                        MemberAccessExpression(unsafeReceiver, "As"),
                        []GExpression{rawExpr!!},
                        []GTypeReference{bridgeTargetRef}
                    )
                    this.state.SynthesizedUnsafeAsBridges.Add(bridge)
                    translated = bridge
                    return true
                }
            }
            // Shape 2: `source.Where(p => <null-excluding predicate>)` over an oblivious
            // nullable-element sequence passed to a non-null `IEnumerable[T]` parameter.
            if !needsMaterializedArray &&
                argExpr is InvocationExpressionSyntax whereCall &&
                this.IsNullExcludingWhereOverNullableSequence(whereCall, out var sequenceElementType) {
                let nonNullElement = this.typeMapper.Map(
                    NullabilityImportAdapter.WithDeclaredNonNull(sequenceElementType!!),
                    this.context,
                    argument.GetLocation()
                )
                if nonNullElement == nil {
                    return false
                }
                this.typeMapper.TrackSubstitutedNamespace("System.Linq")
                let whereTranslated = this.TranslateExpression(argument.Expression)
                translated = InvocationExpression(
                    MemberAccessExpression(whereTranslated, "OfType"),
                    Array.Empty[GExpression](),
                    []GTypeReference{nonNullElement}
                )
                return true
            }
            return false
        }

        private func ExpressionIsObliviousWidenedArray(expr ExpressionSyntax) bool {
            if expr is ArrayCreationExpressionSyntax or
                ImplicitArrayCreationExpressionSyntax or
                CollectionExpressionSyntax {
                if this.ArrayExpressionHasNullableElement(expr) ||
                    this.ObliviousContainerSinkPromotesArrayElement(expr) ||
                    this.IsWidenedArrayCreationElement(expr) {
                    return true
                }
                if this.context.GetRawCSharpExpressionType(
                    expr,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol arrType &&
                    arrType.ElementType.IsReferenceType {
                    let elements IEnumerable[ExpressionSyntax]? = switch expr {
                        case implicitArr is ImplicitArrayCreationExpressionSyntax: implicitArr.Initializer.Expressions
                        case explicitArr is ArrayCreationExpressionSyntax when explicitArr.Initializer != nil: explicitArr
                            .Initializer!!
                            .Expressions
                        case collection is CollectionExpressionSyntax: collection
                            .Elements
                            .OfType[ExpressionElementSyntax]()
                            .Select((e ExpressionElementSyntax) -> e.Expression)
                        default: default(IEnumerable[ExpressionSyntax]?)
                    }
                    if elements != nil {
                        let baseElem GTypeReference? = this.GetArrayElementType(expr, nil)
                        let promoted GTypeReference? = this.PromoteElementTypeForNullElements(
                            baseElem,
                            arrType.ElementType,
                            elements,
                            expr
                        )
                        if promoted?.IsNullable == true {
                            return true
                        }
                    }
                }
                return false
            }
            let symbol ISymbol? = this.context.GetSymbolInfo(expr).Symbol
            if symbol != nil {
                if symbol is IParameterSymbol param &&
                    (this.ObliviousParamsElementIsPromoted(param) || this.IsParamsElementTaintedUnfrozen(param)) {
                    return true
                }
                if this.IsWidenedArrayElementStorage(symbol) {
                    return true
                }
            }
            return this
                .ObliviousPositionsOf(expr, this.context.SemanticModel, this.ObliviousContainerFlowState())
                ?.Nullable
                .Contains("0") == true
        }

        private func IsNullExcludingWhereOverNullableSequence(
            whereCall InvocationExpressionSyntax,
            out elementType ITypeSymbol?
        ) bool {
            elementType = nil
            if this.context.GetSymbolInfo(whereCall).Symbol is not IMethodSymbol method {
                return false
            }
            let original = method.ReducedFrom ?? method
            if original.Name != "Where" ||
                !SymbolEqualityComparer.Default.Equals(
                    original.ContainingType,
                    this.context.Compilation.GetTypeByMetadataName("System.Linq.Enumerable")
                ) ||
                method.TypeArguments.Length != 1 ||
                !method.TypeArguments[0].IsReferenceType {
                return false
            }
            var receiverExpr ExpressionSyntax? = nil
            var predicateExpr ExpressionSyntax? = nil
            if method.ReducedFrom != nil {
                if whereCall.Expression is MemberAccessExpressionSyntax member &&
                    whereCall.ArgumentList.Arguments.Count == 1 {
                    receiverExpr = Unparenthesize(member.Expression)
                    predicateExpr = Unparenthesize(whereCall.ArgumentList.Arguments[0].Expression)
                }
            } else if whereCall.ArgumentList.Arguments.Count == 2 {
                let sourceArg = whereCall
                    .ArgumentList
                    .Arguments
                    .FirstOrDefault(
                        (arg ArgumentSyntax) -> this
                            .context
                            .SemanticModel
                            .GetOperation(arg) is IArgumentOperation{Parameter: {Ordinal: 0}}
                    ) ??
                    whereCall.ArgumentList.Arguments[0]
                let predArg = whereCall
                    .ArgumentList
                    .Arguments
                    .FirstOrDefault(
                        (arg ArgumentSyntax) -> this
                            .context
                            .SemanticModel
                            .GetOperation(arg) is IArgumentOperation{Parameter: {Ordinal: 1}}
                    ) ??
                    whereCall.ArgumentList.Arguments[1]
                receiverExpr = Unparenthesize(sourceArg.Expression)
                predicateExpr = Unparenthesize(predArg.Expression)
            }
            if receiverExpr == nil || predicateExpr is not AnonymousFunctionExpressionSyntax predicate {
                return false
            }
            let predicateParam ParameterSyntax? = switch predicate {
                case simple is SimpleLambdaExpressionSyntax: simple.Parameter
                case paren is ParenthesizedLambdaExpressionSyntax when paren
                    .ParameterList
                    .Parameters
                    .Count == 1: paren
                    .ParameterList
                    .Parameters[0]
                default: default(ParameterSyntax?)
            }
            if predicateParam == nil ||
                this.context.GetDeclaredSymbol(predicateParam) is not IParameterSymbol elemParam ||
                this.IsSymbolReassigned(elemParam, predicate) ||
                predicate.Body is not ExpressionSyntax predicateBody ||
                !PredicateExcludesNull(predicateBody, elemParam, this.context.SemanticModel) {
                return false
            }
            if this.SequenceExpressionYieldsNullableElements(receiverExpr) {
                elementType = method.TypeArguments[0]
                return true
            }
            return false
        }

        private func SequenceExpressionYieldsNullableElements(expr ExpressionSyntax) bool {
            if this.ObliviousValuePositions(expr)?.Nullable.Contains("0") == true {
                return true
            }
            if this.context.GetRawCSharpExpressionType(expr, RawRoslynTypeReason.PrePassAnalysis) is IArrayTypeSymbol &&
                this.ExpressionIsObliviousWidenedArray(expr) {
                return true
            }
            if expr is InvocationExpressionSyntax inv &&
                inv.ArgumentList.Arguments.Count == 1 &&
                this.context.GetSymbolInfo(inv).Symbol is IMethodSymbol invMethod {
                let orig = invMethod.ReducedFrom ?? invMethod
                if orig.Name == "Select" &&
                    SymbolEqualityComparer.Default.Equals(
                        orig.ContainingType,
                        this.context.Compilation.GetTypeByMetadataName("System.Linq.Enumerable")
                    ) {
                    let selectorArg = Unparenthesize(inv.ArgumentList.Arguments[0].Expression)
                    if selectorArg is AnonymousFunctionExpressionSyntax selectorLambda {
                        if selectorLambda.Body is ExpressionSyntax selectorBody &&
                            (
                                this.IsSyntacticallyNullableResultShape(selectorBody) ||
                                    this.IsNullableInitializer(selectorBody)
                            ) {
                            return true
                        }
                    } else if selectorArg != nil &&
                        this.context.GetSymbolInfo(selectorArg).Symbol is IMethodSymbol selectorMethod &&
                        this.ShouldPromoteToNullableReference(selectorMethod) {
                        return true
                    }
                }
            }
            return false
        }

        private func BuildNonNullSelectExpression(
            receiver GExpression?,
            nullableElementType GTypeReference,
            sourceSyntax ExpressionSyntax?,
            targetSymbol ISymbol?,
            knownSlotType ITypeSymbol?
        ) GExpression {
            this.typeMapper.TrackSubstitutedNamespace("System.Linq")
            let itemId = IdentifierExpression("item")
            let assertedItem = this.ReportStoreBridge(
                sourceSyntax,
                itemId,
                NonNullAssertionExpression(itemId),
                targetSymbol,
                knownSlotType,
                justification: InsertedNullAssertionJustification.TranslatorWidened
            )!!
            let lambda = LambdaExpression(
                []Parameter{Parameter("item", nullableElementType)},
                expressionBody: assertedItem
            )
            let enumerableType = this.context.Compilation.GetTypeByMetadataName("System.Linq.Enumerable")
            let enumerableReceiver GExpression = if enumerableType != nil {
                this.StaticQualifierReceiver(enumerableType, sourceSyntax?.GetLocation() ?? Location.None)
            } else {
                IdentifierExpression("Enumerable")
            }
            return InvocationExpression(
                MemberAccessExpression(enumerableReceiver, "Select"),
                []GExpression{receiver!!, lambda}
            )
        }

        shared {
            private func IsLeftOperandOfCoalesce(expression ExpressionSyntax) bool {
                var node SyntaxNode? = expression
                while node != nil {
                    let parent = node.Parent
                    if parent is ParenthesizedExpressionSyntax or CastExpressionSyntax or CheckedExpressionSyntax {
                        node = parent
                        continue
                    }
                    if parent is ConditionalExpressionSyntax conditional &&
                        (conditional.WhenTrue == node || conditional.WhenFalse == node) {
                        node = conditional
                        continue
                    }
                    if parent is SwitchExpressionArmSyntax arm && arm.Expression == node {
                        node = arm.Parent
                        continue
                    }
                    if parent is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                        if coalesce.Left == node {
                            return true
                        }
                        if coalesce.Right == node {
                            node = coalesce
                            continue
                        }
                    }
                    return false
                }
                return false
            }

            private func IsCovariantOneArgReferenceSequence(type ITypeSymbol?) bool {
                if type is not INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} named {
                    return false
                }
                let elem = named.TypeArguments[0]
                if !elem.IsReferenceType ||
                    elem.TypeKind == TypeKind.TypeParameter ||
                    NullabilityImportAdapter.IsDeclaredNullable(elem) {
                    return false
                }
                return switch named.OriginalDefinition.SpecialType {
                    case SpecialType.System_Collections_Generic_IEnumerable_T: true
                    case SpecialType.System_Collections_Generic_IReadOnlyCollection_T: true
                    case SpecialType.System_Collections_Generic_IReadOnlyList_T: true
                    default: false
                }
            }

            private func IsBridgeableOneArgReferenceSequenceInterface(type ITypeSymbol?) bool {
                if type is IArrayTypeSymbol{Rank: 1} arr {
                    return arr.ElementType.IsReferenceType &&
                        arr.ElementType.TypeKind != TypeKind.TypeParameter &&
                        arr.ElementType.TypeKind != TypeKind.Error &&
                        !NullabilityImportAdapter.IsDeclaredNullable(arr.ElementType) &&
                        !NullabilityImportAdapter.IsElementDeclaredNullable(arr)
                }
                if type is not INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} named {
                    return false
                }
                let elem = named.TypeArguments[0]
                if !elem.IsReferenceType ||
                    elem.TypeKind == TypeKind.TypeParameter ||
                    NullabilityImportAdapter.IsDeclaredNullable(elem) {
                    return false
                }
                return switch named.OriginalDefinition.SpecialType {
                    case SpecialType.System_Collections_Generic_IEnumerable_T: true
                    case SpecialType.System_Collections_Generic_IReadOnlyCollection_T: true
                    case SpecialType.System_Collections_Generic_IReadOnlyList_T: true
                    case SpecialType.System_Collections_Generic_ICollection_T: true
                    case SpecialType.System_Collections_Generic_IList_T: true
                    default: false
                }
            }

            private func TryGetNonNullSequenceTargetElementType(
                targetType ITypeSymbol,
                out elementType ITypeSymbol?,
                out needsMaterializedArray bool
            ) bool {
                elementType = nil
                needsMaterializedArray = false
                if targetType is IArrayTypeSymbol{Rank: 1} targetArr {
                    let arrElem = targetArr.ElementType
                    if !arrElem.IsReferenceType ||
                        arrElem.TypeKind == TypeKind.TypeParameter ||
                        NullabilityImportAdapter.IsDeclaredNullable(arrElem) ||
                        NullabilityImportAdapter.IsElementDeclaredNullable(targetArr) {
                        return false
                    }
                    elementType = arrElem
                    needsMaterializedArray = true
                    return true
                }
                if targetType is not INamedTypeSymbol{IsGenericType: true, TypeArguments: {Length: 1}} named {
                    return false
                }
                let special = named.OriginalDefinition.SpecialType
                if special == SpecialType.System_Collections_Generic_IEnumerable_T {
                    needsMaterializedArray = false
                } else if special == SpecialType.System_Collections_Generic_IReadOnlyCollection_T ||
                    special == SpecialType.System_Collections_Generic_IReadOnlyList_T ||
                    special == SpecialType.System_Collections_Generic_ICollection_T ||
                    special == SpecialType.System_Collections_Generic_IList_T {
                    needsMaterializedArray = true
                } else {
                    return false
                }
                let elem = named.TypeArguments[0]
                if !elem.IsReferenceType ||
                    elem.TypeKind == TypeKind.TypeParameter ||
                    NullabilityImportAdapter.IsDeclaredNullable(elem) {
                    return false
                }
                elementType = elem
                return true
            }

            private func LambdaBodyIsDirectNullCheckOnParameter(
                body CSharpSyntaxNode,
                parameter IParameterSymbol,
                model SemanticModel
            ) bool {
                if body is not ExpressionSyntax expr {
                    return false
                }
                let unwrapped = Unparenthesize(expr)
                if unwrapped is BinaryExpressionSyntax binary &&
                    (binary.IsKind(SyntaxKind.EqualsExpression) || binary.IsKind(SyntaxKind.NotEqualsExpression)) {
                    let leftIsParam = SymbolEqualityComparer.Default.Equals(
                        model.GetSymbolInfo(Unparenthesize(binary.Left)).Symbol,
                        parameter
                    )
                    let rightIsParam = SymbolEqualityComparer.Default.Equals(
                        model.GetSymbolInfo(Unparenthesize(binary.Right)).Symbol,
                        parameter
                    )
                    return (leftIsParam && IsNullOrDefaultLiteral(binary.Right)) ||
                        (rightIsParam && IsNullOrDefaultLiteral(binary.Left))
                }
                return unwrapped is IsPatternExpressionSyntax isPattern &&
                    SymbolEqualityComparer.Default.Equals(
                        model.GetSymbolInfo(Unparenthesize(isPattern.Expression)).Symbol,
                        parameter
                    ) &&
                    PatternExplicitlyTestsNull(isPattern.Pattern)
            }

            private func PatternExplicitlyTestsNull(pattern PatternSyntax) bool {
                switch pattern {
                    case constant is ConstantPatternSyntax {
                        return IsNullOrDefaultLiteral(constant.Expression)
                    }
                    case unary is UnaryPatternSyntax when unary.IsKind(SyntaxKind.NotPattern) {
                        return PatternExplicitlyTestsNull(unary.Pattern)
                    }
                    case RecursivePatternSyntax{
                        Type: nil,
                        PositionalPatternClause: nil,
                        PropertyPatternClause: {Subpatterns: {Count: 0}}
                    } {
                        return true
                    }
                    default {
                        return false
                    }
                }
            }

            private func PredicateExcludesNull(
                expression ExpressionSyntax,
                parameter IParameterSymbol,
                model SemanticModel
            ) bool {
                let expr = Unparenthesize(expression)
                if expr == nil {
                    return false
                }
                switch expr {
                    case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.LogicalOrExpression) {
                        return PredicateExcludesNull(binary.Left, parameter, model) &&
                            PredicateExcludesNull(binary.Right, parameter, model)
                    }
                    case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.LogicalAndExpression) {
                        return PredicateExcludesNull(binary.Left, parameter, model) ||
                            PredicateExcludesNull(binary.Right, parameter, model)
                    }
                    case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.NotEqualsExpression) {
                        if model.GetOperation(binary) is not IBinaryOperation{OperatorMethod: nil} {
                            return false
                        }
                        let leftIsParam = SymbolEqualityComparer.Default.Equals(
                            model.GetSymbolInfo(Unparenthesize(binary.Left)).Symbol,
                            parameter
                        )
                        let rightIsParam = SymbolEqualityComparer.Default.Equals(
                            model.GetSymbolInfo(Unparenthesize(binary.Right)).Symbol,
                            parameter
                        )
                        return (leftIsParam && IsNullOrDefaultLiteral(binary.Right)) ||
                            (rightIsParam && IsNullOrDefaultLiteral(binary.Left))
                    }
                    case binary is BinaryExpressionSyntax when binary.IsKind(SyntaxKind.IsExpression) {
                        if !SymbolEqualityComparer.Default.Equals(
                            model.GetSymbolInfo(Unparenthesize(binary.Left)).Symbol,
                            parameter
                        ) {
                            return false
                        }
                        if model.GetSymbolInfo(binary.Right).Symbol is ITypeSymbol {
                            return true
                        }
                        let constantValue = model.GetConstantValue(binary.Right)
                        return constantValue.HasValue && constantValue.Value != nil
                    }
                    case isPattern is IsPatternExpressionSyntax {
                        return SymbolEqualityComparer.Default.Equals(
                            model.GetSymbolInfo(Unparenthesize(isPattern.Expression)).Symbol,
                            parameter
                        ) &&
                            PatternExcludesNull(isPattern.Pattern, model)
                    }
                    case prefix is PrefixUnaryExpressionSyntax when prefix.IsKind(SyntaxKind.LogicalNotExpression) &&
                        Unparenthesize(prefix.Operand) is InvocationExpressionSyntax notInvocation &&
                        notInvocation.ArgumentList.Arguments.Count == 1 &&
                        model.GetSymbolInfo(notInvocation).Symbol is IMethodSymbol helper &&
                        helper.ContainingType?.SpecialType == SpecialType.System_String &&
                        (helper.Name == "IsNullOrEmpty" || helper.Name == "IsNullOrWhiteSpace") {
                        return SymbolEqualityComparer.Default.Equals(
                            model
                                .GetSymbolInfo(Unparenthesize(notInvocation.ArgumentList.Arguments[0].Expression))
                                .Symbol,
                            parameter
                        )
                    }
                    default {
                        return false
                    }
                }
            }

            private func PatternExcludesNull(pattern PatternSyntax, model SemanticModel) bool {
                switch pattern {
                    case DeclarationPatternSyntax {
                        return true
                    }
                    case TypePatternSyntax {
                        return true
                    }
                    case RecursivePatternSyntax {
                        return true
                    }
                    case constant is ConstantPatternSyntax {
                        if IsNullLiteral(constant.Expression) {
                            return false
                        }
                        if model.GetSymbolInfo(constant.Expression).Symbol is ITypeSymbol {
                            return true
                        }
                        let constantValue = model.GetConstantValue(constant.Expression)
                        return constantValue.HasValue && constantValue.Value != nil
                    }
                    case unary is UnaryPatternSyntax when unary.IsKind(SyntaxKind.NotPattern) {
                        if unary.Pattern is not ConstantPatternSyntax constant {
                            return false
                        }
                        if IsNullLiteral(constant.Expression) {
                            return true
                        }
                        let constantValue = model.GetConstantValue(constant.Expression)
                        return constantValue.HasValue && constantValue.Value == nil
                    }
                    case binary is BinaryPatternSyntax when binary.IsKind(SyntaxKind.OrPattern) {
                        return PatternExcludesNull(binary.Left, model) && PatternExcludesNull(binary.Right, model)
                    }
                    case binary is BinaryPatternSyntax when binary.IsKind(SyntaxKind.AndPattern) {
                        return PatternExcludesNull(binary.Left, model) || PatternExcludesNull(binary.Right, model)
                    }
                    default {
                        return false
                    }
                }
            }
        }
    }
}
