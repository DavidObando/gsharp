// <copyright file="ContainerNullabilityCopyCodeFixProvider.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.CodeFixes.BuiltIn

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Threading

/// GS0155 on a container or slice element-nullability covariance mismatch (#4321, #6264):
/// offers an explicit copying adapter that copies elements into a new container instead of
/// aliasing the original storage.
/// @remarks Copying allocates a new container and breaks reference aliasing with the source, so
/// the fix is (cref:Applicability.MaybeIncorrect).
internal class ContainerNullabilityCopyCodeFixProvider : GSharpCodeFixProvider {
    /// The title of the copying-adapter fix.
    const Title string = "Copy elements to match nullable element type (does not alias)"

    private const MaxNestingDepth int32 = 6

    override prop FixableDiagnosticIds ImmutableArray[string] -> ImmutableArray.Create("GS0155")

    override prop Id string -> "GSharp.CodeFixes.ContainerNullabilityCopy"

    // Fixes may insert `import System.Linq` at the same import boundary and allocate new containers.
    override prop SupportsFixAll bool -> false

    override func RegisterCodeFixes(context CodeFixContext) {
        let diagnostic = context.Diagnostic
        let span = diagnostic.Location.Span
        if span.Length == 0 || span.End > context.Tree.Text.Length {
            return
        }
        let node SyntaxNode? = FixSyntax.NodeWithSpan(context.Tree, span)
        if node is not ExpressionSyntax expression {
            return
        }
        if IsByRefOrWritePosition(expression) || FollowsCompoundOperator(expression) {
            return
        }
        let inner = Unparenthesized(expression)
        let model = context.SemanticModel
        let ct = context.CancellationToken
        let sourceType = model.GetTypeInfo(inner, ct).Type
        let targetType = ResolveTargetType(expression, model, ct)
        if sourceType == nil ||
            targetType == nil ||
            IsSpecialUnusableType(sourceType) ||
            IsSpecialUnusableType(targetType) {
            return
        }
        let arguments = diagnostic.MessageArguments
        if arguments.Length >= 2 {
            let formattedSource = SymbolDisplay.FormatTypeWithInnerNullability(sourceType)
            let formattedTarget = SymbolDisplay.FormatTypeWithInnerNullability(targetType)
            if !string.Equals(formattedSource, arguments[0], StringComparison.Ordinal) || !string.Equals(
                formattedTarget,
                arguments[1],
                StringComparison.Ordinal
            ) {
                return
            }
        }
        if sourceType.IsStatedNullable || sourceType.IsValueTypeNullable != targetType.IsValueTypeNullable {
            return
        }
        if Conversion.Classify(sourceType, targetType).IsImplicit {
            return
        }

        let usedNames = CollectUsedIdentifiers(expression, model, expression.Span.Start, ct)
        let hasGenericImport = HasImport(context.Tree, "System", "Collections", "Generic")
        let hasLinqImport = HasImport(context.Tree, "System", "Linq")
        let listName = if hasGenericImport &&
            !IsTypeNameShadowed("List", context.Tree, model, context.Compilation, expression.Span.Start, ct) {
            "List"
        } else {
            "System.Collections.Generic.List"
        }
        let originalText = context.Tree.Text.ToString(expression.Span)
        var needsLinq = false
        if !TryBuildCopyAdapter(
            originalText,
            expression,
            sourceType,
            targetType,
            listName,
            usedNames,
            0,
            ref needsLinq,
            out var replacement
        ) {
            return
        }

        let addLinqImport = needsLinq && !hasLinqImport
        let tree = context.Tree
        let targetExpression = expression
        context.RegisterFix(
            Title,
            "GS0155.ContainerNullabilityCopy",
            Applicability.MaybeIncorrect,
            (editor SyntaxEditor) -> {
                editor.ReplaceNode(targetExpression, replacement)
                if addLinqImport {
                    InsertLinqImport(editor, tree)
                }
            }
        )
    }

