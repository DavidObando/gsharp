// <copyright file="NullabilityCodeFixProviders.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.CodeFixes.BuiltIn

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.CodeFixes
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection

/// GS0158 on a member of a nullable receiver: `.` → `?.` (ADR-0099, moved to Core by ADR-0227 D7).
/// @remarks The semantic model must give the receiver a nullable type. Where it has no answer (an
/// argument the binder never bound, such as a function literal argument of a failed call), the receiver must look nullable from the
/// syntax: a `?.` chain, a `nil` literal, or a name whose declared type clause ends with `?`. The
/// fix changes the result type, so it is
/// (cref:Applicability.MaybeIncorrect).
internal class NullConditionalAccessCodeFixProvider : GSharpCodeFixProvider {
    /// The title of the fix.
    const Title string = "Use null-conditional access '?.'"

    override prop FixableDiagnosticIds ImmutableArray[string] -> ImmutableArray.Create("GS0158")

    override prop Id string -> "GSharp.CodeFixes.NullConditionalAccess"

    override func RegisterCodeFixes(context CodeFixContext) {
        let accessor AccessorExpressionSyntax? = FindAccessorAtRightPart(
            context.Tree.Root,
            context.Diagnostic.Location.Span
        )
        if accessor == nil || accessor.IsNullConditional || !FixSyntax.IsReal(accessor.DotToken) {
            return
        }
        // GS0158 also reports a member that does not exist; `?.` fixes only a member of a receiver
        // that may be nil.
        let message = if context.Diagnostic.MessageArguments.IsEmpty {
            context.Diagnostic.Message
        } else {
            context.Diagnostic.MessageArguments[0]
        }
        if !message.Contains("may be nil", StringComparison.Ordinal) {
            return
        }
        // `?.` reads a member. An assignment target (`c.N += 1`, `c.Child.N += 1`, `c.N ??= 1`) is
        // a write, where `?.` is not valid.
        if IsAssignmentTarget(accessor) {
            return
        }
        // The receiver's type decides (#6127, #6149, #6150). The model has no answer in an argument
        // the binder never bound (a function literal argument of a failed call); there the syntax decides.
        let model = context.SemanticModel
        let receiverType = model.GetReceiverTypeInfo(accessor.LeftPart, context.CancellationToken).Type ??
            model.GetTypeInfo(accessor.LeftPart, context.CancellationToken).Type
        let nullable = if receiverType != nil {
            receiverType.IsStatedNullable
        } else {
            NullabilitySyntax.ReceiverLooksNullable(context.Tree, accessor.LeftPart)
        }
        if !nullable {
            return
        }
        let dot = accessor.DotToken
        context.RegisterFix(
            Title,
            "GS0158.NullConditionalAccess",
            Applicability.MaybeIncorrect,
            (editor SyntaxEditor) -> editor.ReplaceToken(dot, "?.")
        )
    }

    // Whether the access, or a chain, parentheses or indexing around it, is written: the target of a
    // compound or null-coalescing assignment, the receiver of a member write (`c.Child.N = 1`), or
    // the indexed target of an index write (`c.Items[0] = 1`), or a target of a multi-assignment
    // (`c.N, x = 1, 2`), and the storage of an indirect write (`*c.P = 1`). A right-hand value and an index
    // argument are reads.
    private func IsAssignmentTarget(accessor AccessorExpressionSyntax) bool {
        var current SyntaxNode = accessor
        while true {
            let parent = current.Parent
            // A chain that contains the access, on either side, writes through it when the chain is
            // written (`c.Tag.N += 1` however the chain nests).
            if parent is AccessorExpressionSyntax outer {
                current = outer
            } else if parent is ParenthesizedExpressionSyntax {
                current = parent
            } else if parent is IndexExpressionSyntax indexed && object.ReferenceEquals(indexed.Target, current) {
                current = indexed
            } else if parent is UnaryExpressionSyntax dereference &&
                dereference.OperatorToken.Kind == SyntaxKind.StarToken {
                current = dereference
            } else {
                break
            }
        }
        return switch current.Parent {
            case compound is EventSubscriptionExpressionSyntax: object.ReferenceEquals(compound.LeftHandSide, current)
            case coalescing is NullCoalescingAssignmentExpressionSyntax: object.ReferenceEquals(
                coalescing.Target,
                current
            )
            case member is MemberFieldAssignmentExpressionSyntax: object.ReferenceEquals(member.Receiver, current)
            case index is MemberIndexAssignmentExpressionSyntax: object.ReferenceEquals(index.Target, current)
            case compoundIndex is CompoundIndexAssignmentExpressionSyntax: object.ReferenceEquals(
                compoundIndex.Target,
                current
            )
            case indirect is IndirectAssignmentExpressionSyntax: object.ReferenceEquals(indirect.Target, current)
            case indirectCompound is IndirectCompoundAssignmentExpressionSyntax: object.ReferenceEquals(
                indirectCompound.Target,
                current
            )
            case multi is MultiAssignmentStatementSyntax: multi.Targets.Any(
                (target ExpressionSyntax) -> object.ReferenceEquals(target, current)
            )
            default: false
        }
    }

