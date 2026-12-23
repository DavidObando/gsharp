// <copyright file="CSharpToGSharpTranslator.LocalArrayRepairs.gs" company="GSharp">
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
import System.Globalization
import System.Linq

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        // Issues #6351 and #6352: strictly local array repairs that avoid
        // interprocedural rewriting and heap-effect heuristics.

        /// Rule (a): returns true when an implicitly typed `var` local is
        /// initialized and assigned only from fresh 1D reference-element array
        /// creations (or null), never escapes as ref/out/in or into a non-null
        /// `T[]` invariant sink, and flows into at least one `T?[]` sink.
        private func IsFreshLocalArrayPromotedToNullableElement(local ILocalSymbol?) bool {
            if local == nil {
                return false
            }
            if this.effectiveTypes.TryGetFreshLocalArrayPromotedToNullableElement(local, out var cached) {
                return cached
            }
            let result = this.ComputeFreshLocalArrayPromotedToNullableElement(local)
            this.effectiveTypes.SetFreshLocalArrayPromotedToNullableElement(local, result)
            return result
        }

        private func ComputeFreshLocalArrayPromotedToNullableElement(local ILocalSymbol) bool {
            if local.RefKind != RefKind.None ||
                !IsImplicitlyTypedLocal(local) ||
                TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is not IArrayTypeSymbol arrayType ||
                arrayType.Rank != 1 ||
                !arrayType.ElementType.IsReferenceType ||
                arrayType.ElementType.TypeKind == TypeKind.Error ||
                NullabilityImportAdapter.IsElementDeclaredNullable(arrayType) ||
                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(arrayType.ElementType) ||
                this.StoresObliviousContainerElements(local) ||
                this.effectiveTypes.ContainsProjectedLocalType(local) {
                return false
            }
            let declarator = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() as VariableDeclaratorSyntax
            if declarator == nil || declarator.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                return false
            }
            let body = FindEnclosingLocalArrayScope(declarator)
            if body == nil {
                return false
            }
            let elementType = arrayType.ElementType
            var hasFreshCreation = false
            if declarator.Initializer?.Value is {} initExpr {
                if !this.IsFreshArrayOrNullExpression(initExpr, elementType, ref hasFreshCreation) {
                    return false
                }
            } else {
                return false
            }
            var sawNullableArraySink = false
            for identifier in body.DescendantNodes().OfType[IdentifierNameSyntax]() {
                if identifier.Identifier.ValueText != local.Name ||
                    !SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(identifier).Symbol, local) {
                    continue
                }
                if this.IsWithinExpressionTreeLambda(identifier) {
                    return false
                }
                if !this.AnalyzeFreshArrayLocalUse(
                    identifier,
                    local,
                    elementType,
                    ref hasFreshCreation,
                    ref sawNullableArraySink
                ) {
                    return false
                }
            }
            return hasFreshCreation && sawNullableArraySink
        }

        private func IsFreshArrayOrNullExpression(
            expression ExpressionSyntax,
            elementType ITypeSymbol,
            ref hasFreshCreation bool
        ) bool {
            let expr = UnwrapParenthesesAndSuppressions(expression)
            if expr == nil {
                return false
            }
            if IsNullOrDefaultLiteral(expr) {
                return true
            }
            if expr is ArrayCreationExpressionSyntax arrayCreation {
                if this.context.GetRawCSharpExpressionType(
                    arrayCreation,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol created &&
                    created.Rank == 1 &&
                    SymbolEqualityComparer.Default.Equals(created.ElementType, elementType) {
                    hasFreshCreation = true
                    return true
                }
                return false
            }
            if expr is ImplicitArrayCreationExpressionSyntax implicitCreation {
                if this.context.GetRawCSharpExpressionType(
                    implicitCreation,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol created &&
                    created.Rank == 1 &&
                    SymbolEqualityComparer.Default.Equals(created.ElementType, elementType) {
                    hasFreshCreation = true
                    return true
                }
                return false
            }
            if expr is CollectionExpressionSyntax collection {
                let targetType = this.context.GetRawCSharpConvertedType(
                    collection,
                    RawRoslynTypeReason.PrePassAnalysis
                ) ??
                    this.context.GetRawCSharpExpressionType(collection, RawRoslynTypeReason.PrePassAnalysis)
                if targetType is IArrayTypeSymbol created &&
                    created.Rank == 1 &&
                    SymbolEqualityComparer.Default.Equals(created.ElementType, elementType) {
                    hasFreshCreation = true
                    return true
                }
                return false
            }
            if expr is ConditionalExpressionSyntax conditional {
                return this.IsFreshArrayOrNullExpression(conditional.WhenTrue, elementType, ref hasFreshCreation) &&
                    this.IsFreshArrayOrNullExpression(conditional.WhenFalse, elementType, ref hasFreshCreation)
            }
            if expr is SwitchExpressionSyntax switchExpr {
                for arm in switchExpr.Arms {
                    if !this.IsFreshArrayOrNullExpression(arm.Expression, elementType, ref hasFreshCreation) {
                        return false
                    }
                }
                return switchExpr.Arms.Count > 0
            }
            return false
        }

        private func AnalyzeFreshArrayLocalUse(
            identifier IdentifierNameSyntax,
            local ILocalSymbol,
            elementType ITypeSymbol,
            ref hasFreshCreation bool,
            ref sawNullableArraySink bool
        ) bool {
            if IsInsideNameOf(identifier) {
                return true
            }
            // Reassignment: `local = <fresh array or null>;`
            if identifier.Parent is AssignmentExpressionSyntax directAssign && directAssign.Left == identifier {
                if !directAssign.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                    directAssign.Parent is not ExpressionStatementSyntax {
                    return false
                }
                return this.IsFreshArrayOrNullExpression(directAssign.Right, elementType, ref hasFreshCreation)
            }
            // Simple element write statement: `local[i] = value;`
            if identifier.Parent is ElementAccessExpressionSyntax elementAccess &&
                elementAccess.Expression == identifier {
                if this.IsRangeElementAccess(elementAccess) {
                    return false
                }
                return elementAccess.Parent is AssignmentExpressionSyntax elemAssign &&
                    elemAssign.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    elemAssign.Left == elementAccess &&
                    elemAssign.Parent is ExpressionStatementSyntax
            }
            // Safe array length read: `local.Length` / `local.LongLength`.
            if identifier.Parent is MemberAccessExpressionSyntax memberAccess && memberAccess.Expression == identifier {
                return this.context.GetSymbolInfo(memberAccess).Symbol is IPropertySymbol prop &&
                    prop.ContainingType?.SpecialType == SpecialType.System_Array &&
                    (prop.Name == "Length" || prop.Name == "LongLength")
            }
            if identifier.Parent is ConditionalAccessExpressionSyntax condAccess &&
                condAccess.Expression == identifier &&
                condAccess.WhenNotNull is MemberBindingExpressionSyntax binding {
                return this.context.GetSymbolInfo(binding).Symbol is IPropertySymbol prop &&
                    prop.ContainingType?.SpecialType == SpecialType.System_Array &&
                    (prop.Name == "Length" || prop.Name == "LongLength")
            }
            // Unwrap parentheses and `!` suppressions around the read.
            var whole ExpressionSyntax = identifier
            while true {
                if whole.Parent is ParenthesizedExpressionSyntax paren {
                    whole = paren
                } else if whole.Parent is PostfixUnaryExpressionSyntax suppress &&
                    suppress.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                    whole = suppress
                } else {
                    break
                }
            }
            if IsSimpleNullComparisonOrPattern(whole) {
                return true
            }
            // Reject any ref/out/in escape.
            if whole.Parent is RefExpressionSyntax {
                return false
            }
            if whole.Parent is ArgumentSyntax argument {
                if !argument.RefKindKeyword.IsKind(SyntaxKind.None) {
                    return false
                }
                let param = this.GetArgumentParameter(argument)
                if param == nil || param.RefKind != RefKind.None {
                    return false
                }
                if param.IsParams &&
                    this.TryGetExpandedParamsElementTarget(argument, param, out var paramsElementType, out _) {
                    if ContainsTypeParameter(
                        TranslationContext.GetRawCSharpParameterType(
                            param.OriginalDefinition,
                            RawRoslynTypeReason.PrePassAnalysis
                        )
                    ) {
                        return false
                    }
                    return CheckFreshArraySinkType(paramsElementType, elementType, ref sawNullableArraySink)
                }
                // Reject calls where a generic type parameter is inferred from this array,
                // because changing `T[]` to `T?[]` would alter the inferred type argument.
                if ContainsTypeParameter(
                    TranslationContext.GetRawCSharpParameterType(
                        param.OriginalDefinition,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                ) {
                    return false
                }
                return CheckFreshArraySinkType(
                    TranslationContext.GetRawCSharpParameterType(param, RawRoslynTypeReason.PrePassAnalysis),
                    elementType,
                    ref sawNullableArraySink
                )
            }
            if whole.Parent is AssignmentExpressionSyntax assign &&
                assign.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                assign.Right == whole {
                let targetSymbol = this.context.GetSymbolInfo(assign.Left).Symbol
                let targetType = this.GetAssignmentTargetType(assign.Left, targetSymbol) ??
                    this.context.GetRawCSharpExpressionType(assign.Left, RawRoslynTypeReason.PrePassAnalysis)
                return CheckFreshArraySinkType(targetType, elementType, ref sawNullableArraySink)
            }
            if whole.Parent is EqualsValueClauseSyntax{Parent: VariableDeclaratorSyntax targetDecl} {
                let targetLocal = this.context.GetDeclaredSymbol(targetDecl) as ILocalSymbol
                if targetLocal == nil || IsImplicitlyTypedLocal(targetLocal) {
                    return false
                }
                return CheckFreshArraySinkType(
                    TranslationContext.GetRawCSharpLocalType(targetLocal, RawRoslynTypeReason.PrePassAnalysis),
                    elementType,
                    ref sawNullableArraySink
                )
            }
            if whole.Parent is ReturnStatementSyntax || whole.Parent is ArrowExpressionClauseSyntax {
                let enclosing = this.context.SemanticModel.GetEnclosingSymbol(whole.SpanStart) as IMethodSymbol
                if enclosing == nil || enclosing.MethodKind == MethodKind.AnonymousFunction {
                    return false
                }
                let returnType ITypeSymbol? = if enclosing.IsAsync &&
                    IsGenericTaskLike(
                        TranslationContext.GetRawCSharpReturnType(enclosing, RawRoslynTypeReason.PrePassAnalysis)
                    ) {
                    (
                        TranslationContext.GetRawCSharpReturnType(
                            enclosing,
                            RawRoslynTypeReason.PrePassAnalysis
                        ) as INamedTypeSymbol
                    )!!.TypeArguments[0]
                } else {
                    TranslationContext.GetRawCSharpReturnType(enclosing, RawRoslynTypeReason.PrePassAnalysis)
                }
                return CheckFreshArraySinkType(returnType, elementType, ref sawNullableArraySink)
            }
            return false
        }

        private func CheckFreshArraySinkType(
            sinkType ITypeSymbol?,
            elementType ITypeSymbol,
            ref sawNullableArraySink bool
        ) bool {
            if sinkType == nil || sinkType.TypeKind == TypeKind.Error {
                return false
            }
            if sinkType is IArrayTypeSymbol sinkArray {
                if sinkArray.Rank == 1 &&
                    SymbolEqualityComparer.Default.Equals(sinkArray.ElementType, elementType) &&
                    NullabilityImportAdapter.IsElementDeclaredNullable(sinkArray) {
                    sawNullableArraySink = true
                    return true
                }
                return false
            }
            if sinkType.SpecialType == SpecialType.System_Object ||
                sinkType.SpecialType == SpecialType.System_Array ||
                sinkType.SpecialType == SpecialType.System_Collections_IEnumerable {
                return true
            }
            if sinkType is INamedTypeSymbol named &&
                named.TypeKind == TypeKind.Interface &&
                named.TypeArguments.Length == 1 &&
                named.OriginalDefinition.TypeParameters[0].Variance == VarianceKind.Out &&
                SymbolEqualityComparer.Default.Equals(named.TypeArguments[0], elementType) &&
                NullabilityImportAdapter.IsDeclaredNullable(named.TypeArguments[0]) {
                return true
            }
            return false
        }

        /// Rule (c): returns true when an explicitly typed `T?[]` local is only
        /// assigned in plain discarded statements (or initialized), optionally
        /// null-checked, and iterated in `foreach`, with at least one non-null
        /// `T[]` array RHS. Such a local is typed `IEnumerable[T?]` with zero copy.
        private func IsEnumerateOnlyNullableElementArrayLocal(local ILocalSymbol?) bool {
            if local == nil {
                return false
            }
            if this.effectiveTypes.TryGetEnumerateOnlyNullableElementArrayLocal(local, out var cached) {
                return cached
            }
            let result = this.ComputeEnumerateOnlyNullableElementArrayLocal(local)
            this.effectiveTypes.SetEnumerateOnlyNullableElementArrayLocal(local, result)
            return result
        }

        private func GetEnumerateOnlyNullableElementArrayTargetType(local ILocalSymbol?) ITypeSymbol? {
            if local == nil ||
                !this.IsEnumerateOnlyNullableElementArrayLocal(local) ||
                TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is not IArrayTypeSymbol enumerateArray ||
                this
                    .context
                    .Compilation
                    .GetTypeByMetadataName("System.Collections.Generic.IEnumerable`1") is not{} ienumerableDef {
                return nil
            }
            let nullableElement = NullabilityImportAdapter.WithDeclaredNullable(enumerateArray.ElementType)
            return NullabilityImportAdapter.WithAnnotationFrom(
                ienumerableDef.Construct(nullableElement),
                enumerateArray
            )
        }

        private func ComputeEnumerateOnlyNullableElementArrayLocal(local ILocalSymbol) bool {
            if local.RefKind != RefKind.None ||
                IsImplicitlyTypedLocal(local) ||
                TranslationContext.GetRawCSharpLocalType(
                    local,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is not IArrayTypeSymbol arrayType ||
                arrayType.Rank != 1 ||
                !arrayType.ElementType.IsReferenceType ||
                arrayType.ElementType.TypeKind == TypeKind.Error ||
                this.effectiveTypes.ContainsProjectedLocalType(local) ||
                this.context.Compilation.GetTypeByMetadataName("System.Collections.Generic.IEnumerable`1") == nil {
                return false
            }
            let isAnnotatedNullableElement = NullabilityImportAdapter.IsElementDeclaredNullable(arrayType) &&
                !this.StoresObliviousContainerElements(local)
            let obliviousPositions = this.ObliviousContainerPositions(local)
            let isObliviousNullableElement = !NullabilityImportAdapter.IsElementDeclaredNullable(arrayType) &&
                obliviousPositions != nil &&
                obliviousPositions.Count == 1 &&
                obliviousPositions.Contains("0")
            if !isAnnotatedNullableElement && !isObliviousNullableElement {
                return false
            }
            let declarator = local.DeclaringSyntaxReferences.FirstOrDefault()?.GetSyntax() as VariableDeclaratorSyntax
            if declarator == nil || declarator.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                return false
            }
            let body = FindEnclosingLocalArrayScope(declarator)
            if body == nil {
                return false
            }
            var sawNonNullElementArrayRhs = false
            var sawForEach = false
            if declarator.Initializer?.Value is {} initExpr {
                if !this.RecordEnumerateOnlyArrayRhs(initExpr, arrayType.ElementType, ref sawNonNullElementArrayRhs) {
                    return false
                }
            }
            for identifier in body.DescendantNodes().OfType[IdentifierNameSyntax]() {
                if identifier.Identifier.ValueText != local.Name ||
                    !SymbolEqualityComparer.Default.Equals(this.context.GetSymbolInfo(identifier).Symbol, local) {
                    continue
                }
                if this.IsWithinExpressionTreeLambda(identifier) {
                    return false
                }
                // Plain discarded assignment statement only: `local = rhs;`
                if identifier.Parent is AssignmentExpressionSyntax assign && assign.Left == identifier {
                    if !assign.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                        assign.Parent is not ExpressionStatementSyntax {
                        return false
                    }
                    if !this.RecordEnumerateOnlyArrayRhs(
                        assign.Right,
                        arrayType.ElementType,
                        ref sawNonNullElementArrayRhs
                    ) {
                        return false
                    }
                    continue
                }
                var whole ExpressionSyntax = identifier
                while true {
                    if whole.Parent is ParenthesizedExpressionSyntax paren {
                        whole = paren
                    } else if whole.Parent is PostfixUnaryExpressionSyntax suppress &&
                        suppress.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                        whole = suppress
                    } else {
                        break
                    }
                }
                if whole.Parent is ForEachStatementSyntax forEach &&
                    forEach.Expression == whole &&
                    forEach.Type is not RefTypeSyntax {
                    sawForEach = true
                    continue
                }
                if IsSimpleNullComparisonOrPattern(whole) {
                    continue
                }
                return false
            }
            return sawNonNullElementArrayRhs && sawForEach
        }

        private func RecordEnumerateOnlyArrayRhs(
            rhs ExpressionSyntax,
            targetElementType ITypeSymbol,
            ref sawNonNullElementArrayRhs bool
        ) bool {
            let unwrapped = UnwrapParenthesesAndSuppressions(rhs)
            if unwrapped == nil {
                return false
            }
            if IsNullOrDefaultLiteral(unwrapped) {
                return true
            }
            let rhsType = this.context.GetRawCSharpExpressionType(rhs, RawRoslynTypeReason.PrePassAnalysis)
            if rhsType is not IArrayTypeSymbol rhsArray || rhsArray.Rank != 1 || !rhsArray.ElementType.IsReferenceType {
                return false
            }
            let sameElement = SymbolEqualityComparer.Default.Equals(rhsArray.ElementType, targetElementType)
            if !sameElement &&
                !this.context.Compilation.ClassifyConversion(rhsArray.ElementType, targetElementType).IsImplicit {
                return false
            }
            if !NullabilityImportAdapter.IsElementDeclaredNullable(rhsArray) &&
                !this.ArrayExpressionHasNullableElement(rhs) &&
                this.ObliviousValuePositions(rhs)?.Nullable.Contains("0") != true &&
                !(
                    unwrapped is ArrayCreationExpressionSyntax or
                        ImplicitArrayCreationExpressionSyntax or
                        CollectionExpressionSyntax
                ) {
                sawNonNullElementArrayRhs = true
            }
            return true
        }

        /// Rule (b): strictly for `System.String.Join` / `System.String.Concat`
        /// overloads taking `string?[]` (copies via `Enumerable.ToArray[string?]`
        /// when all later arguments are provably pure) and `System.String.Format`
        /// overloads taking `params object?[]` / `params ReadOnlySpan<object?>`
        /// (zero-copy `Unsafe.As` bridge preserving live `ToString()`/`IFormatProvider`
        /// mutations and `nil`). Reports Unsupported inside expression trees or when
        /// required helpers are unavailable (or for non-pure later arguments on
        /// `string.Join`/`string.Concat`).
        private func TryBridgeStringArrayNullabilityArgument(
            argument ArgumentSyntax,
            targetType ITypeSymbol?,
            targetParameter IParameterSymbol?,
            out bridged GExpression?
        ) bool {
            bridged = nil
            if targetParameter == nil || targetType == nil {
                return false
            }
            if targetParameter.ContainingSymbol is not IMethodSymbol method ||
                method.ContainingType?.SpecialType != SpecialType.System_String {
                return false
            }
            let targetArray = targetType as IArrayTypeSymbol
            let isStringJoinOrConcat = (method.Name == "Join" || method.Name == "Concat") &&
                targetArray != nil &&
                targetArray.Rank == 1 &&
                targetArray.ElementType.SpecialType == SpecialType.System_String &&
                NullabilityImportAdapter.IsElementDeclaredNullable(targetArray)
            let isFormatObjectArray = method.Name == "Format" &&
                targetParameter.IsParams &&
                targetArray != nil &&
                targetArray.Rank == 1 &&
                targetArray.ElementType.SpecialType == SpecialType.System_Object &&
                NullabilityImportAdapter.IsElementDeclaredNullable(targetArray)
            let isFormatObjectSpan = method.Name == "Format" &&
                targetParameter.IsParams &&
                targetType is INamedTypeSymbol targetSpan &&
                targetSpan.TypeArguments.Length == 1 &&
                targetSpan.OriginalDefinition.ToDisplayString() == "System.ReadOnlySpan<T>" &&
                targetSpan.TypeArguments[0].SpecialType == SpecialType.System_Object &&
                NullabilityImportAdapter.IsDeclaredNullable(targetSpan.TypeArguments[0])
            let isStringFormatParams = isFormatObjectArray || isFormatObjectSpan
            if !isStringJoinOrConcat && !isStringFormatParams {
                return false
            }
            // Leave 2-arg `string.Join(sep, arr)` and 1-arg `string.Concat(arr)` bare
            // when an `IEnumerable` overload already binds in G# without copying,
            // unless named arguments pin the `string?[]` overload.
            if isStringJoinOrConcat && method.Parameters.Length != 4 && argument.NameColon == nil {
                return false
            }
            if argument.Parent?.Parent is not InvocationExpressionSyntax invocation {
                return false
            }
            let unwrapped = UnwrapParenthesesAndSuppressions(argument.Expression)
            if unwrapped == nil || IsNullOrDefaultLiteral(unwrapped) {
                return false
            }
            let sourceType = this.context.GetRawCSharpExpressionType(
                argument.Expression,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if sourceType is not IArrayTypeSymbol sourceArray ||
                sourceArray.Rank != 1 ||
                !sourceArray.ElementType.IsReferenceType ||
                sourceArray.ElementType.TypeKind == TypeKind.Error {
                return false
            }
            let targetElementSpecialType = if isStringFormatParams {
                SpecialType.System_Object
            } else {
                SpecialType.System_String
            }
            let sameElement = sourceArray.ElementType.SpecialType == targetElementSpecialType
            if isStringJoinOrConcat && !sameElement {
                return false
            }
            // Fresh same-element array creations already get `T?` via CallSlotPositions;
            // derived-element array creations (`new string[] { ... }` -> `params object?[]`)
            // still need bridging so G# does not pick `string.Format(string, object?)`.
            if sameElement &&
                (
                    unwrapped is ArrayCreationExpressionSyntax or
                        ImplicitArrayCreationExpressionSyntax or
                        CollectionExpressionSyntax
                ) {
                return false
            }
            if sameElement &&
                this.effectiveTypes.GetExpressionType(argument.Expression).ElementAcceptsNilInEmittedGSharp {
                return false
            }
            let apiLabel = if isStringFormatParams {
                "string.Format object?[]"
            } else {
                "string.Join/string.Concat string?[]"
            }
            if this.IsWithinExpressionTreeLambda(argument) {
                this.context.ReportUnsupported(
                    argument,
                    "passing an array to a " +
                        apiLabel +
                        " overload inside an expression tree has no exact G# translation."
                )
                return false
            }
            if isStringFormatParams {
                // `string.Format` only reads slots; a zero-copy `Unsafe.As` view
                // preserves live array identity so `ToString()`, `IFormatProvider`,
                // and later-argument mutations stay observable without snapshotting.
                let unsafeType = this
                    .context
                    .Compilation
                    .GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe")
                if unsafeType == nil {
                    this.context.ReportUnsupported(
                        argument,
                        "System.Runtime.CompilerServices.Unsafe is unavailable to bridge array argument for " +
                            apiLabel +
                            "."
                    )
                    return false
                }
                let translated = this.TranslateExpression(unwrapped)
                if translated == nil {
                    return false
                }
                let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, argument.GetLocation())
                let nullableObjectRef = MakeNullable(NamedTypeReference("object"))!!
                if isFormatObjectSpan {
                    let mappedSpan = this.typeMapper.Map(targetType, this.context, argument.GetLocation())
                    if mappedSpan == nil {
                        return false
                    }
                    let nullableArrayRef = ArrayTypeReference(nullableObjectRef, 1){IsNullable = true}
                    let unsafeAsCall = InvocationExpression(
                        MemberAccessExpression(unsafeReceiver, "As"),
                        []GExpression{translated},
                        []GTypeReference{nullableArrayRef}
                    )
                    bridged = BuildConstruction(mappedSpan, []GExpression{unsafeAsCall})
                    return true
                }
                let arrayRef = ArrayTypeReference(nullableObjectRef, 1)
                bridged = InvocationExpression(
                    MemberAccessExpression(unsafeReceiver, "As"),
                    []GExpression{translated},
                    []GTypeReference{arrayRef}
                )
                return true
            }
            let syntaxArgs = invocation.ArgumentList.Arguments
            let argIndex = syntaxArgs.IndexOf(argument)
            if argIndex < 0 {
                return false
            }
            for var k = argIndex + 1; k < syntaxArgs.Count; k++ {
                if !this.IsPureStringJoinLaterArgument(syntaxArgs[k].Expression) {
                    this.context.ReportUnsupported(
                        argument,
                        "passing an array to a " +
                            apiLabel +
                            " overload with a non-pure later argument cannot be safely copied in G#."
                    )
                    return false
                }
            }
            let enumerableType = this.context.Compilation.GetTypeByMetadataName("System.Linq.Enumerable")
            if enumerableType == nil {
                this.context.ReportUnsupported(
                    argument,
                    "System.Linq.Enumerable is unavailable to copy array argument for " + apiLabel + "."
                )
                return false
            }
            let translated = this.TranslateExpression(unwrapped)
            if translated == nil {
                return false
            }
            let enumerableReceiver = this.StaticQualifierReceiver(enumerableType, argument.GetLocation())
            let nullableElementRef = MakeNullable(NamedTypeReference("string"))!!
            let isStaticallyNonNull = this.GSharpExpressionIsStaticallyNonNull(unwrapped, translated)
            if isStaticallyNonNull {
                bridged = InvocationExpression(
                    MemberAccessExpression(enumerableReceiver, "ToArray"),
                    []GExpression{translated},
                    []GTypeReference{nullableElementRef}
                )
                return true
            }
            // Preserve nil without double evaluation so string.Join/Format still throws
            // ArgumentNullException (or a later arr.Length throws NRE).
            let defaultArrayRef = ArrayTypeReference(nullableElementRef, 1){
                IsNullable = NullabilityImportAdapter.IsDeclaredNullable(targetArray)
            }
            let canReuseIdentifier = translated is IdentifierExpression &&
                unwrapped is IdentifierNameSyntax &&
                this.context.GetSymbolInfo(unwrapped).Symbol is (ILocalSymbol or IParameterSymbol)
            if canReuseIdentifier {
                let copyCall = InvocationExpression(
                    MemberAccessExpression(enumerableReceiver, "ToArray"),
                    []GExpression{translated},
                    []GTypeReference{nullableElementRef}
                )
                bridged = IfExpression(
                    BinaryExpression(translated, "==", LiteralExpression.Null()),
                    DefaultValueExpression(defaultArrayRef),
                    copyCall
                )
                return true
            }
            let tempName = this.AllocateScopedSynthesizedLocalName("array", argument.Expression)
            let tempIdent = IdentifierExpression(tempName)
            let copyTempCall = InvocationExpression(
                MemberAccessExpression(enumerableReceiver, "ToArray"),
                []GExpression{tempIdent},
                []GTypeReference{nullableElementRef}
            )
            let guarded = IfExpression(
                BinaryExpression(tempIdent, "==", LiteralExpression.Null()),
                DefaultValueExpression(defaultArrayRef),
                copyTempCall
            )
            // Keep the capture local to this argument so earlier arguments and
            // enclosing short-circuit conditions preserve C# evaluation order.
            bridged = BlockExpression(
                []GStatement{LocalDeclarationStatement(BindingKind.Let, tempName, initializer: translated)},
                guarded
            )
            return true
        }

        private func IsPureStringJoinLaterArgument(expression ExpressionSyntax) bool {
            var expr = expression
            while expr is ParenthesizedExpressionSyntax paren {
                expr = paren.Expression
            }
            if this.context.SemanticModel.GetConstantValue(expr).HasValue {
                return true
            }
            if expr is IdentifierNameSyntax {
                let symbol = this.context.GetSymbolInfo(expr).Symbol
                let symbolType ITypeSymbol? = switch symbol {
                    case local is ILocalSymbol: TranslationContext.GetRawCSharpLocalType(
                        local,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    case param is IParameterSymbol: TranslationContext.GetRawCSharpParameterType(
                        param,
                        RawRoslynTypeReason.PrePassAnalysis
                    )
                    default: default(ITypeSymbol?)
                }
                return symbolType != nil && IsAllowedPurePrimitiveType(symbolType)
            }
            if expr is MemberAccessExpressionSyntax memberAccess {
                if this.context.GetSymbolInfo(memberAccess).Symbol is IPropertySymbol prop &&
                    prop.ContainingType?.SpecialType == SpecialType.System_Array &&
                    prop.Name == "Length" {
                    let target = UnwrapParenthesesAndSuppressions(memberAccess.Expression)
                    return target is IdentifierNameSyntax &&
                        this.context.GetSymbolInfo(target).Symbol is (ILocalSymbol or IParameterSymbol)
                }
                return false
            }
            if expr is PrefixUnaryExpressionSyntax unary {
                if !(
                    unary.IsKind(SyntaxKind.UnaryPlusExpression) ||
                        unary.IsKind(SyntaxKind.UnaryMinusExpression) ||
                        unary.IsKind(SyntaxKind.BitwiseNotExpression)
                ) {
                    return false
                }
                let opSymbol = this.context.GetSymbolInfo(unary).Symbol as IMethodSymbol
                let resultType = this.context.GetRawCSharpExpressionType(unary, RawRoslynTypeReason.PrePassAnalysis)
                return opSymbol?.MethodKind == MethodKind.BuiltinOperator &&
                    resultType != nil &&
                    IsBuiltInIntegralType(resultType) &&
                    this.IsPureStringJoinLaterArgument(unary.Operand)
            }
            if expr is BinaryExpressionSyntax binary {
                if !(
                    binary.IsKind(SyntaxKind.AddExpression) ||
                        binary.IsKind(SyntaxKind.SubtractExpression) ||
                        binary.IsKind(SyntaxKind.MultiplyExpression) ||
                        binary.IsKind(SyntaxKind.DivideExpression) ||
                        binary.IsKind(SyntaxKind.ModuloExpression) ||
                        binary.IsKind(SyntaxKind.LeftShiftExpression) ||
                        binary.IsKind(SyntaxKind.RightShiftExpression) ||
                        binary.IsKind(SyntaxKind.UnsignedRightShiftExpression) ||
                        binary.IsKind(SyntaxKind.BitwiseAndExpression) ||
                        binary.IsKind(SyntaxKind.BitwiseOrExpression) ||
                        binary.IsKind(SyntaxKind.ExclusiveOrExpression)
                ) {
                    return false
                }
                let opSymbol = this.context.GetSymbolInfo(binary).Symbol as IMethodSymbol
                let resultType = this.context.GetRawCSharpExpressionType(binary, RawRoslynTypeReason.PrePassAnalysis)
                let leftType = this.context.GetRawCSharpExpressionType(binary.Left, RawRoslynTypeReason.PrePassAnalysis)
                let rightType = this.context.GetRawCSharpExpressionType(
                    binary.Right,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                return opSymbol?.MethodKind == MethodKind.BuiltinOperator &&
                    resultType != nil &&
                    leftType != nil &&
                    rightType != nil &&
                    IsBuiltInIntegralType(resultType) &&
                    IsBuiltInIntegralType(leftType) &&
                    IsBuiltInIntegralType(rightType) &&
                    this.IsPureStringJoinLaterArgument(binary.Left) &&
                    this.IsPureStringJoinLaterArgument(binary.Right)
            }
            if expr is CastExpressionSyntax castExpr {
                let targetType = this.context.GetRawCSharpExpressionType(castExpr, RawRoslynTypeReason.PrePassAnalysis)
                let conversion = this.context.SemanticModel.GetConversion(castExpr.Expression)
                return targetType != nil &&
                    IsBuiltInIntegralType(targetType) &&
                    conversion.IsNumeric &&
                    !conversion.IsUserDefined &&
                    this.IsPureStringJoinLaterArgument(castExpr.Expression)
            }
            return false
        }

        /// Rule (d) part 1: returns true when promoting `tp` at `promotedPos` from a
        /// return sink would invalidate any argument (including an extension method's
        /// `this` receiver) because `tp` occurs in an invariant or contravariant
        /// position of that parameter.
        private func ReturnSinkPromotionInvalidatesAnyArgument(
            operation IInvocationOperation,
            tp ITypeParameterSymbol,
            promotedPos string,
            boundTypeArg ITypeSymbol
        ) bool {
            return this.ReturnSinkPromotionInvalidatesArguments(operation.Arguments, tp, promotedPos, boundTypeArg)
        }

        private func ReturnSinkPromotionInvalidatesArguments(
            arguments System.Collections.Immutable.ImmutableArray[IArgumentOperation],
            tp ITypeParameterSymbol,
            promotedPos string,
            boundTypeArg ITypeSymbol
        ) bool {
            for argument in arguments {
                if argument.Parameter == nil || argument.ArgumentKind == ArgumentKind.DefaultValue {
                    continue
                }
                let param = argument.Parameter!!
                let openParamType = TranslationContext.GetRawCSharpParameterType(
                    param.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                if !MentionsUnabsorbedTypeParameter(openParamType, tp, promotedPos) {
                    continue
                }
                if param.RefKind != RefKind.None {
                    return true
                }
                if argument.ArgumentKind == ArgumentKind.ParamArray {
                    if openParamType is IArrayTypeSymbol paramArray &&
                        argument.Value is IArrayCreationOperation{Initializer: {} paramInit} {
                        for elem in paramInit.ElementValues {
                            let elemSyntax = ArgumentValueSyntax(elem)
                            if elemSyntax != nil &&
                                this.ArgumentAdaptsToReturnSinkPromotion(
                                    elemSyntax,
                                    paramArray.ElementType,
                                    tp,
                                    promotedPos
                                ) {
                                continue
                            }
                            if !TypeParameterPromotionIsStrictlyCovariantInType(
                                paramArray.ElementType,
                                tp,
                                promotedPos,
                                boundTypeArg
                            ) {
                                return true
                            }
                        }
                    }
                    continue
                }
                let argSyntax = ArgumentValueSyntax(argument.Value)
                if argSyntax != nil &&
                    this.ArgumentAdaptsToReturnSinkPromotion(argSyntax, openParamType, tp, promotedPos) {
                    continue
                }
                if !TypeParameterPromotionIsStrictlyCovariantInType(openParamType, tp, promotedPos, boundTypeArg) {
                    return true
                }
            }
            return false
        }

        private func ArgumentAdaptsToReturnSinkPromotion(
            argSyntax ExpressionSyntax,
            openParamType ITypeSymbol,
            tp ITypeParameterSymbol,
            promotedPos string
        ) bool {
            let unwrapped = UnwrapParenthesesAndSuppressions(argSyntax)
            if unwrapped == nil {
                return false
            }
            // Only an untyped `null` literal adapts to any promoted nullable parameter;
            // explicit `default(T)` and bare `default` emit Roslyn's original type.
            if unwrapped is LiteralExpressionSyntax literal && literal.IsKind(SyntaxKind.NullLiteralExpression) {
                return true
            }
            // A direct fresh 1D array/collection creation adapts its element type to `T?`
            // via `CallSlotPositions` (`Keep<string[]>(new string[] { "a" })`).
            if unwrapped is ArrayCreationExpressionSyntax or
                ImplicitArrayCreationExpressionSyntax or
                CollectionExpressionSyntax {
                if openParamType is ITypeParameterSymbol openTp &&
                    SymbolEqualityComparer.Default.Equals(openTp, tp) &&
                    promotedPos == "0" {
                    return true
                }
                if openParamType is IArrayTypeSymbol openArray &&
                    openArray.ElementType is ITypeParameterSymbol elemTp &&
                    SymbolEqualityComparer.Default.Equals(elemTp, tp) &&
                    promotedPos.Length == 0 {
                    return true
                }
            }
            return false
        }

        /// Rule (d) part 2: rewrites `source.ToArray()` on `ImmutableArray<T>`
        /// (non-null reference `T`) flowing to a `T?[]` sink into zero-copy
        /// `ImmutableArray[T?].CastUp[T](source).ToArray()`.
        private func TryTranslateImmutableArrayToNullableArray(
            invocation InvocationExpressionSyntax,
            out result GExpression?
        ) bool {
            result = nil
            if this.IsWithinExpressionTreeLambda(invocation) ||
                invocation.Expression is MemberBindingExpressionSyntax ||
                this.context.SemanticModel.GetOperation(invocation) is not IInvocationOperation operation {
                return false
            }
            let method = operation.TargetMethod
            if method.Name != "ToArray" ||
                operation.Arguments.Length != 1 ||
                method.ContainingType?.ToDisplayString() != "System.Linq.ImmutableArrayExtensions" {
                return false
            }
            let immutableArrayDef = this
                .context
                .Compilation
                .GetTypeByMetadataName("System.Collections.Immutable.ImmutableArray`1")
            if immutableArrayDef == nil {
                return false
            }
            let sourceArg = operation.Arguments[0]
            if TranslationContext.GetRawCSharpOpType(
                sourceArg.Value,
                RawRoslynTypeReason.PrePassAnalysis
            ) is not INamedTypeSymbol sourceImmutableArray ||
                !SymbolEqualityComparer.Default.Equals(sourceImmutableArray.OriginalDefinition, immutableArrayDef) ||
                sourceImmutableArray.TypeArguments.Length != 1 {
                return false
            }
            let sourceElement = sourceImmutableArray.TypeArguments[0]
            if !sourceElement.IsReferenceType ||
                sourceElement.TypeKind == TypeKind.Error ||
                NullabilityImportAdapter.IsDeclaredNullable(sourceElement) ||
                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(sourceElement) ||
                (sourceElement is ITypeParameterSymbol tp && !tp.HasReferenceTypeConstraint) {
                return false
            }
            let sourceSyntax = ArgumentValueSyntax(sourceArg.Value)
            if sourceSyntax == nil ||
                DependsOnEnclosingConditionalReceiver(sourceSyntax) ||
                this.ObliviousValuePositions(sourceSyntax)?.Nullable.Contains("0") == true {
                return false
            }
            if !this.ImmutableArrayToArrayRequiresNullableElement(invocation, method, sourceElement) {
                return false
            }
            let translatedSource = this.TranslateExpression(sourceSyntax)
            if translatedSource == nil {
                return false
            }
            let nullableImmutableArray = immutableArrayDef.Construct(
                NullabilityImportAdapter.WithDeclaredNullable(sourceElement)
            )
            let castUpReceiver = this.StaticQualifierReceiver(nullableImmutableArray, invocation.GetLocation())
            let sourceElementRef = this.typeMapper.Map(sourceElement, this.context, invocation.GetLocation())
            if sourceElementRef == nil {
                return false
            }
            let castUpCall = InvocationExpression(
                MemberAccessExpression(castUpReceiver, "CastUp"),
                []GExpression{translatedSource},
                []GTypeReference{sourceElementRef}
            )
            result = InvocationExpression(MemberAccessExpression(castUpCall, "ToArray"), Array.Empty[GExpression]())
            return true
        }

        private func ImmutableArrayToArrayRequiresNullableElement(
            invocation InvocationExpressionSyntax,
            method IMethodSymbol,
            sourceElement ITypeSymbol
        ) bool {
            if this
                .SinkNullablePositions(
                    invocation,
                    TranslationContext.GetRawCSharpReturnType(method, RawRoslynTypeReason.PrePassAnalysis)
                )
                .Contains("0") {
                return true
            }
            var current ExpressionSyntax = invocation
            while current.Parent is ParenthesizedExpressionSyntax paren {
                current = paren
            }
            if current.Parent is ConditionalExpressionSyntax conditional &&
                (conditional.WhenTrue == current || conditional.WhenFalse == current) &&
                this.context.GetRawCSharpExpressionType(
                    conditional,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol condArray &&
                condArray.Rank == 1 &&
                SymbolEqualityComparer.Default.Equals(condArray.ElementType, sourceElement) &&
                NullabilityImportAdapter.IsElementDeclaredNullable(condArray) {
                return true
            }
            if current.Parent is SwitchExpressionArmSyntax arm &&
                arm.Expression == current &&
                arm.Parent is SwitchExpressionSyntax switchExpr &&
                this.context.GetRawCSharpExpressionType(
                    switchExpr,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is IArrayTypeSymbol switchArray &&
                switchArray.Rank == 1 &&
                SymbolEqualityComparer.Default.Equals(switchArray.ElementType, sourceElement) &&
                NullabilityImportAdapter.IsElementDeclaredNullable(switchArray) {
                return true
            }
            return false
        }

        /// Zero-copy `ImmutableArray[T?].CastUp[T](value)` bridge for an
        /// `ImmutableArray<T>` expression (non-null reference `T`) flowing to an
        /// `ImmutableArray<T?>` sink. Preserves `default`, allocates nothing, and
        /// evaluates the expression once.
        private func TryBridgeImmutableArrayToNullableElement(
            expression ExpressionSyntax?,
            translated GExpression?,
            targetType ITypeSymbol?,
            targetSymbol ISymbol?,
            out bridged GExpression?
        ) bool {
            bridged = nil
            if expression == nil || translated == nil || this.IsWithinExpressionTreeLambda(expression) {
                return false
            }
            let unwrapped = UnwrapParenthesesAndSuppressions(expression)
            if unwrapped == nil ||
                (
                    unwrapped is LiteralExpressionSyntax lit &&
                        (
                            lit.IsKind(SyntaxKind.NullLiteralExpression) ||
                                lit.IsKind(SyntaxKind.DefaultLiteralExpression)
                        )
                ) {
                return false
            }
            let immutableArrayDef = this
                .context
                .Compilation
                .GetTypeByMetadataName("System.Collections.Immutable.ImmutableArray`1")
            if immutableArrayDef == nil {
                return false
            }
            if translated is InvocationExpression translatedInv &&
                this.context.SemanticModel.GetOperation(unwrapped) is IInvocationOperation invOp &&
                TranslationContext.GetRawCSharpReturnType(
                    invOp.TargetMethod.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is INamedTypeSymbol openRet &&
                SymbolEqualityComparer.Default.Equals(openRet.OriginalDefinition, immutableArrayDef) &&
                openRet.TypeArguments.Length == 1 &&
                openRet.TypeArguments[0] is ITypeParameterSymbol retTp {
                var emittedElementIsNullable = false
                if retTp.TypeParameterKind == TypeParameterKind.Method {
                    emittedElementIsNullable = retTp.Ordinal < translatedInv.TypeArguments.Count &&
                        translatedInv.TypeArguments[retTp.Ordinal].IsNullable
                } else {
                    var currentSymbol INamedTypeSymbol? = invOp.TargetMethod.ContainingType
                    var currentRef GTypeReference? = if translatedInv.Target is MemberAccessExpression{
                        Target: TypeExpression{Type: {} recvType}
                    } {
                        recvType
                    } else {
                        nil
                    }
                    var matchedRef NamedTypeReference? = nil
                    while currentSymbol != nil && currentRef is NamedTypeReference namedRef {
                        if SymbolEqualityComparer.Default.Equals(
                            currentSymbol.OriginalDefinition,
                            retTp.DeclaringType
                        ) {
                            matchedRef = namedRef
                            break
                        }
                        currentSymbol = currentSymbol.ContainingType
                        currentRef = namedRef.ContainingType
                    }
                    emittedElementIsNullable = matchedRef != nil &&
                        retTp.Ordinal < matchedRef.TypeArguments.Count &&
                        matchedRef.TypeArguments[retTp.Ordinal].IsNullable
                }
                if emittedElementIsNullable {
                    return false
                }
            }
            if this.context.GetRawCSharpExpressionType(
                expression,
                RawRoslynTypeReason.PrePassAnalysis
            ) is not INamedTypeSymbol sourceNamed ||
                !SymbolEqualityComparer.Default.Equals(sourceNamed.OriginalDefinition, immutableArrayDef) ||
                sourceNamed.TypeArguments.Length != 1 {
                return false
            }
            let sourceElement = sourceNamed.TypeArguments[0]
            if !sourceElement.IsReferenceType ||
                sourceElement.TypeKind == TypeKind.Error ||
                NullabilityImportAdapter.IsDeclaredNullable(sourceElement) ||
                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(sourceElement) ||
                this.ObliviousValuePositions(expression)?.Nullable.Contains("0") == true ||
                this.ImmutableArrayExpressionAlreadyEmitsNullableElement(unwrapped) {
                return false
            }
            if targetType is not INamedTypeSymbol targetNamed ||
                !SymbolEqualityComparer.Default.Equals(targetNamed.OriginalDefinition, immutableArrayDef) ||
                targetNamed.TypeArguments.Length != 1 {
                return false
            }
            let targetElement = targetNamed.TypeArguments[0]
            if !targetElement.IsReferenceType || targetElement.TypeKind == TypeKind.Error {
                return false
            }
            let targetElementIsNullable = NullabilityImportAdapter.IsDeclaredNullable(targetElement) ||
                (
                    targetSymbol != nil &&
                        this.TryResolveTargetSlotPositionPrefix(
                            expression,
                            targetSymbol,
                            targetNamed,
                            out var slotPrefix
                        ) &&
                        this.ObliviousContainerPositions(targetSymbol)?.Contains(JoinPosition(slotPrefix, "0")) == true
                ) ||
                (
                    expression.Parent is ArgumentSyntax arg &&
                        arg.Parent?.Parent is ExpressionSyntax call &&
                        targetSymbol is IParameterSymbol param &&
                        this
                            .CallSlotPositions(
                                call,
                                TranslationContext.GetRawCSharpParameterType(
                                    param.OriginalDefinition,
                                    RawRoslynTypeReason.PrePassAnalysis
                                )
                            )
                            ?.Nullable
                            .Contains("0") == true
                )
            if !targetElementIsNullable {
                return false
            }
            if !SymbolEqualityComparer.Default.Equals(sourceElement, targetElement) &&
                !this.context.Compilation.ClassifyConversion(sourceElement, targetElement).IsImplicit {
                return false
            }
            let nullableImmutableArray = immutableArrayDef.Construct(
                NullabilityImportAdapter.WithDeclaredNullable(targetElement)
            )
            let castUpReceiver = this.StaticQualifierReceiver(nullableImmutableArray, expression.GetLocation())
            let sourceElementRef = this.typeMapper.Map(sourceElement, this.context, expression.GetLocation())
            if sourceElementRef == nil {
                return false
            }
            bridged = InvocationExpression(
                MemberAccessExpression(castUpReceiver, "CastUp"),
                []GExpression{translated},
                []GTypeReference{sourceElementRef}
            )
            return true
        }

        // An oblivious `Select(x => cond ? null : x.Name).ToImmutableArray()`
        // already infers `ImmutableArray[T?]` in emitted G# (and an omitted-type-clause
        // `let` initialized from it inherits that `ImmutableArray[T?]`). Wrapping it in
        // `ImmutableArray[T?].CastUp[T](...)` fails with GS0154.
        private func ImmutableArrayExpressionAlreadyEmitsNullableElement(expression ExpressionSyntax?) bool {
            var current ExpressionSyntax? = Unparenthesize(expression)
            if current is IdentifierNameSyntax &&
                this.context.GetSymbolInfo(current).Symbol is ILocalSymbol local &&
                !this.state.EmittedLocalTypeClauses.Contains(local) &&
                !this.IsLocalReassigned(local) &&
                local
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is VariableDeclaratorSyntax{Initializer: {Value: {} initValue}} {
                current = Unparenthesize(initValue)
            }
            if current is not InvocationExpressionSyntax toImmutableInv ||
                this.context.GetSymbolInfo(toImmutableInv).Symbol is not IMethodSymbol toImmutableSym {
                return false
            }
            let toImmutableOrig = toImmutableSym.ReducedFrom ?? toImmutableSym
            if toImmutableOrig.Name != "ToImmutableArray" ||
                toImmutableOrig.ContainingType?.ToDisplayString() != "System.Collections.Immutable.ImmutableArray" {
                return false
            }
            let sourceSeq ExpressionSyntax? = if toImmutableSym.ReducedFrom != nil &&
                toImmutableInv.Expression is MemberAccessExpressionSyntax memberAccess {
                Unparenthesize(memberAccess.Expression)
            } else if toImmutableInv.ArgumentList.Arguments.Count == 1 {
                Unparenthesize(toImmutableInv.ArgumentList.Arguments[0].Expression)
            } else {
                default(ExpressionSyntax?)
            }
            if sourceSeq is not InvocationExpressionSyntax selectInv ||
                this.context.GetSymbolInfo(selectInv).Symbol is not IMethodSymbol selectSym {
                return false
            }
            let selectOrig = selectSym.ReducedFrom ?? selectSym
            if selectOrig.Name != "Select" ||
                selectOrig.ContainingType?.ToDisplayString() is not(
                    "System.Linq.Enumerable" or "System.Linq.ImmutableArrayExtensions"
                ) {
                return false
            }
            var selectorArgExpr ExpressionSyntax? = nil
            let selectorOrdinal = if selectSym.ReducedFrom != nil {
                0
            } else {
                1
            }
            let selectorParamName = if selectorOrdinal < selectSym.Parameters.Length {
                selectSym.Parameters[selectorOrdinal].Name
            } else {
                "selector"
            }
            for arg in selectInv.ArgumentList.Arguments {
                if arg.NameColon?.Name.Identifier.ValueText == selectorParamName {
                    selectorArgExpr = Unparenthesize(arg.Expression)
                    break
                }
            }
            if selectorArgExpr == nil &&
                selectInv.ArgumentList.Arguments.Count > selectorOrdinal &&
                selectInv.ArgumentList.Arguments[selectorOrdinal].NameColon == nil {
                selectorArgExpr = Unparenthesize(selectInv.ArgumentList.Arguments[selectorOrdinal].Expression)
            }
            if selectorArgExpr is not AnonymousFunctionExpressionSyntax selectorLambda {
                return false
            }
            if selectorLambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword) {
                return false
            }
            for resultExpr in GetLambdaResultExpressions(selectorLambda) {
                if ExpressionHasSyntacticNullArm(resultExpr) {
                    return true
                }
            }
            return false
        }

        private func ExpressionHasSyntacticNullArm(expression ExpressionSyntax?) bool {
            let unwrapped = Unparenthesize(expression)
            if unwrapped == nil {
                return false
            }
            if this.UserDefinedConversionOperator(expression, this.context.SemanticModel) != nil ||
                this.context.SemanticModel.GetConversion(expression).IsUserDefined ||
                this.UserDefinedConversionOperator(unwrapped, this.context.SemanticModel) != nil ||
                this.context.SemanticModel.GetConversion(unwrapped).IsUserDefined {
                return false
            }
            if unwrapped.IsKind(SyntaxKind.NullLiteralExpression) {
                return true
            }
            // Typed `default(string)` emits G# `default(string)` (non-null `string`),
            // and `default(int?)` is a `Nullable<int>` value type (retaining non-null
            // `object` when selected into `object`), so only an explicitly nullable
            // reference-type `default(T?)` or nullable-targeted bare `default` yields
            // `ImmutableArray[T?]` without needing `CastUp`.
            if unwrapped is DefaultExpressionSyntax defaultExpr {
                let defaultType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                    defaultExpr,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                return defaultExpr.Type is NullableTypeSyntax && defaultType?.IsReferenceType == true
            }
            if unwrapped.IsKind(SyntaxKind.DefaultLiteralExpression) {
                let convertedType ITypeSymbol? = this.context.GetRawCSharpConvertedType(
                    unwrapped,
                    RawRoslynTypeReason.PrePassAnalysis
                )
                return convertedType != nil &&
                    convertedType.IsReferenceType &&
                    NullabilityImportAdapter.IsDeclaredNullable(convertedType)
            }
            if unwrapped is ConditionalExpressionSyntax cond {
                return this.ExpressionHasSyntacticNullArm(cond.WhenTrue) ||
                    this.ExpressionHasSyntacticNullArm(cond.WhenFalse)
            }
            if unwrapped is SwitchExpressionSyntax sw {
                for arm in sw.Arms {
                    if this.ExpressionHasSyntacticNullArm(arm.Expression) {
                        return true
                    }
                }
            }
            return false
        }

        /// Zero-copy `Unsafe.As[Target](arg)` bridge when a non-nullable-element 1D
        /// reference array (`[]T`) or 1-arg reference-type container (`List<T>`,
        /// `IList<T>`, `ICollection<T>`, etc., e.g. `Environment.GetCommandLineArgs()`
        /// or `Api.Make()`) is passed by value to a same-run parameter whose emitted
        /// element contract was widened to `...T?`, `[]T?`, or `C[T?]`. Preserves
        /// exact container identity and in-place mutations.
        private func TryBridgePromotedParamsArrayArgument(
            argument ArgumentSyntax,
            targetType ITypeSymbol?,
            targetParameter IParameterSymbol?,
            out bridged GExpression?
        ) bool {
            bridged = nil
            if targetParameter == nil ||
                targetParameter.RefKind != RefKind.None ||
                !argument.RefKindKeyword.IsKind(SyntaxKind.None) ||
                targetType == nil ||
                this.TargetContractIsFrozenInMetadata(targetParameter) ||
                this
                    .context
                    .SemanticModel
                    .GetNullableContext(argument.SpanStart)
                    .HasFlag(NullableContext.AnnotationsEnabled) {
                return false
            }
            let unwrapped = Unparenthesize(argument.Expression)
            if unwrapped == nil || this.IsWithinExpressionTreeLambda(unwrapped) {
                return false
            }
            if this.ObliviousContainerPositions(targetParameter) is {} targetPositions &&
                targetPositions.Any((p string) -> p.StartsWith("0.", StringComparison.Ordinal)) {
                return false
            }
            let unsafeType = this.context.Compilation.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe")
            if unsafeType == nil {
                return false
            }
            let argType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                unwrapped,
                RawRoslynTypeReason.PrePassAnalysis
            )
            let directClrRefConv = this.IsIdentityOrImplicitClrReferenceConversionWithoutUserDefined(
                argument.Expression,
                argType,
                targetType
            )
            let userConvOp IMethodSymbol? = if !directClrRefConv {
                this.GetBridgeableUserDefinedConversionOperator(argument.Expression, targetType)
            } else {
                default(IMethodSymbol?)
            }
            if !directClrRefConv && userConvOp == nil {
                return false
            }
            if userConvOp == nil && IsNullOrDefaultLiteral(unwrapped) {
                return false
            }
            let effectiveSourceType ITypeSymbol? = TranslationContext.GetRawCSharpSymbolType(
                userConvOp,
                RawRoslynTypeReason.PrePassAnalysis
            ) ??
                argType
            if this.SourceProjectedElementAlreadyNullableOrPlatform(
                unwrapped,
                effectiveSourceType,
                targetType,
                userConvOp == nil
            ) {
                return false
            }
            let targetAllowsOuterNil = !this.TargetWillRemainNonNullableReference(
                targetType,
                targetParameter,
                unwrapped
            )
            if targetType is IArrayTypeSymbol{Rank: 1} paramsArray {
                if !paramsArray.ElementType.IsReferenceType ||
                    paramsArray.ElementType.TypeKind == TypeKind.TypeParameter ||
                    paramsArray.ElementType.TypeKind == TypeKind.Error {
                    return false
                }
                let targetPromoted = if targetParameter.IsParams {
                    this.ObliviousParamsElementIsPromoted(targetParameter) ||
                        this.IsParamsElementTaintedUnfrozen(targetParameter) ||
                        this.IsWidenedArrayElementStorage(targetParameter, "0")
                } else {
                    this.IsWidenedArrayElementStorage(targetParameter, "0")
                }
                if !targetPromoted {
                    return false
                }
                if userConvOp == nil &&
                    unwrapped is InvocationExpressionSyntax emptyInv &&
                    this
                        .context
                        .GetSymbolInfo(emptyInv)
                        .Symbol is IMethodSymbol{
                            Name: "Empty",
                            ContainingType: {SpecialType: SpecialType.System_Array}
                        } &&
                    this.SourceAndTargetShareElementType(effectiveSourceType, targetType) {
                    return false
                }
                if effectiveSourceType is not IArrayTypeSymbol{Rank: 1} argArray ||
                    !argArray.ElementType.IsReferenceType {
                    return false
                }
                let mappedElement GTypeReference? = this.typeMapper.Map(
                    NullabilityImportAdapter.WithDeclaredNonNull(paramsArray.ElementType),
                    this.context,
                    argument.GetLocation()
                )
                if mappedElement == nil {
                    return false
                }
                var translated = if userConvOp != nil || targetAllowsOuterNil {
                    this.TranslateExpression(unwrapped)
                } else {
                    this.TranslateReceiverWithNullForgiveness(unwrapped)
                }
                if translated == nil {
                    return false
                }
                if userConvOp != nil {
                    translated = this.ApplyMaterializedUserDefinedConversion(
                        argument.Expression,
                        translated,
                        userConvOp,
                        targetType,
                        targetParameter,
                        targetAllowsOuterNil,
                        argument.GetLocation()
                    )
                    if translated == nil {
                        return false
                    }
                }
                let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, argument.GetLocation())
                let nullableArrayRef GTypeReference = if targetAllowsOuterNil {
                    MakeNullable(ArrayTypeReference(MakeNullable(mappedElement)!!, 1))!!
                } else {
                    ArrayTypeReference(MakeNullable(mappedElement)!!, 1)
                }
                let bridge = InvocationExpression(
                    MemberAccessExpression(unsafeReceiver, "As"),
                    []GExpression{translated},
                    []GTypeReference{nullableArrayRef}
                )
                this.state.SynthesizedUnsafeAsBridges.Add(bridge)
                bridged = bridge
                return true
            }
            if this.IsObliviousCompilation() &&
                targetType is INamedTypeSymbol{IsReferenceType: true, TypeArguments: {Length: 1}} targetNamed &&
                HasSingleFlattenedTypeArgument(targetNamed) &&
                targetNamed.TypeArguments[0].IsReferenceType &&
                targetNamed.TypeArguments[0].TypeKind != TypeKind.TypeParameter &&
                targetNamed.TypeArguments[0].TypeKind != TypeKind.Error &&
                this.ObliviousContainerPositions(targetParameter)?.Contains("0") == true &&
                !(
                    userConvOp == nil &&
                        this.SourceAndTargetShareElementType(effectiveSourceType, targetType) &&
                        unwrapped is CollectionExpressionSyntax or
                        ArrayCreationExpressionSyntax or
                        ImplicitArrayCreationExpressionSyntax
                ) {
                let widenedTargetNamed = targetNamed.OriginalDefinition.Construct(
                    NullabilityImportAdapter.WithDeclaredNullable(targetNamed.TypeArguments[0])
                )
                let mappedTarget GTypeReference? = this.typeMapper.Map(
                    widenedTargetNamed,
                    this.context,
                    argument.GetLocation()
                )
                if mappedTarget == nil {
                    return false
                }
                var translated = if userConvOp != nil || targetAllowsOuterNil {
                    this.TranslateExpression(unwrapped)
                } else {
                    this.TranslateReceiverWithNullForgiveness(unwrapped)
                }
                if translated == nil {
                    return false
                }
                if userConvOp != nil {
                    translated = this.ApplyMaterializedUserDefinedConversion(
                        argument.Expression,
                        translated,
                        userConvOp,
                        targetType,
                        targetParameter,
                        targetAllowsOuterNil,
                        argument.GetLocation()
                    )
                    if translated == nil {
                        return false
                    }
                }
                let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, argument.GetLocation())
                let targetRef GTypeReference = if targetAllowsOuterNil {
                    MakeNullable(mappedTarget)!!
                } else {
                    mappedTarget
                }
                let bridge = InvocationExpression(
                    MemberAccessExpression(unsafeReceiver, "As"),
                    []GExpression{translated},
                    []GTypeReference{targetRef}
                )
                this.state.SynthesizedUnsafeAsBridges.Add(bridge)
                bridged = bridge
                return true
            }
            return false
        }

        /// Issue #6447: zero-copy `Unsafe.As[Target](arg)` bridge when an oblivious
        /// generic reference argument (e.g. `ImmutableDictionary<string, string>`)
        /// is passed to an explicitly nullable-annotated generic reference parameter
        /// (e.g. `ImmutableDictionary<string, string?>?`) whose invariant or
        /// contravariant type arguments differ only in reference-type nullability.
        /// Without the bridge, strict inner nullability (#6265) rejects the intended
        /// overload or silently falls back to a `params object?[]` overload.
        private func TryBridgeAnnotatedGenericReferenceArgument(
            argument ArgumentSyntax,
            targetType ITypeSymbol?,
            targetParameter IParameterSymbol?,
            out bridged GExpression?
        ) bool {
            bridged = nil
            if targetParameter == nil ||
                targetParameter.RefKind != RefKind.None ||
                !argument.RefKindKeyword.IsKind(SyntaxKind.None) ||
                !this.IsObliviousCompilation() ||
                this
                    .context
                    .SemanticModel
                    .GetNullableContext(argument.SpanStart)
                    .HasFlag(NullableContext.AnnotationsEnabled) ||
                targetType is not INamedTypeSymbol{IsReferenceType: true, IsGenericType: true} targetNamed ||
                ContainsTypeParameter(targetNamed) ||
                CSharpToGSharpTranslator.TypeContainsRecognizedManagedReferenceConsumer(
                    targetNamed,
                    this.context.Compilation
                ) {
                return false
            }
            let unwrapped = Unparenthesize(argument.Expression)
            if unwrapped == nil || this.IsWithinExpressionTreeLambda(unwrapped) {
                return false
            }
            let unsafeType = this.context.Compilation.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe")
            if unsafeType == nil {
                return false
            }
            let argType ITypeSymbol? = this.context.GetRawCSharpExpressionType(
                unwrapped,
                RawRoslynTypeReason.PrePassAnalysis
            )
            let directClrRefConv = this.IsIdentityOrImplicitClrReferenceConversionWithoutUserDefined(
                argument.Expression,
                argType,
                targetType
            )
            let userConvOp IMethodSymbol? = if !directClrRefConv {
                this.GetBridgeableUserDefinedConversionOperator(argument.Expression, targetType)
            } else {
                default(IMethodSymbol?)
            }
            if !directClrRefConv && userConvOp == nil {
                return false
            }
            if userConvOp == nil && IsNullOrDefaultLiteral(unwrapped) {
                return false
            }
            let effectiveSourceType ITypeSymbol? = TranslationContext.GetRawCSharpSymbolType(
                userConvOp,
                RawRoslynTypeReason.PrePassAnalysis
            ) ??
                argType
            if effectiveSourceType is not INamedTypeSymbol{IsReferenceType: true} sourceNamed ||
                !this.TryProjectNamedTypeToTargetDefinition(
                    sourceNamed,
                    targetNamed,
                    out var projected,
                    out var openProjected
                ) ||
                projected == nil ||
                projected.TypeArguments.Length != targetNamed.TypeArguments.Length {
                return false
            }
            let srcPositions = if userConvOp == nil {
                this.ObliviousPositionsOf(unwrapped, this.context.SemanticModel, this.ObliviousContainerFlowState())
            } else {
                default(ObliviousPositionSet?)
            }
            var hasMismatch = false
            for var i = 0; i < targetNamed.TypeArguments.Length; i++ {
                let tgtArg = targetNamed.TypeArguments[i]
                let srcArg = projected.TypeArguments[i]
                if tgtArg.TypeKind == TypeKind.Error || srcArg.TypeKind == TypeKind.Error {
                    return false
                }
                if !SymbolEqualityComparer.Default.Equals(srcArg, tgtArg) {
                    continue
                }
                let tp = targetNamed.OriginalDefinition.TypeParameters[i]
                if tp.Variance == VarianceKind.Out {
                    continue
                }
                if tgtArg.IsReferenceType &&
                    NullabilityImportAdapter.IsDeclaredNullable(tgtArg) &&
                    !NullabilityImportAdapter.IsDeclaredNullable(srcArg) {
                    var sourceAlreadyWidened = false
                    if userConvOp == nil &&
                        openProjected != nil &&
                        i < openProjected.TypeArguments.Length &&
                        openProjected.TypeArguments[i] is ITypeParameterSymbol mappedTp {
                        let posIdx = this.FlattenedTypeArgumentIndex(sourceNamed.OriginalDefinition, mappedTp)
                        if posIdx >= 0 {
                            let posKey = posIdx.ToString(CultureInfo.InvariantCulture)
                            if srcPositions != nil &&
                                (srcPositions.Nullable.Contains(posKey) || srcPositions.Platform.Contains(posKey)) {
                                sourceAlreadyWidened = true
                            } else if unwrapped is BaseObjectCreationExpressionSyntax &&
                                this.EffectiveCreationPositions(unwrapped, sourceNamed).Nullable.Contains(posKey) {
                                sourceAlreadyWidened = true
                            }
                        }
                    }
                    if !sourceAlreadyWidened {
                        hasMismatch = true
                        break
                    }
                }
            }
            if !hasMismatch {
                return false
            }
            let mappedTarget GTypeReference? = this.typeMapper.Map(targetNamed, this.context, argument.GetLocation())
            if mappedTarget == nil {
                return false
            }
            let targetAllowsOuterNil = !this.TargetWillRemainNonNullableReference(
                targetType,
                targetParameter,
                unwrapped
            )
            var translated = if userConvOp != nil || targetAllowsOuterNil {
                this.TranslateExpression(unwrapped)
            } else {
                this.TranslateReceiverWithNullForgiveness(unwrapped)
            }
            if translated == nil {
                return false
            }
            if userConvOp != nil {
                translated = this.ApplyMaterializedUserDefinedConversion(
                    argument.Expression,
                    translated,
                    userConvOp,
                    targetType,
                    targetParameter,
                    targetAllowsOuterNil,
                    argument.GetLocation()
                )
                if translated == nil {
                    return false
                }
            }
            let targetRef GTypeReference = if targetAllowsOuterNil {
                MakeNullable(mappedTarget)!!
            } else {
                mappedTarget
            }
            if IsExistingUnsafeAsBridge(UnwrapTranslatedValue(translated), targetRef) {
                bridged = translated
                return true
            }
            let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, argument.GetLocation())
            let bridge = InvocationExpression(
                MemberAccessExpression(unsafeReceiver, "As"),
                []GExpression{translated},
                []GTypeReference{targetRef}
            )
            this.state.SynthesizedUnsafeAsBridges.Add(bridge)
            bridged = bridge
            return true
        }

        /// Zero-copy `Unsafe.As[[]?object?](parameters)` bridge for
        /// `MethodBase.Invoke(..., object?[]? parameters, ...)` when `parameters` is
        /// a non-nullable-element (or derived-element) 1D reference array. Preserves
        /// exact array identity (so alias mutations and `ref`/`out` write-backs are
        /// never overwritten), `nil`, C# evaluation order, and named arguments.
        private func TryBridgeMethodBaseInvokeParametersArgument(
            argument ArgumentSyntax,
            targetType ITypeSymbol?,
            targetParameter IParameterSymbol?,
            out bridged GExpression?
        ) bool {
            bridged = nil
            if targetParameter == nil || targetType == nil {
                return false
            }
            if targetParameter.ContainingSymbol is not IMethodSymbol method {
                return false
            }
            let isMethodBaseInvoke = method.Name == "Invoke" &&
                method.ContainingType?.ToDisplayString() == "System.Reflection.MethodBase" &&
                targetParameter.Name == "parameters"
            let isActivatorCreateInstance = method.Name == "CreateInstance" &&
                method.ContainingType?.ToDisplayString() == "System.Activator" &&
                targetParameter.Name == "args"
            if !isMethodBaseInvoke && !isActivatorCreateInstance {
                return false
            }
            if targetType is not IArrayTypeSymbol targetArray ||
                targetArray.Rank != 1 ||
                targetArray.ElementType.SpecialType != SpecialType.System_Object ||
                !NullabilityImportAdapter.IsElementDeclaredNullable(targetArray) {
                return false
            }
            let unwrapped = UnwrapParenthesesAndSuppressions(argument.Expression)
            if unwrapped == nil || IsNullOrDefaultLiteral(unwrapped) {
                return false
            }
            let sourceType = this.context.GetRawCSharpExpressionType(
                argument.Expression,
                RawRoslynTypeReason.PrePassAnalysis
            )
            if sourceType is not IArrayTypeSymbol sourceArray ||
                sourceArray.Rank != 1 ||
                !sourceArray.ElementType.IsReferenceType ||
                sourceArray.ElementType.TypeKind == TypeKind.Error {
                return false
            }
            let isObjectElement = sourceArray.ElementType.SpecialType == SpecialType.System_Object
            if isObjectElement &&
                (
                    unwrapped is ArrayCreationExpressionSyntax or
                        ImplicitArrayCreationExpressionSyntax or
                        CollectionExpressionSyntax
                ) {
                return false
            }
            if isObjectElement &&
                this.effectiveTypes.GetExpressionType(argument.Expression).ElementAcceptsNilInEmittedGSharp {
                return false
            }
            if this.IsWithinExpressionTreeLambda(argument) {
                this.context.ReportUnsupported(
                    argument,
                    "calling MethodBase.Invoke with a non-nullable-element array inside an expression tree has no exact G# translation."
                )
                return false
            }
            let unsafeType = this.context.Compilation.GetTypeByMetadataName("System.Runtime.CompilerServices.Unsafe")
            if unsafeType == nil {
                this.context.ReportUnsupported(
                    argument,
                    "System.Runtime.CompilerServices.Unsafe is unavailable to bridge parameters array for MethodBase.Invoke."
                )
                return false
            }
            let translated = this.TranslateExpression(unwrapped)
            if translated == nil {
                return false
            }
            let unsafeReceiver = this.StaticQualifierReceiver(unsafeType, argument.GetLocation())
            let nullableObjectRef = MakeNullable(NamedTypeReference("object"))!!
            let nullableArrayRef = ArrayTypeReference(nullableObjectRef, 1){IsNullable = true}
            bridged = InvocationExpression(
                MemberAccessExpression(unsafeReceiver, "As"),
                []GExpression{translated},
                []GTypeReference{nullableArrayRef}
            )
            return true
        }

        /// Lazily bridges an `IEnumerable[E?]` argument (from a promoted source
        /// iterator or oblivious container) flowing into a generic `IEnumerable<T>`
        /// parameter whose type parameter `T` forbids nullable reference arguments
        /// (e.g., `where T : MethodBase`), using `Enumerable.Select(arg, (x) -> x!!)`.
        private func TryBridgeConstrainedNullableEnumerableArgument(
            argument ArgumentSyntax,
            targetType ITypeSymbol?,
            targetParameter IParameterSymbol?,
            out bridged GExpression?
        ) bool {
            bridged = nil
            if targetParameter == nil ||
                this.IsWithinExpressionTreeLambda(argument) ||
                TranslationContext.GetRawCSharpParameterType(
                    targetParameter.OriginalDefinition,
                    RawRoslynTypeReason.PrePassAnalysis
                ) is not INamedTypeSymbol openNamed ||
                openNamed.TypeArguments.Length != 1 ||
                openNamed.OriginalDefinition.ToDisplayString() != "System.Collections.Generic.IEnumerable<T>" ||
                openNamed.TypeArguments[0] is not ITypeParameterSymbol tp ||
                !NullableTypeArgumentViolatesTranslatedConstraints(tp) {
                return false
            }
            let unwrapped = UnwrapParenthesesAndSuppressions(argument.Expression)
            if unwrapped == nil || IsNullOrDefaultLiteral(unwrapped) {
                return false
            }
            if targetType is not INamedTypeSymbol closedNamed || closedNamed.TypeArguments.Length != 1 {
                return false
            }
            let elementType = closedNamed.TypeArguments[0]
            if !elementType.IsReferenceType ||
                elementType.TypeKind == TypeKind.Error ||
                NullabilityImportAdapter.IsDeclaredNullable(elementType) ||
                !CSharpTypeMapper.CanAnnotateNullableReferenceInGSharp(elementType) {
                return false
            }
            let isPromotedIteratorCall = unwrapped is InvocationExpressionSyntax iterInv &&
                this.context.GetSymbolInfo(iterInv).Symbol is IMethodSymbol iterMethod &&
                this.IsPromotedSourceIteratorMethod(iterMethod)
            if !isPromotedIteratorCall &&
                this.ObliviousValuePositions(argument.Expression)?.Nullable.Contains("0") != true {
                return false
            }
            let enumerableType = this.context.Compilation.GetTypeByMetadataName("System.Linq.Enumerable")
            if enumerableType == nil {
                return false
            }
            let translated = this.TranslateExpression(unwrapped)
            let elementRef = this.typeMapper.Map(elementType, this.context, argument.GetLocation())
            if translated == nil || elementRef == nil {
                return false
            }
            let nullableElementRef = MakeNullable(elementRef)!!
            let itemName = this.AllocateScopedSynthesizedLocalName("item", argument.Expression)
            let itemIdent = IdentifierExpression(itemName)
            let selector = LambdaExpression(
                []Parameter{Parameter(itemName, nullableElementRef)},
                expressionBody: this.ReportStoreBridge(
                    argument.Expression,
                    itemIdent,
                    EnsureNonNullAssertion(itemIdent),
                    targetParameter,
                    knownSlotType: elementType,
                    justification: InsertedNullAssertionJustification.TranslatorWidened
                )
            )
            let enumerableReceiver = this.StaticQualifierReceiver(enumerableType, argument.GetLocation())
            let isStaticallyNonNull = this.GSharpExpressionIsStaticallyNonNull(unwrapped, translated)
            if isStaticallyNonNull {
                bridged = InvocationExpression(
                    MemberAccessExpression(enumerableReceiver, "Select"),
                    []GExpression{translated, selector}
                )
                return true
            }
            let seqName = this.AllocateScopedSynthesizedLocalName("seq", argument.Expression)
            let seqIdent = IdentifierExpression(seqName)
            let selectTempCall = InvocationExpression(
                MemberAccessExpression(enumerableReceiver, "Select"),
                []GExpression{seqIdent, selector}
            )
            let mappedTargetType = this.typeMapper.Map(targetType, this.context, argument.GetLocation())
            if mappedTargetType == nil {
                return false
            }
            let defaultEnumerable = DefaultValueExpression(mappedTargetType)
            let guarded = IfExpression(
                BinaryExpression(seqIdent, "==", LiteralExpression.Null()),
                defaultEnumerable,
                selectTempCall
            )
            bridged = BlockExpression(
                []GStatement{LocalDeclarationStatement(BindingKind.Let, seqName, initializer: translated)},
                guarded
            )
            return true
        }

        shared {
            private func FindEnclosingLocalArrayScope(declarator VariableDeclaratorSyntax) SyntaxNode? {
                var current SyntaxNode? = declarator.Parent
                while current != nil {
                    if current is BaseMethodDeclarationSyntax ||
                        current is AccessorDeclarationSyntax ||
                        current is LocalFunctionStatementSyntax ||
                        current is AnonymousFunctionExpressionSyntax ||
                        current is CompilationUnitSyntax {
                        return current
                    }
                    current = current.Parent
                }
                return nil
            }

            private func IsInsideNameOf(node SyntaxNode) bool {
                var current SyntaxNode? = node.Parent
                while current != nil {
                    if current is InvocationExpressionSyntax{
                        Expression: IdentifierNameSyntax{Identifier: {ValueText: "nameof"}}
                    } {
                        return true
                    }
                    if current is StatementSyntax || current is MemberDeclarationSyntax {
                        break
                    }
                    current = current.Parent
                }
                return false
            }

            private func IsSimpleNullComparisonOrPattern(whole ExpressionSyntax) bool {
                if whole.Parent is BinaryExpressionSyntax binary &&
                    (binary.IsKind(SyntaxKind.EqualsExpression) || binary.IsKind(SyntaxKind.NotEqualsExpression)) {
                    let other = if binary.Left == whole {
                        binary.Right
                    } else {
                        binary.Left
                    }
                    return IsNullOrDefaultLiteral(Unparenthesize(other))
                }
                if whole.Parent is IsPatternExpressionSyntax isPattern && isPattern.Expression == whole {
                    return switch isPattern.Pattern {
                        case constant is ConstantPatternSyntax: IsNullOrDefaultLiteral(
                            Unparenthesize(constant.Expression)
                        )
                        case unary is UnaryPatternSyntax when unary.IsKind(SyntaxKind.NotPattern) &&
                            unary.Pattern is ConstantPatternSyntax inner: IsNullOrDefaultLiteral(
                                Unparenthesize(inner.Expression)
                            )
                        default: false
                    }
                }
                return false
            }

            private func IsAllowedPurePrimitiveType(type ITypeSymbol) bool -> switch type.SpecialType {
                case SpecialType.System_SByte,
                SpecialType.System_Byte,
                SpecialType.System_Int16,
                SpecialType.System_UInt16,
                SpecialType.System_Int32,
                SpecialType.System_UInt32,
                SpecialType.System_Int64,
                SpecialType.System_UInt64,
                SpecialType.System_IntPtr,
                SpecialType.System_UIntPtr,
                SpecialType.System_Char,
                SpecialType.System_Boolean,
                SpecialType.System_String: true
                default: false
            }

            private func IsBuiltInIntegralType(type ITypeSymbol) bool -> switch type.SpecialType {
                case SpecialType.System_SByte,
                SpecialType.System_Byte,
                SpecialType.System_Int16,
                SpecialType.System_UInt16,
                SpecialType.System_Int32,
                SpecialType.System_UInt32,
                SpecialType.System_Int64,
                SpecialType.System_UInt64,
                SpecialType.System_IntPtr,
                SpecialType.System_UIntPtr,
                SpecialType.System_Char: true
                default: false
            }

            private func MentionsUnabsorbedTypeParameter(
                openType ITypeSymbol,
                tp ITypeParameterSymbol,
                promotedPos string
            ) bool {
                if openType is ITypeParameterSymbol openTp {
                    if !SymbolEqualityComparer.Default.Equals(openTp, tp) {
                        return false
                    }
                    return !(
                        promotedPos.Length == 0 &&
                            NullabilityImportAdapter.IsDeclaredNullable(openTp) &&
                            CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(openTp)
                    )
                }
                if openType is IArrayTypeSymbol openArray {
                    if promotedPos.Length == 0 &&
                        openArray.ElementType is ITypeParameterSymbol elemTp &&
                        SymbolEqualityComparer.Default.Equals(elemTp, tp) &&
                        (
                            NullabilityImportAdapter.IsElementDeclaredNullable(openArray) ||
                                NullabilityImportAdapter.IsDeclaredNullable(elemTp)
                        ) &&
                        CSharpTypeMapper.CanAnnotateTypeParameterNullableInGSharp(elemTp) {
                        return false
                    }
                    return MentionsUnabsorbedTypeParameter(openArray.ElementType, tp, promotedPos)
                }
                if openType is INamedTypeSymbol openNamed {
                    for arg in FlatTypeArguments(openNamed) {
                        if MentionsUnabsorbedTypeParameter(arg, tp, promotedPos) {
                            return true
                        }
                    }
                    return false
                }
                if openType is IPointerTypeSymbol openPointer {
                    return MentionsUnabsorbedTypeParameter(openPointer.PointedAtType, tp, promotedPos)
                }
                return false
            }

            private func TypeParameterPromotionIsStrictlyCovariantInType(
                openType ITypeSymbol,
                tp ITypeParameterSymbol,
                promotedPos string,
                boundTypeArg ITypeSymbol
            ) bool {
                if openType is ITypeParameterSymbol openTp {
                    if !SymbolEqualityComparer.Default.Equals(openTp, tp) {
                        return true
                    }
                    return if promotedPos.Length == 0 {
                        true
                    } else {
                        PositionIsStrictlyCovariantToRoot(boundTypeArg, promotedPos)
                    }
                }
                if openType is IArrayTypeSymbol openArray {
                    return !MentionsUnabsorbedTypeParameter(openArray, tp, promotedPos)
                }
                if openType is INamedTypeSymbol openNamed {
                    if !MentionsUnabsorbedTypeParameter(openNamed, tp, promotedPos) {
                        return true
                    }
                    if openNamed.IsTupleType {
                        for element in openNamed.TupleElements {
                            if !MentionsUnabsorbedTypeParameter(
                                TranslationContext.GetRawCSharpFieldType(element, RawRoslynTypeReason.PrePassAnalysis),
                                tp,
                                promotedPos
                            ) {
                                continue
                            }
                            if !TypeParameterPromotionIsStrictlyCovariantInType(
                                TranslationContext.GetRawCSharpFieldType(element, RawRoslynTypeReason.PrePassAnalysis),
                                tp,
                                promotedPos,
                                boundTypeArg
                            ) {
                                return false
                            }
                        }
                        return true
                    }
                    if openNamed.TypeKind == TypeKind.Interface || openNamed.TypeKind == TypeKind.Delegate {
                        let formalParams = FlatTypeArguments(openNamed.OriginalDefinition)
                        let formalArgs = FlatTypeArguments(openNamed)
                        let count = Math.Min(formalParams.Count, formalArgs.Count)
                        for var i = 0; i < count; i++ {
                            if !MentionsUnabsorbedTypeParameter(formalArgs[i], tp, promotedPos) {
                                continue
                            }
                            if formalParams[i] is not ITypeParameterSymbol{Variance: VarianceKind.Out} {
                                return false
                            }
                            if !TypeParameterPromotionIsStrictlyCovariantInType(
                                formalArgs[i],
                                tp,
                                promotedPos,
                                boundTypeArg
                            ) {
                                return false
                            }
                        }
                        return true
                    }
                    return false
                }
                return !MentionsUnabsorbedTypeParameter(openType, tp, promotedPos)
            }
        }
    }
}