    private func TryBuildCopyAdapter(
        exprText string,
        exprNode ExpressionSyntax?,
        sourceType TypeSymbol,
        targetType TypeSymbol,
        listName string,
        usedNames HashSet[string],
        depth int32,
        ref needsLinq bool,
        out replacement string
    ) bool {
        replacement = string.Empty
        if depth > MaxNestingDepth ||
            sourceType.IsStatedNullable ||
            sourceType.IsValueTypeNullable != targetType.IsValueTypeNullable ||
            IsSpecialUnusableType(sourceType) ||
            IsSpecialUnusableType(targetType) {
            return false
        }
        if sourceType.IsValueTypeNullable {
            return false
        }
        let strippedSource = sourceType.StripTopLevelReferenceNullability()
        let strippedTarget = targetType.StripTopLevelReferenceNullability()
        let bareSource = strippedSource.StripToBareShape()
        let bareTarget = strippedTarget.StripToBareShape()

        let srcArgs = strippedSource.GetElementPositions()
        let dstArgs = strippedTarget.GetElementPositions()
        if srcArgs.IsDefaultOrEmpty || dstArgs.IsDefaultOrEmpty || srcArgs.Length != 1 || dstArgs.Length != 1 {
            return false
        }
        let srcElem = srcArgs[0]
        let dstElem = dstArgs[0]
        if IsSpecialUnusableType(srcElem) || IsSpecialUnusableType(dstElem) {
            return false
        }

        let isSourceArray = bareSource is SliceTypeSymbol ||
            bareSource is ArrayTypeSymbol ||
            ConversionMetadataHelpers.IsSzArrayType(bareSource)
        let isTargetSlice = bareTarget is SliceTypeSymbol || ConversionMetadataHelpers.IsSzArrayType(bareTarget)
        let srcDefName = if isSourceArray {
            nil
        } else {
            GetGenericDefinitionFullName(bareSource)
        }
        let dstDefName = if isTargetSlice {
            nil
        } else {
            GetGenericDefinitionFullName(bareTarget)
        }

        let directElementWidening = IsDirectElementWidening(srcElem, dstElem)
        let receiver = if exprNode != nil {
            MemberReceiverOperand(exprText, exprNode)
        } else {
            exprText
        }

        // Target is `[]T`: only accept 1D array/slice sources (`[]S` or `[N]S`).
        if isTargetSlice {
            if !isSourceArray {
                return false
            }
            if !TryBuildElementMapper(
                srcElem,
                dstElem,
                directElementWidening,
                listName,
                usedNames,
                depth,
                ref needsLinq,
                out var lambdaText
            ) {
                return false
            }
            needsLinq = true
            replacement = "${receiver}.Select(${lambdaText}).ToArray()"
            return true
        }

        // Target is `List[T]`: only accept `List[S]`.
        if dstDefName == "System.Collections.Generic.List`1" {
            if srcDefName != "System.Collections.Generic.List`1" {
                return false
            }
            if directElementWidening {
                let dstElemDisplay = FormatElementType(dstElem)
                replacement = "${listName}[${dstElemDisplay}](${exprText})"
                return true
            }
            if !TryBuildElementMapper(
                srcElem,
                dstElem,
                false,
                listName,
                usedNames,
                depth,
                ref needsLinq,
                out var lambdaText
            ) {
                return false
            }
            needsLinq = true
            replacement = "${receiver}.Select(${lambdaText}).ToList()"
            return true
        }

        // Target is `IList[T]` or `ICollection[T]`.
        if dstDefName == "System.Collections.Generic.IList`1" ||
            dstDefName == "System.Collections.Generic.ICollection`1" {
            if isSourceArray {
                if !TryBuildElementMapper(
                    srcElem,
                    dstElem,
                    directElementWidening,
                    listName,
                    usedNames,
                    depth,
                    ref needsLinq,
                    out var lambdaText
                ) {
                    return false
                }
                needsLinq = true
                replacement = "${receiver}.Select(${lambdaText}).ToArray()"
                return true
            }
            if srcDefName == "System.Collections.Generic.List`1" ||
                srcDefName == "System.Collections.Generic.IList`1" ||
                srcDefName == "System.Collections.Generic.ICollection`1" {
                if directElementWidening {
                    let dstElemDisplay = FormatElementType(dstElem)
                    replacement = "${listName}[${dstElemDisplay}](${exprText})"
                    return true
                }
                if !TryBuildElementMapper(
                    srcElem,
                    dstElem,
                    false,
                    listName,
                    usedNames,
                    depth,
                    ref needsLinq,
                    out var lambdaText
                ) {
                    return false
                }
                needsLinq = true
                replacement = "${receiver}.Select(${lambdaText}).ToList()"
                return true
            }
            return false
        }

        // Target is `IEnumerable[T]` (covariant outer view with invariant inner element widening).
        // Materialize eagerly with `.ToArray()` so the copy is detached from the source and
        // yields stable element identity across repeated enumerations.
        if dstDefName == "System.Collections.Generic.IEnumerable`1" {
            if !isSourceArray && !IsSingleElementSequenceDefinition(srcDefName) {
                return false
            }
            if !TryBuildElementMapper(
                srcElem,
                dstElem,
                directElementWidening,
                listName,
                usedNames,
                depth,
                ref needsLinq,
                out var lambdaText
            ) {
                return false
            }
            needsLinq = true
            replacement = "${receiver}.Select(${lambdaText}).ToArray()"
            return true
        }

        // Target is `IReadOnlyList[T]` or `IReadOnlyCollection[T]`.
        if dstDefName == "System.Collections.Generic.IReadOnlyList`1" ||
            dstDefName == "System.Collections.Generic.IReadOnlyCollection`1" {
            if !isSourceArray && !IsReadOnlyCollectionCompatibleSourceDefinition(srcDefName) {
                return false
            }
            if !TryBuildElementMapper(
                srcElem,
                dstElem,
                directElementWidening,
                listName,
                usedNames,
                depth,
                ref needsLinq,
                out var lambdaText
            ) {
                return false
            }
            needsLinq = true
            replacement = "${receiver}.Select(${lambdaText}).ToArray()"
            return true
        }

        return false
    }