    // The smallest accessor whose right part covers the span. GS0158 is reported at the member name.
    private func FindAccessorAtRightPart(root SyntaxNode, span TextSpan) AccessorExpressionSyntax? {
        var best AccessorExpressionSyntax? = nil
        for accessor in root.DescendantNodesAndSelf().OfType[AccessorExpressionSyntax]() {
            let right = accessor.RightPart.Span
            if !(right.Start <= span.Start && span.End <= right.End) {
                continue
            }
            if best == nil || accessor.Span.Length < best.Span.Length {
                best = accessor
            }
        }
        return best
    }
}

/// GS0154, GS0155, GS0156, GS0274 on a nullable value in a non-nullable position:
/// `expr` → `(expr ?? default)` and `expr` → `(expr!!)` (ADR-0099, moved to Core by ADR-0227 D7).
/// @remarks Both fixes are (cref:Applicability.MaybeIncorrect): the default can be the wrong value,
/// and `!!` throws at run time when the value is nil. The literal `nil` (GS0274) gets no fix.
internal class NullableValueCodeFixProvider : GSharpCodeFixProvider {
    /// The title of the null-assertion fix.
    const NullAssertionTitle string = "Assert non-nil with '!!'"

    override prop FixableDiagnosticIds ImmutableArray[string] -> ImmutableArray.Create(
        "GS0154",
        "GS0155",
        "GS0156",
        "GS0274"
    )

    override prop Id string -> "GSharp.CodeFixes.NullableValue"

    override func RegisterCodeFixes(context CodeFixContext) {
        let diagnostic = context.Diagnostic
        if !TryGetNullableConversionTypes(diagnostic, out var sourceType, out var targetType) {
            return
        }
        let span = diagnostic.Location.Span
        if span.Length == 0 || span.End > context.Tree.Text.Length {
            return
        }
        let node SyntaxNode? = FixSyntax.NodeWithSpan(context.Tree, span)
        if node == nil {
            return
        }
        let original = context.Tree.Text.ToString(span)
        if string.Equals(original.Trim(), "nil", StringComparison.Ordinal) {
            return
        }
        let elvisDefault = SuggestDefaultLiteral(targetType)
        let target = node
        context.RegisterFix(
            "Provide default with '?? ${elvisDefault}'",
            "GS0154.NullCoalescingDefault",
            Applicability.MaybeIncorrect,
            (editor SyntaxEditor) -> editor.ReplaceNode(
                target,
                "(${Operand(editor.OriginalText(target), target)} ?? ${elvisDefault})"
            )
        )
        context.RegisterFix(
            NullAssertionTitle,
            "GS0154.NullAssertion",
            Applicability.MaybeIncorrect,
            (editor SyntaxEditor) -> editor.ReplaceNode(target, "(${Operand(editor.OriginalText(target), target)}!!)")
        )
    }