    private func TryBuildElementMapper(
        srcElem TypeSymbol,
        dstElem TypeSymbol,
        directElementWidening bool,
        listName string,
        usedNames HashSet[string],
        depth int32,
        ref needsLinq bool,
        out lambdaText string
    ) bool {
        lambdaText = string.Empty
        let paramName = AllocateFreshParameterName(usedNames)
        let srcElemDisplay = FormatElementType(srcElem)
        if directElementWidening {
            let dstElemDisplay = FormatElementType(dstElem)
            lambdaText = "(${paramName} ${srcElemDisplay}) -> cast[${dstElemDisplay}](${paramName})"
            return true
        }
        if !TryBuildCopyAdapter(
            paramName,
            nil,
            srcElem,
            dstElem,
            listName,
            usedNames,
            depth + 1,
            ref needsLinq,
            out var innerCopy
        ) {
            return false
        }
        lambdaText = "(${paramName} ${srcElemDisplay}) -> ${innerCopy}"
        return true
    }

    // Direct reference-nullability widening on a single element (`T` -> `T?`) with no inner
    // nullability changes and no value-type `Nullable<V>` change.
    private func IsDirectElementWidening(srcElem TypeSymbol, dstElem TypeSymbol) bool {
        if srcElem.IsValueTypeNullable || dstElem.IsValueTypeNullable {
            return false
        }
        if srcElem.ReferenceNullability != ReferenceNullabilityKind.NotNull ||
            dstElem.ReferenceNullability != ReferenceNullabilityKind.Nullable {
            return false
        }
        if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(srcElem, dstElem) {
            return false
        }
        if !Conversion.Classify(srcElem, dstElem).IsImplicit {
            return false
        }
        return !HasAnyInnerNullabilityDifference(srcElem, dstElem)
    }

    private func HasAnyInnerNullabilityDifference(source TypeSymbol, target TypeSymbol) bool {
        let srcChildren = source.GetElementPositions()
        let dstChildren = target.GetElementPositions()
        if srcChildren.IsDefaultOrEmpty != dstChildren.IsDefaultOrEmpty {
            return true
        }
        if srcChildren.IsDefaultOrEmpty {
            return false
        }
        if srcChildren.Length != dstChildren.Length {
            return true
        }
        for var i = 0; i < srcChildren.Length; i++ {
            if srcChildren[i].IsValueTypeNullable != dstChildren[i].IsValueTypeNullable ||
                srcChildren[i].ReferenceNullability != dstChildren[i].ReferenceNullability ||
                HasAnyInnerNullabilityDifference(srcChildren[i], dstChildren[i]) {
                return true
            }
        }
        return false
    }

    private func IsSingleElementSequenceDefinition(fullName string?) bool -> switch fullName {
        case "System.Collections.Generic.List`1",
        "System.Collections.Generic.IList`1",
        "System.Collections.Generic.ICollection`1",
        "System.Collections.Generic.IReadOnlyList`1",
        "System.Collections.Generic.IReadOnlyCollection`1",
        "System.Collections.Generic.IEnumerable`1",
        "System.Collections.Generic.HashSet`1",
        "System.Collections.Generic.ISet`1",
        "System.Collections.Generic.IReadOnlySet`1",
        "System.Collections.Generic.Queue`1",
        "System.Collections.Generic.Stack`1",
        "System.Collections.Generic.LinkedList`1",
        "System.Collections.Generic.SortedSet`1": true
        default: false
    }

    private func IsReadOnlyCollectionCompatibleSourceDefinition(fullName string?) bool -> switch fullName {
        case "System.Collections.Generic.List`1",
        "System.Collections.Generic.IList`1",
        "System.Collections.Generic.ICollection`1",
        "System.Collections.Generic.IReadOnlyList`1",
        "System.Collections.Generic.IReadOnlyCollection`1",
        "System.Collections.Generic.HashSet`1",
        "System.Collections.Generic.ISet`1",
        "System.Collections.Generic.IReadOnlySet`1",
        "System.Collections.Generic.Queue`1",
        "System.Collections.Generic.Stack`1",
        "System.Collections.Generic.LinkedList`1",
        "System.Collections.Generic.SortedSet`1": true
        default: false
    }

    private func FormatElementType(type TypeSymbol) string ->
    EscapeTypeDisplayForSource(SymbolDisplay.FormatTypeWithInnerNullability(type))

    // Escapes G# reserved keyword identifiers (such as `class $defer`) inside a rendered
    // type string so the emitted lambda parameter and `cast[T]` type clauses parse cleanly.
    private func EscapeTypeDisplayForSource(formatted string) string {
        let sb = System.Text.StringBuilder(formatted.Length + 8)
        var i = 0
        while i < formatted.Length {
            let ch = formatted[i]
            if char.IsLetter(ch) || ch == '_' {
                let alreadyEscaped = i > 0 && formatted[i - 1] == '$'
                let start = i
                i++
                while i < formatted.Length && (char.IsLetterOrDigit(formatted[i]) || formatted[i] == '_') {
                    i++
                }
                let ident = formatted.Substring(start, i - start)
                let nextChar = if i < formatted.Length {
                    formatted[i]
                } else {
                    '\0'
                }
                let isTypeSyntaxKeyword = (ident == "map" && nextChar == '[') ||
                    (ident == "sequence" && nextChar == '[') ||
                    (ident == "asyncsequence" && nextChar == '[') ||
                    (ident == "func" && (nextChar == '(' || nextChar == '*')) ||
                    (ident == "chan" && (nextChar == ' ' || nextChar == '<'))
                if !alreadyEscaped && !isTypeSyntaxKeyword && SyntaxFacts.IsReservedIdentifier(ident) {
                    sb.Append('$')
                }
                sb.Append(ident)
            } else {
                sb.Append(ch)
                i++
            }
        }
        return sb.ToString()
    }

    private func GetGenericDefinitionFullName(bareType TypeSymbol) string? ->
    if MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(bareType, out var fullName) {
        fullName
    } else {
        nil
    }

    private func IsSpecialUnusableType(type TypeSymbol) bool -> object.ReferenceEquals(type, TypeSymbol.Error) ||
        object.ReferenceEquals(type, TypeSymbol.Null) || object.ReferenceEquals(type, TypeSymbol.Void) ||
        object.ReferenceEquals(type, TypeSymbol.Never)