    // `!!` binds tighter than a binary operator (`a + b!!` asserts only `b`), and `??` binds tighter
    // than an assignment (`x = y ?? 0` defaults `y`), so a compound expression is parenthesized first.
    private func Operand(text string, node SyntaxNode) string -> switch node {
        case n is NameExpressionSyntax: text
        case a is AccessorExpressionSyntax: text
        case c is CallExpressionSyntax: text
        case l is LiteralExpressionSyntax: text
        case p is ParenthesizedExpressionSyntax: text
        default: "(${text})"
    }

    // Reads the nullable source type and the target type from the message arguments, or from the
    // quoted names of the message when the arguments are not recorded.
    private func TryGetNullableConversionTypes(
        diagnostic Diagnostic,
        out sourceType string,
        out targetType string
    ) bool {
        sourceType = string.Empty
        targetType = string.Empty
        let arguments = if diagnostic.MessageArguments.IsEmpty {
            QuotedNames(diagnostic.Message)
        } else {
            diagnostic.MessageArguments.ToList()
        }
        switch diagnostic.Id {
            case "GS0155", "GS0156" {
                if arguments.Count < 2 {
                    return false
                }
                sourceType = arguments[0]
                targetType = arguments[1]
            }
            case "GS0154" {
                if arguments.Count < 3 {
                    return false
                }
                targetType = arguments[1]
                sourceType = arguments[2]
            }
            case "GS0274" {
                // The value is the literal `nil`: no fix.
                return false
            }
            default {
                return false
            }
        }
        if string.IsNullOrEmpty(sourceType) || string.IsNullOrEmpty(targetType) ||
            sourceType[0] == '[' ||
            !sourceType.EndsWith("?", StringComparison.Ordinal) {
            return false
        }
        return string.Equals(sourceType.Substring(0, sourceType.Length - 1), targetType, StringComparison.Ordinal)
    }

    private func QuotedNames(message string) List[string] {
        let quoted = List[string]()
        var i = 0
        while i < message.Length {
            if message[i] == '\'' {
                let end = message.IndexOf('\'', i + 1)
                if end < 0 {
                    break
                }
                quoted.Add(message.Substring(i + 1, end - i - 1))
                i = end + 1
            } else {
                i++
            }
        }
        return quoted
    }

    // A literal that parses and type-checks for the common built-in types. The user is expected to
    // replace it with a real default.
    private func SuggestDefaultLiteral(targetType string) string -> switch targetType {
        case "string": "\"\""
        case "bool": "false"
        // An `int32` literal widens to `int64` and `float64`; a narrower or unsigned type needs a
        // typed zero, or the fix reports GS0156 again.
        case "int" or "int32" or "int64" or "float" or "float64" or "double": "0"
        case "int8" or
            "int16" or
            "uint8" or
            "uint16" or
            "uint32" or
            "uint64" or
            "float32" or
            "decimal": "${targetType}(0)"
        default: "default"
    }
}

/// Syntax-only nullability checks of the nullability providers (ADR-0099).
internal shared class NullabilitySyntax {
    /// Returns a value that tells whether the receiver looks nullable from the syntax: a `?.`
    /// chain, a `nil` literal, or a name whose declared type clause ends with `?`.
    func ReceiverLooksNullable(tree SyntaxTree, receiver ExpressionSyntax) bool {
        switch receiver {
            case nested is AccessorExpressionSyntax when nested.IsNullConditional {
                return true
            }
            case literal is LiteralExpressionSyntax when literal.LiteralToken.Kind == SyntaxKind.NilKeyword {
                return true
            }
            case name is NameExpressionSyntax {
                return NameDeclaresNullableType(tree, name.IdentifierToken.Text)
            }
            default {
                return false
            }
        }
    }

    private func NameDeclaresNullableType(tree SyntaxTree, name string) bool {
        if string.IsNullOrEmpty(name) {
            return false
        }
        for node in tree.Root.DescendantNodesAndSelf() {
            switch node {
                case v is VariableDeclarationSyntax when v.Identifier?.Text == name &&
                    EndsWithQuestion(tree, v.TypeClause) {
                    return true
                }
                case p is ParameterSyntax when p.Identifier?.Text == name && EndsWithQuestion(tree, p.Type) {
                    return true
                }
                case f is FieldDeclarationSyntax when f.Identifier?.Text == name && EndsWithQuestion(tree, f.Type) {
                    return true
                }
            }
        }
        return false
    }

    private func EndsWithQuestion(tree SyntaxTree, type TypeClauseSyntax?) bool {
        if type == nil {
            return false
        }
        let span = type.Span
        if span.End <= span.Start || span.End > tree.Text.Length {
            return false
        }
        return tree.Text[span.End - 1] == '?'
    }
}