    private func ResolveTargetType(expression ExpressionSyntax, model SemanticModel, ct CancellationToken) TypeSymbol? {
        if model.GetExpectedType(expression.Span.Start, ct) is {} expected {
            return expected
        }
        var current SyntaxNode = expression
        while current.Parent is ParenthesizedExpressionSyntax paren {
            current = paren
        }
        switch current.Parent {
            case fieldDecl is FieldDeclarationSyntax when object.ReferenceEquals(fieldDecl.Initializer, current) {
                return if model.GetDeclaredSymbol(fieldDecl, ct) is FieldSymbol field {
                    field.Type
                } else {
                    nil
                }
            }
            case memberAssign is MemberFieldAssignmentExpressionSyntax when object.ReferenceEquals(
                memberAssign.Value,
                current
            ) {
                return switch model.GetSymbolInfo(memberAssign, ct).Symbol {
                    case f is FieldSymbol: f.Type
                    case p is PropertySymbol: p.Type
                    default: default(TypeSymbol?)
                }
            }
            case cond is ConditionalExpressionSyntax when object.ReferenceEquals(cond.WhenTrue, current) ||
                object.ReferenceEquals(cond.WhenFalse, current) {
                return ResolveTargetType(cond, model, ct)
            }
        }
        return nil
    }

    private func Unparenthesized(node ExpressionSyntax) ExpressionSyntax {
        var current = node
        while current is ParenthesizedExpressionSyntax parenthesized {
            current = parenthesized.Expression
        }
        return current
    }

    private func MemberReceiverOperand(text string, node ExpressionSyntax) string -> switch node {
        case NameExpressionSyntax: text
        case AccessorExpressionSyntax: text
        case CallExpressionSyntax: text
        case IndexExpressionSyntax: text
        case ParenthesizedExpressionSyntax: text
        default: "(${text})"
    }

    private func IsByRefOrWritePosition(node ExpressionSyntax) bool {
        if node is RefArgumentExpressionSyntax || node is ConditionalRefArgumentExpressionSyntax {
            return true
        }
        var current SyntaxNode = node
        while current.Parent is ParenthesizedExpressionSyntax paren {
            current = paren
        }
        return switch current.Parent {
            case RefArgumentExpressionSyntax: true
            case ConditionalRefArgumentExpressionSyntax: true
            case unary is UnaryExpressionSyntax: unary.OperatorToken.Kind == SyntaxKind.AmpersandToken
            case varDecl is VariableDeclarationSyntax: varDecl.HasRefKindModifier && object.ReferenceEquals(
                varDecl.Initializer,
                current
            )
            case ret is ReturnStatementSyntax: (ret.IsRefReturn || IsEnclosingCallableRefReturn(ret)) &&
                object.ReferenceEquals(ret.Expression, current)
            case fixedStmt is FixedStatementSyntax: object.ReferenceEquals(fixedStmt.PinnedSource, current)
            case member is MemberFieldAssignmentExpressionSyntax: object.ReferenceEquals(member.Receiver, current)
            case index is MemberIndexAssignmentExpressionSyntax: object.ReferenceEquals(index.Target, current)
            case compoundIndex is CompoundIndexAssignmentExpressionSyntax: object.ReferenceEquals(
                compoundIndex.Target,
                current
            )
            case coalescing is NullCoalescingAssignmentExpressionSyntax: object.ReferenceEquals(
                coalescing.Target,
                current
            )
            case indirect is IndirectAssignmentExpressionSyntax: object.ReferenceEquals(indirect.Target, current)
            case indirectCompound is IndirectCompoundAssignmentExpressionSyntax: object.ReferenceEquals(
                indirectCompound.Target,
                current
            )
            case multi is MultiAssignmentStatementSyntax: multi.Targets.Any(
                (t ExpressionSyntax) -> object.ReferenceEquals(t, current)
            )
            default: false
        }
    }

    private func IsEnclosingCallableRefReturn(node SyntaxNode) bool {
        var current SyntaxNode? = node.Parent
        while current != nil {
            switch current {
                case fn is FunctionDeclarationSyntax {
                    return fn.IsRefReturn
                }
                case fnLit is FunctionLiteralExpressionSyntax {
                    return fnLit.IsRefReturn
                }
                case propDecl is PropertyDeclarationSyntax {
                    return propDecl.IsRefReturn
                }
            }
            current = current.Parent
        }
        return false
    }

    private func FollowsCompoundOperator(node SyntaxNode) bool {
        let parent SyntaxNode? = node.Parent
        if parent == nil {
            return false
        }
        var previous SyntaxToken? = nil
        for child in parent.GetChildren() {
            if object.ReferenceEquals(child, node) {
                break
            }
            if child is SyntaxToken token && token.Span.Length > 0 {
                previous = token
            } else {
                previous = nil
            }
        }
        return previous != nil && SyntaxFacts.TryGetCompoundAssignmentBaseOperator(previous.Kind, out _)
    }

    private func CollectUsedIdentifiers(
        expression ExpressionSyntax,
        model SemanticModel,
        position int32,
        ct CancellationToken
    ) HashSet[string] {
        let used = HashSet[string](StringComparer.Ordinal)
        for token in expression.DescendantTokens() {
            if token.Kind == SyntaxKind.IdentifierToken && !string.IsNullOrEmpty(token.ValueText) {
                used.Add(token.ValueText)
            }
        }
        for candidate in[]string{"item", "item1", "item2", "item3", "item4", "item5", "item6"} {
            if !model.LookupSymbols(position, candidate, ct).IsEmpty {
                used.Add(candidate)
            }
        }
        return used
    }

    private func AllocateFreshParameterName(usedNames HashSet[string]) string {
        if usedNames.Add("item") {
            return "item"
        }
        var suffix = 1
        while true {
            let candidate = "item${suffix}"
            if usedNames.Add(candidate) {
                return candidate
            }
            suffix++
        }
    }

    private func HasImport(tree SyntaxTree, segments ...string) bool {
        for importNode in tree.Root.DescendantNodesAndSelf().OfType[ImportSyntax]() {
            if importNode.AliasIdentifier != nil {
                continue
            }
            let ids = importNode.Identifiers
            if ids.Length != segments.Length {
                continue
            }
            var matched = true
            for var i = 0; i < segments.Length; i++ {
                if ids[i].ValueText != segments[i] {
                    matched = false
                    break
                }
            }
            if matched {
                return true
            }
        }
        return false
    }

    private func InsertLinqImport(editor SyntaxEditor, tree SyntaxTree) {
        let newline = if tree.Text.ToString().Contains("\r\n", StringComparison.Ordinal) {
            "\r\n"
        } else {
            "\n"
        }
        var lastImport ImportSyntax? = nil
        var packageDecl PackageSyntax? = nil
        for member in tree.Root.Members {
            if member is ImportSyntax imp {
                lastImport = imp
            } else if member is PackageSyntax pkg && packageDecl == nil {
                packageDecl = pkg
            }
        }
        if lastImport != nil {
            editor.InsertAfter(lastImport, "${newline}import System.Linq")
            return
        }
        if packageDecl != nil {
            editor.InsertAfter(packageDecl, "${newline}${newline}import System.Linq")
            return
        }
        if tree.Root.Members.Length > 0 {
            editor.InsertBefore(tree.Root.Members[0], "import System.Linq${newline}${newline}")
        }
    }

    private func IsTypeNameShadowed(
        typeName string,
        tree SyntaxTree,
        model SemanticModel,
        compilation GSharp.Core.CodeAnalysis.Compilation.Compilation,
        position int32,
        ct CancellationToken
    ) bool {
        if !model.LookupSymbols(position, typeName, ct).IsEmpty {
            return true
        }
        let program = compilation.BoundProgram
        for s in program.Structs {
            if s.Name == typeName {
                return true
            }
        }
        for i in program.Interfaces {
            if i.Name == typeName {
                return true
            }
        }
        for e in program.Enums {
            if e.Name == typeName {
                return true
            }
        }
        for d in program.Delegates {
            if d.Name == typeName {
                return true
            }
        }
        for node in tree.Root.DescendantNodesAndSelf() {
            switch node {
                case importNode is ImportSyntax when importNode.AliasIdentifier?.ValueText == typeName {
                    return true
                }
                case aliasDecl is TypeAliasDeclarationSyntax when aliasDecl.Identifier.ValueText == typeName {
                    return true
                }
                case typeParam is TypeParameterSyntax when typeParam.Identifier.ValueText == typeName {
                    return true
                }
            }
        }
        return false
    }
}