/// GS0154 on an invariant array or list-like parameter widened in element nullability (#6479):
/// changes a read-only source parameter from `[]T?` / `[N]T?` / `List[T?]` / `IList[T?]` /
/// `ICollection[T?]` to `IReadOnlyList[T?]` (or `IReadOnlyCollection[T?]`), rewriting
/// `param.Length` to `param.Count` on array parameters.
/// @remarks Changing a declaration's parameter type alters its signature, so the fix is
/// (cref:Applicability.MaybeIncorrect).
internal class ParameterNullabilityInvarianceCodeFixProvider : GSharpCodeFixProvider {
    override prop FixableDiagnosticIds ImmutableArray[string] -> ImmutableArray.Create("GS0154")

    override prop Id string -> "GSharp.CodeFixes.ParameterNullabilityInvariance"

    override func RegisterCodeFixes(context CodeFixContext) {
        let diagnostic = context.Diagnostic
        if !diagnostic.Properties.TryGetValue(DiagnosticPropertyKeys.ParameterName, out var parameterName) ||
            string.IsNullOrEmpty(parameterName) {
            return
        }
        let span = diagnostic.Location.Span
        if span.Length == 0 || span.End > context.Tree.Text.Length {
            return
        }
        let argNode SyntaxNode? = FixSyntax.NodeWithSpan(context.Tree, span)
        if argNode == nil {
            return
        }
        let call = FindEnclosingCall(argNode)
        if call == nil {
            return
        }
        let function = ResolveTargetFunction(context, call, diagnostic)
        if function == nil {
            return
        }
        let declaration = function.Declaration
        let body = declaration?.Body
        if declaration == nil ||
            body == nil ||
            declaration.IsOverride ||
            declaration.IsOpen ||
            declaration.IsPartial ||
            declaration.HasExplicitInterfaceClause ||
            declaration.IsConversionOperator ||
            IsInsideInterface(declaration) ||
            ImplementsAnyInterfaceSlot(context.Compilation, function) {
            return
        }
        let declTree = declaration.SyntaxTree
        if !context.Compilation.SyntaxTrees.Contains(declTree) {
            return
        }
        var paramSymbol ParameterSymbol? = nil
        for candidate in function.Parameters {
            if candidate.Name == parameterName {
                paramSymbol = candidate
                break
            }
        }
        if paramSymbol == nil {
            return
        }
        var paramSyntax ParameterSyntax? = nil
        for candidate in declaration.Parameters {
            if candidate.Identifier?.ValueText == parameterName {
                paramSyntax = candidate
                break
            }
        }
        if paramSyntax == nil || paramSyntax.Type == nil || paramSyntax.HasRefKindModifier || paramSyntax.IsVariadic {
            return
        }
        let argType = context.SemanticModel.GetTypeInfo(argNode, context.CancellationToken).Type
        if argType == nil || !NullabilityInvarianceDiagnostics.TryClassify(argType, paramSymbol.Type, out var info) {
            return
        }
        if info.Direction != NullabilityInvarianceDirection.Widening ||
            info.ReadOnlyViewTypeName == nil ||
            info.ReadOnlyViewElementDisplay == nil {
            return
        }
        let declModel = context.Compilation.GetSemanticModel(declTree)
        let lengthTokens = List[SyntaxToken]()
        if !IsParameterReadOnlyInBody(body, declModel, paramSymbol, info, lengthTokens, context.CancellationToken) {
            return
        }

        let viewName = info.ReadOnlyViewTypeName!!
        let elemDisplay = info.ReadOnlyViewElementDisplay!!
        let outerSuffix = if info.ReadOnlyViewIsOuterNullable {
            "?"
        } else {
            ""
        }
        let typeToReplace = paramSyntax.Type!!
        let shortView = "$viewName[$elemDisplay]$outerSuffix"
        let fullView = if HasSystemCollectionsGenericImport(declTree) &&
            !IsTypeNameShadowed(
            viewName,
            declTree,
            declModel,
            context.Compilation,
            typeToReplace.Span.Start,
            context.CancellationToken
        ) {
            shortView
        } else {
            "System.Collections.Generic.$shortView"
        }
        let tokensToRename = lengthTokens.ToImmutableArray()
        let title = "Change parameter '$parameterName' to '$shortView'"

        if object.ReferenceEquals(declTree, context.Tree) {
            context.RegisterFix(
                title,
                "GS0154.ParameterReadOnlyView",
                Applicability.MaybeIncorrect,
                (editor SyntaxEditor) -> {
                    editor.ReplaceNode(typeToReplace, fullView)
                    for token in tokensToRename {
                        editor.ReplaceToken(token, "Count")
                    }
                }
            )
        } else {
            context.RegisterMultiDocumentFix(
                title,
                "GS0154.ParameterReadOnlyView",
                Applicability.MaybeIncorrect,
                (multiEditor MultiDocumentEditor) -> {
                    let editor = multiEditor.EditorFor(declTree)
                    editor.ReplaceNode(typeToReplace, fullView)
                    for token in tokensToRename {
                        editor.ReplaceToken(token, "Count")
                    }
                }
            )
        }
    }

    private func FindEnclosingCall(node SyntaxNode) CallExpressionSyntax? {
        var current SyntaxNode? = node.Parent
        while current != nil {
            if current is CallExpressionSyntax call {
                return call
            }
            current = current.Parent
        }
        return nil
    }

    private func ResolveTargetFunction(
        context CodeFixContext,
        call CallExpressionSyntax,
        diagnostic Diagnostic
    ) FunctionSymbol? {
        let model = context.SemanticModel
        let info = model.GetSymbolInfo(call, context.CancellationToken)
        if info.Symbol is FunctionSymbol direct {
            return direct.OriginalDefinition ?? direct
        }
        let idInfo = model.GetSymbolInfo(call.Identifier, context.CancellationToken)
        if idInfo.Symbol is FunctionSymbol idDirect {
            return idDirect.OriginalDefinition ?? idDirect
        }
        if diagnostic.Properties.TryGetValue(DiagnosticPropertyKeys.CalleeSymbolId, out var calleeId) &&
            !string.IsNullOrEmpty(calleeId) {
            for fn in context.Compilation.BoundProgram.Functions.Keys {
                let canonical = fn.OriginalDefinition ?? fn
                if SymbolDocumentationIdProvider.GetDocumentationId(function: canonical) == calleeId {
                    return canonical
                }
            }
        }
        return nil
    }

    private func IsInsideInterface(declaration FunctionDeclarationSyntax) bool {
        var current SyntaxNode? = declaration.Parent
        while current != nil {
            if current is InterfaceDeclarationSyntax {
                return true
            }
            current = current.Parent
        }
        return false
    }

    private func ImplementsAnyInterfaceSlot(
        compilation GSharp.Core.CodeAnalysis.Compilation.Compilation,
        function FunctionSymbol
    ) bool {
        let owner = (function.ReceiverType as StructSymbol) ?? (function.ContainingType as StructSymbol)
        if owner == nil {
            return false
        }
        let sourceInterfaces = Queue[InterfaceSymbol]()
        let visitedSourceInterfaces = HashSet[InterfaceSymbol](ReferenceEqualityComparer.Instance)
        let clrInterfaces = Queue[Type]()
        let visitedClrInterfaces = HashSet[string](StringComparer.Ordinal)

        let enqueueClrInterface = (clr Type?) -> {
            if clr != nil && clr.IsInterface {
                let key = clr.AssemblyQualifiedName ?? clr.FullName ?? clr.Name
                if visitedClrInterfaces.Add(key) {
                    clrInterfaces.Enqueue(clr)
                }
            }
        }

        let enqueueStructInterfaces = (structSym StructSymbol) -> {
            for iface in structSym.Interfaces {
                if visitedSourceInterfaces.Add(iface) {
                    sourceInterfaces.Enqueue(iface)
                }
            }
            for clrIface in structSym.ImplementedClrInterfaces {
                enqueueClrInterface(clrIface.ClrType)
            }
            if structSym.ImportedBaseType?.ClrType is {} importedBaseClr {
                for inheritedClr in ClrTypeUtilities.SafeGetInterfaces(importedBaseClr) {
                    enqueueClrInterface(inheritedClr)
                }
            }
        }

        for current in owner.GetHierarchy() {
            enqueueStructInterfaces(current)
        }

        // An inherited instance method on an open or sealed-hierarchy base class can also satisfy
        // an interface introduced by a derived class (`class Derived : Base, ICounter`) (#6479).
        if !function.IsStatic && owner.IsClass {
            let ownerDef = owner.Definition ?? owner
            for derived in compilation.BoundProgram.Structs {
                if !derived.IsClass {
                    continue
                }
                let derivedDef = derived.Definition ?? derived
                if object.ReferenceEquals(derivedDef, ownerDef) {
                    continue
                }
                var derivesFromOwner = false
                for ancestor in derived.GetHierarchy() {
                    if object.ReferenceEquals(ancestor.Definition ?? ancestor, ownerDef) {
                        derivesFromOwner = true
                        break
                    }
                }
                if derivesFromOwner {
                    enqueueStructInterfaces(derived)
                }
            }
        }

        while sourceInterfaces.Count > 0 {
            let iface = sourceInterfaces.Dequeue()
            for method in iface.Methods {
                if MatchesSourceInterfaceMethod(method, function) {
                    return true
                }
            }
            for baseIface in iface.BaseInterfaces {
                if visitedSourceInterfaces.Add(baseIface) {
                    sourceInterfaces.Enqueue(baseIface)
                }
            }
            for baseClr in iface.BaseClrInterfaces {
                enqueueClrInterface(baseClr.ClrType)
            }
        }

        let bindingFlags = BindingFlags.Public |
        BindingFlags.DeclaredOnly |
        (
            if function.IsStatic {
                BindingFlags.Static
            } else {
                BindingFlags.Instance
            }
        )
        while clrInterfaces.Count > 0 {
            let clrIface = clrInterfaces.Dequeue()
            for method in clrIface.GetMethods(bindingFlags) {
                if MatchesClrInterfaceMethod(method, function) {
                    return true
                }
            }
            for inherited in ClrTypeUtilities.SafeGetInterfaces(clrIface) {
                enqueueClrInterface(inherited)
            }
        }
        return false
    }

    private func MatchesSourceInterfaceMethod(slot FunctionSymbol, candidate FunctionSymbol) bool {
        if slot.Name != candidate.Name ||
            slot.IsStatic != candidate.IsStatic ||
            slot.Parameters.Length != candidate.Parameters.Length ||
            slot.TypeParameters.Length != candidate.TypeParameters.Length {
            return false
        }
        for var i = 0; i < slot.Parameters.Length; i++ {
            let slotType = slot.Parameters[i].Type
            let candidateType = candidate.Parameters[i].Type
            if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(slotType, candidateType) &&
                !TypeSymbol.ContainsTypeParameter(slotType) && !TypeSymbol.ContainsTypeParameter(candidateType) {
                return false
            }
        }
        return true
    }

    private func MatchesClrInterfaceMethod(slot MethodInfo, candidate FunctionSymbol) bool {
        let slotParams = slot.GetParameters()
        if slot.Name != candidate.Name || slotParams.Length != candidate.Parameters.Length || slot.GetGenericArguments()
            .Length != candidate
            .TypeParameters
            .Length {
            return false
        }
        for var i = 0; i < slotParams.Length; i++ {
            let slotClr = slotParams[i].ParameterType
            let candidateClr = candidate.Parameters[i].Type.ClrType
            if !slotClr.ContainsGenericParameters && candidateClr != nil && !ClrTypeUtilities.AreSame(
                slotClr,
                candidateClr
            ) {
                return false
            }
        }
        return true
    }

    private func IsParameterReadOnlyInBody(
        body BlockStatementSyntax,
        model SemanticModel,
        parameter ParameterSymbol,
        info NullabilityInvarianceInfo,
        lengthTokens List[SyntaxToken],
        ct System.Threading.CancellationToken
    ) bool {
        // Reject any direct identifier-token write target (`items = ...`, `items[i] = ...`, `items.F = ...`).
        for node in body.DescendantNodesAndSelf() {
            switch node {
                case assign is AssignmentExpressionSyntax when assign.IdentifierToken.ValueText == parameter.Name {
                    let sym = model.GetSymbolInfo(assign, ct).Symbol
                    if sym == nil || object.ReferenceEquals(sym, parameter) {
                        return false
                    }
                }
                case indexAssign is IndexAssignmentExpressionSyntax when indexAssign.TargetIdentifier.ValueText ==
                parameter.Name {
                    let sym = model.GetSymbolInfo(indexAssign.TargetIdentifier, ct).Symbol ?? model.GetSymbolInfo(
                        indexAssign,
                        ct
                    )
                        .Symbol
                    if sym == nil || object.ReferenceEquals(sym, parameter) {
                        return false
                    }
                }
                case fieldAssign is FieldAssignmentExpressionSyntax when fieldAssign.Receiver.ValueText ==
                parameter.Name {
                    // `GetSymbolInfo(fieldAssign)` returns the written property/field, not the receiver (#6479).
                    let sym = model.GetSymbolInfo(fieldAssign.Receiver, ct).Symbol
                    if sym == nil || object.ReferenceEquals(sym, parameter) {
                        return false
                    }
                }
            }
        }
        let allowIndexing = info.ReadOnlyViewTypeName == "IReadOnlyList"
        let allowCount = info.ReadOnlyViewTypeName == "IReadOnlyList" ||
            info.ReadOnlyViewTypeName == "IReadOnlyCollection"
        for nameNode in body.DescendantNodesAndSelf().OfType[NameExpressionSyntax]() {
            if nameNode.IdentifierToken.ValueText != parameter.Name {
                continue
            }
            // Skip right-hand member identifiers (`other.items`).
            if nameNode.Parent is AccessorExpressionSyntax memberAccessor && object.ReferenceEquals(
                memberAccessor.RightPart,
                nameNode
            ) {
                continue
            }
            let symbol = model.GetSymbolInfo(nameNode, ct).Symbol
            if !object.ReferenceEquals(symbol, parameter) {
                continue
            }
            if !IsSupportedReadOnlyUsage(nameNode, model, info.IsArray, allowIndexing, allowCount, lengthTokens, ct) {
                return false
            }
        }
        return true
    }

    private func IsSupportedReadOnlyUsage(
        nameNode NameExpressionSyntax,
        model SemanticModel,
        isArray bool,
        allowIndexing bool,
        allowCount bool,
        lengthTokens List[SyntaxToken],
        ct System.Threading.CancellationToken
    ) bool {
        var current SyntaxNode = nameNode
        while current.Parent is ParenthesizedExpressionSyntax paren {
            current = paren
        }
        let parent = current.Parent
        if parent is AccessorExpressionSyntax accessor && object.ReferenceEquals(accessor.LeftPart, current) {
            if accessor.RightPart is NameExpressionSyntax memberName {
                let memberText = memberName.IdentifierToken.ValueText
                if allowCount && memberText == "Count" && !IsWriteTarget(accessor) {
                    return true
                }
                if isArray && allowIndexing && memberText == "Length" && !IsWriteTarget(accessor) {
                    lengthTokens.Add(memberName.IdentifierToken)
                    return true
                }
            }
            return false
        }
        if allowIndexing && parent is IndexExpressionSyntax indexExpr && object.ReferenceEquals(
            indexExpr.Target,
            current
        ) {
            return indexExpr.Indices.Count == 1 &&
                IsSupportedReadOnlyListIndex(indexExpr.Indices[0], model, ct) &&
                !IsWriteTarget(indexExpr) &&
                !IsAddressOrByRefUse(indexExpr)
        }
        if parent is ForRangeStatementSyntax forRange && object.ReferenceEquals(forRange.Collection, current) &&
            forRange.SecondIdentifier == nil {
            return true
        }
        if parent is ForTupleRangeStatementSyntax forTuple && object.ReferenceEquals(forTuple.Collection, current) {
            return true
        }
        if parent is BinaryExpressionSyntax binary &&
            (
            binary.OperatorToken.Kind == SyntaxKind.EqualsEqualsToken ||
                binary.OperatorToken.Kind == SyntaxKind.BangEqualsToken
        ) {
            let other = if object.ReferenceEquals(binary.Left, current) {
                binary.Right
            } else {
                binary.Left
            }
            return other is LiteralExpressionSyntax lit && lit.LiteralToken.Kind == SyntaxKind.NilKeyword
        }
        return false
    }

    private func IsSupportedReadOnlyListIndex(
        indexArg ExpressionSyntax,
        model SemanticModel,
        ct System.Threading.CancellationToken
    ) bool {
        var unwrapped ExpressionSyntax = indexArg
        while unwrapped is ParenthesizedExpressionSyntax paren {
            unwrapped = paren.Expression
        }
        if unwrapped is RangeExpressionSyntax {
            return false
        }
        if unwrapped is FromEndIndexExpressionSyntax {
            return true
        }
        let indexType = model.GetTypeInfo(indexArg, ct).Type
        if indexType == nil || object.ReferenceEquals(indexType, TypeSymbol.Error) {
            return false
        }
        let bareIndex = indexType.StripToBareShape()
        let fullName = bareIndex.ClrType?.FullName ?? bareIndex.Name
        if fullName == "System.Range" {
            return false
        }
        if fullName == "System.Index" {
            return true
        }
        return Conversion.Classify(indexType, TypeSymbol.Int32).IsImplicit
    }

    private func IsWriteTarget(node SyntaxNode) bool {
        var current = node
        while current.Parent is ParenthesizedExpressionSyntax paren {
            current = paren
        }
        return switch current.Parent {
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
            case multi is MultiAssignmentStatementSyntax: multi.Targets.Any(
                (t ExpressionSyntax) -> object.ReferenceEquals(t, current)
            )
            default: false
        }
    }

    private func IsAddressOrByRefUse(node SyntaxNode) bool {
        var current = node
        while true {
            if current.Parent is ParenthesizedExpressionSyntax paren {
                current = paren
                continue
            }
            if current.Parent is ConditionalExpressionSyntax cond &&
                (object.ReferenceEquals(cond.WhenTrue, current) || object.ReferenceEquals(cond.WhenFalse, current)) {
                current = cond
                continue
            }
            break
        }
        return switch current.Parent {
            case unary is UnaryExpressionSyntax: unary.OperatorToken.Kind == SyntaxKind.AmpersandToken
            case RefArgumentExpressionSyntax: true
            case ConditionalRefArgumentExpressionSyntax: true
            case varDecl is VariableDeclarationSyntax: varDecl.HasRefKindModifier && object.ReferenceEquals(
                varDecl.Initializer,
                current
            )
            case ret is ReturnStatementSyntax: (ret.IsRefReturn || IsEnclosingCallableRefReturn(ret)) &&
                object.ReferenceEquals(ret.Expression, current)
            case fixedStmt is FixedStatementSyntax: object.ReferenceEquals(fixedStmt.PinnedSource, current)
            case fnLit is FunctionLiteralExpressionSyntax: fnLit.IsRefReturn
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

    private func HasSystemCollectionsGenericImport(tree SyntaxTree) bool {
        for importNode in tree.Root.DescendantNodesAndSelf().OfType[ImportSyntax]() {
            if importNode.AliasIdentifier != nil {
                continue
            }
            let ids = importNode.Identifiers
            if ids.Length == 3 &&
                ids[0].ValueText == "System" &&
                ids[1].ValueText == "Collections" &&
                ids[2].ValueText == "Generic" {
                return true
            }
        }
        return false
    }

    private func IsTypeNameShadowed(
        typeName string,
        tree SyntaxTree,
        model SemanticModel,
        compilation GSharp.Core.CodeAnalysis.Compilation.Compilation,
        position int32,
        ct System.Threading.CancellationToken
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
