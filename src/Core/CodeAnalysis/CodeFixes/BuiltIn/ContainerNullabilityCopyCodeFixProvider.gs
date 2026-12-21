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
        let currentPackage = GetDeclaredPackageName(context.Tree)
        let shadowedNames = CollectShadowedTypeNames(expression, model, context.Compilation, ct)
        let originalText = context.Tree.Text.ToString(expression.Span)
        var needsLinq = false
        if !TryBuildCopyAdapter(
            originalText,
            expression,
            sourceType,
            targetType,
            listName,
            currentPackage,
            shadowedNames,
            usedNames,
            0,
            ref needsLinq,
            out var replacement,
            out _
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
        currentPackage string?,
        shadowedNames HashSet[string],
        usedNames HashSet[string],
        depth int32,
        ref needsLinq bool,
        out replacement string,
        out producesExactTarget bool
    ) bool {
        replacement = string.Empty
        producesExactTarget = false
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
        let isTargetSlice = bareTarget is SliceTypeSymbol ||
            (!(bareTarget is ArrayTypeSymbol) && ConversionMetadataHelpers.IsSzArrayType(bareTarget))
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
            if directElementWidening && dstElem.StripToBareShape() is DelegateTypeSymbol {
                if !TryFormatSourceType(dstElem, currentPackage, shadowedNames, out var dstElemDisplay) {
                    return false
                }
                replacement = "${listName}[${dstElemDisplay}](${exprText}).ToArray()"
                producesExactTarget = !targetType.IsStatedNullable
                return true
            }
            if !TryBuildElementMapper(
                srcElem,
                dstElem,
                directElementWidening,
                listName,
                currentPackage,
                shadowedNames,
                usedNames,
                depth,
                ref needsLinq,
                out var lambdaText
            ) {
                return false
            }
            needsLinq = true
            replacement = "${receiver}.Select(${lambdaText}).ToArray()"
            producesExactTarget = !targetType.IsStatedNullable
            return true
        }

        // Target is `List[T]`: only accept `List[S]`.
        if dstDefName == "System.Collections.Generic.List`1" {
            if srcDefName != "System.Collections.Generic.List`1" {
                return false
            }
            if directElementWidening {
                if !TryFormatSourceType(dstElem, currentPackage, shadowedNames, out var dstElemDisplay) {
                    return false
                }
                replacement = "${listName}[${dstElemDisplay}](${exprText})"
                producesExactTarget = !targetType.IsStatedNullable
                return true
            }
            if !TryBuildElementMapper(
                srcElem,
                dstElem,
                false,
                listName,
                currentPackage,
                shadowedNames,
                usedNames,
                depth,
                ref needsLinq,
                out var lambdaText
            ) {
                return false
            }
            needsLinq = true
            replacement = "${receiver}.Select(${lambdaText}).ToList()"
            producesExactTarget = !targetType.IsStatedNullable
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
                    currentPackage,
                    shadowedNames,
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
                    if !TryFormatSourceType(dstElem, currentPackage, shadowedNames, out var dstElemDisplay) {
                        return false
                    }
                    replacement = "${listName}[${dstElemDisplay}](${exprText})"
                    return true
                }
                if !TryBuildElementMapper(
                    srcElem,
                    dstElem,
                    false,
                    listName,
                    currentPackage,
                    shadowedNames,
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
                currentPackage,
                shadowedNames,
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
                currentPackage,
                shadowedNames,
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
        currentPackage string?,
        shadowedNames HashSet[string],
        usedNames HashSet[string],
        depth int32,
        ref needsLinq bool,
        out lambdaText string
    ) bool {
        lambdaText = string.Empty
        let paramName = AllocateFreshParameterName(usedNames)
        if !TryFormatSourceType(srcElem, currentPackage, shadowedNames, out var srcElemDisplay) {
            return false
        }
        if directElementWidening {
            if !TryFormatSourceType(dstElem, currentPackage, shadowedNames, out var dstElemDisplay) {
                return false
            }
            let bareDstElem = dstElem.StripToBareShape()
            if bareDstElem is AsyncSequenceTypeSymbol || bareDstElem is SequenceTypeSymbol {
                lambdaText = "func(${paramName} ${srcElemDisplay}) ${dstElemDisplay} { return ${paramName} }"
            } else {
                lambdaText = "(${paramName} ${srcElemDisplay}) -> cast[${dstElemDisplay}](${paramName})"
            }
            return true
        }
        if !TryBuildCopyAdapter(
            paramName,
            nil,
            srcElem,
            dstElem,
            listName,
            currentPackage,
            shadowedNames,
            usedNames,
            depth + 1,
            ref needsLinq,
            out var innerCopy,
            out var innerProducesExactTarget
        ) {
            return false
        }
        if innerProducesExactTarget {
            lambdaText = "(${paramName} ${srcElemDisplay}) -> ${innerCopy}"
            return true
        }
        if !TryFormatSourceType(dstElem, currentPackage, shadowedNames, out var exactDstDisplay) {
            return false
        }
        lambdaText = "(${paramName} ${srcElemDisplay}) -> cast[${exactDstDisplay}](${innerCopy})"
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

    // Renders a `TypeSymbol` directly from its symbol structure into source-valid G# type
    // syntax (escaping reserved keyword identifiers and preserving built-in forms such as
    // `chan[T]` and `async sequence[T]`). Returns `false` if the type cannot be spelled in source.
    private func TryFormatSourceType(
        type TypeSymbol?,
        currentPackage string?,
        shadowedNames HashSet[string],
        out formatted string
    ) bool {
        formatted = string.Empty
        if type == nil || IsSpecialUnusableType(type) {
            return false
        }
        if type.TryGetValueNullableUnderlying(out var underlyingValue) {
            if !TryFormatSourceType(underlyingValue, currentPackage, shadowedNames, out var innerVal) {
                return false
            }
            formatted = "${innerVal}?"
            return true
        }
        let isNullable = type.IsStatedNullable && !type.IsValueTypeNullable
        let nullSuffix = if isNullable {
            "?"
        } else {
            ""
        }
        let stripped = type.StripTopLevelReferenceNullability()
        let bare = stripped.StripToBareShape()
        let positions = stripped.GetElementPositions()

        if TryFormatBuiltInPrimitive(bare, out var primitiveName) {
            formatted = "${primitiveName}${nullSuffix}"
            return true
        }
        if ByteStringTypes.IsDefinition(bare) {
            formatted = "bytestring${nullSuffix}"
            return true
        }
        if NativeSliceTypes.TryGetElement(bare, out var nativeSliceElem, out var readOnlySlice) {
            let elem = if !positions.IsDefaultOrEmpty {
                positions[0]
            } else {
                nativeSliceElem
            }
            if !TryFormatSourceType(elem, currentPackage, shadowedNames, out var elemText) {
                return false
            }
            let prefix = if readOnlySlice {
                "readonly slice"
            } else {
                "slice"
            }
            formatted = "${prefix}[${elemText}]${nullSuffix}"
            return true
        }
        if ManagedReferenceTypes.TryGetElement(bare, out var managedElem, out var readOnlyManaged) {
            let elem = if !positions.IsDefaultOrEmpty {
                positions[0]
            } else {
                managedElem
            }
            if !TryFormatSourceType(elem, currentPackage, shadowedNames, out var elemText) {
                return false
            }
            let prefix = if readOnlyManaged {
                "readonly managed"
            } else {
                "managed"
            }
            formatted = "${prefix}[${elemText}]${nullSuffix}"
            return true
        }
        if bare is ArrayTypeSymbol fixedArr {
            if positions.IsDefaultOrEmpty {
                return false
            }
            if !TryFormatSourceType(positions[0], currentPackage, shadowedNames, out var elemText) {
                return false
            }
            formatted = "[${fixedArr.Length}]${nullSuffix}${elemText}"
            return true
        }
        if bare is SliceTypeSymbol || ConversionMetadataHelpers.IsSzArrayType(bare) {
            if positions.IsDefaultOrEmpty {
                return false
            }
            if !TryFormatSourceType(positions[0], currentPackage, shadowedNames, out var elemText) {
                return false
            }
            formatted = "[]${nullSuffix}${elemText}"
            return true
        }
        if bare is RectangularArrayTypeSymbol rectArr {
            if positions.IsDefaultOrEmpty {
                return false
            }
            if !TryFormatSourceType(positions[0], currentPackage, shadowedNames, out var elemText) {
                return false
            }
            let commas = String(',', rectArr.Rank - 1)
            formatted = "[${commas}]${nullSuffix}${elemText}"
            return true
        }
        if bare is AsyncSequenceTypeSymbol {
            if positions.IsDefaultOrEmpty {
                return false
            }
            if !TryFormatSourceType(positions[0], currentPackage, shadowedNames, out var elemText) {
                return false
            }
            formatted = "async sequence[${elemText}]${nullSuffix}"
            return true
        }
        if bare is SequenceTypeSymbol {
            if positions.IsDefaultOrEmpty {
                return false
            }
            if !TryFormatSourceType(positions[0], currentPackage, shadowedNames, out var elemText) {
                return false
            }
            formatted = "sequence[${elemText}]${nullSuffix}"
            return true
        }
        if bare is ChannelTypeSymbol channel {
            if positions.IsDefaultOrEmpty {
                return false
            }
            if !TryFormatSourceType(positions[0], currentPackage, shadowedNames, out var elemText) {
                return false
            }
            formatted = "${ChannelTypeSymbol.FormatName(elemText, channel.Direction)}${nullSuffix}"
            return true
        }
        if bare is MapTypeSymbol {
            if positions.IsDefaultOrEmpty || positions.Length != 2 {
                return false
            }
            if !TryFormatSourceType(positions[0], currentPackage, shadowedNames, out var keyText) ||
                !TryFormatSourceType(positions[1], currentPackage, shadowedNames, out var valText) {
                return false
            }
            formatted = "map[${keyText},${valText}]${nullSuffix}"
            return true
        }
        if bare is PointerTypeSymbol ptr {
            if !TryFormatSourceType(ptr.PointeeType, currentPackage, shadowedNames, out var pointeeText) {
                return false
            }
            formatted = "*${pointeeText}"
            return true
        }
        if bare is TupleTypeSymbol tuple {
            let elemTypes = if !positions.IsDefaultOrEmpty && positions.Length == tuple.ElementTypes.Length {
                positions
            } else {
                tuple.ElementTypes
            }
            let parts = List[string](elemTypes.Length)
            for var i = 0; i < elemTypes.Length; i++ {
                if !TryFormatSourceType(elemTypes[i], currentPackage, shadowedNames, out var elemText) {
                    return false
                }
                if tuple.HasNames && i < tuple.ElementNames.Length && tuple.ElementNames[i] is {} elemName {
                    if !TryEscapeSourceIdentifier(elemName, out var escapedName) {
                        return false
                    }
                    parts.Add("${escapedName} ${elemText}")
                } else {
                    parts.Add(elemText)
                }
            }
            formatted = "(${string.Join(", ", parts)})${nullSuffix}"
            return true
        }
        if bare is FunctionTypeSymbol fnType {
            let paramParts = List[string](fnType.ParameterTypes.Length)
            for p in fnType.ParameterTypes {
                if !TryFormatSourceType(p, currentPackage, shadowedNames, out var pText) {
                    return false
                }
                paramParts.Add(pText)
            }
            var retText = "void"
            if !object.ReferenceEquals(fnType.ReturnType, TypeSymbol.Void) {
                if !TryFormatSourceType(fnType.ReturnType, currentPackage, shadowedNames, out var formattedRet) {
                    return false
                }
                retText = formattedRet
            }
            let arrow = "(${string.Join(", ", paramParts)}) -> ${retText}"
            formatted = if isNullable {
                "(${arrow})?"
            } else {
                arrow
            }
            return true
        }
        if bare is TypeParameterSymbol tp {
            if !TryEscapeSourceIdentifier(tp.Name, out var escapedTp) {
                return false
            }
            formatted = "${escapedTp}${nullSuffix}"
            return true
        }
        if bare is StructSymbol aggregate {
            if aggregate.Declaration == nil {
                return false
            }
            let ownParamCount = (aggregate.Definition ?? aggregate).TypeParameters.Length
            let (enclosingArgs, ownArgs) = SplitSourceAggregateTypeArguments(
                positions,
                aggregate.EnclosingTypeArguments,
                aggregate.TypeArguments,
                aggregate.TypeParameters,
                ownParamCount
            )
            if !TryFormatSourceAggregate(
                aggregate.Definition?.Name ?? aggregate.Name,
                aggregate.ContainingNamespace,
                aggregate.ContainingType,
                enclosingArgs,
                ownArgs,
                currentPackage,
                shadowedNames,
                out var namedText
            ) {
                return false
            }
            formatted = "${namedText}${nullSuffix}"
            return true
        }
        if bare is InterfaceSymbol iface {
            let ownParamCount = (iface.Definition ?? iface).DeclaredTypeParameters.Length
            let (enclosingArgs, ownArgs) = SplitSourceAggregateTypeArguments(
                positions,
                iface.EnclosingTypeArguments,
                iface.TypeArguments,
                iface.DeclaredTypeParameters,
                ownParamCount
            )
            if !TryFormatSourceAggregate(
                iface.Definition?.Name ?? iface.Name,
                iface.ContainingNamespace,
                iface.ContainingType,
                enclosingArgs,
                ownArgs,
                currentPackage,
                shadowedNames,
                out var ifaceText
            ) {
                return false
            }
            formatted = "${ifaceText}${nullSuffix}"
            return true
        }
        if bare is EnumSymbol enumSym {
            let enclosingArgs = if !positions.IsDefaultOrEmpty {
                positions
            } else {
                enumSym.EnclosingTypeArguments
            }
            if !TryFormatSourceAggregate(
                enumSym.Definition?.Name ?? enumSym.Name,
                enumSym.ContainingNamespace,
                enumSym.ContainingType,
                enclosingArgs,
                ImmutableArray[TypeSymbol].Empty,
                currentPackage,
                shadowedNames,
                out var enumText
            ) {
                return false
            }
            formatted = "${enumText}${nullSuffix}"
            return true
        }
        if bare is DelegateTypeSymbol del {
            let ownArgs = if !positions.IsDefaultOrEmpty {
                positions
            } else if !del.TypeArguments.IsDefaultOrEmpty {
                del.TypeArguments
            } else {
                del.TypeParameters.Cast[TypeSymbol]().ToImmutableArray()
            }
            if !TryFormatSourceAggregate(
                del.Definition?.Name ?? del.Name,
                del.PackageName,
                nil,
                ImmutableArray[TypeSymbol].Empty,
                ownArgs,
                currentPackage,
                shadowedNames,
                out var delText
            ) {
                return false
            }
            formatted = "${delText}${nullSuffix}"
            return true
        }
        // Imported / metadata named type: escape every namespace and type segment and render
        // generic arguments recursively from `positions`.
        let rawName string? = if MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(bare, out var genDefName) {
            genDefName
        } else if MetadataTypeSymbolQueries.TryGetFullName(bare, out var fullName) {
            fullName
        } else {
            nil
        }
        if rawName != nil &&
            TryFormatQualifiedClrTypeName(rawName, positions, currentPackage, shadowedNames, out var clrFormatted) {
            formatted = "${clrFormatted}${nullSuffix}"
            return true
        }
        return false
    }

    private func TryFormatBuiltInPrimitive(bare TypeSymbol, out name string) bool {
        name = string.Empty
        if object.ReferenceEquals(bare, TypeSymbol.String) {
            name = "string"
        } else if object.ReferenceEquals(bare, TypeSymbol.Object) {
            name = "object"
        } else if object.ReferenceEquals(bare, TypeSymbol.Bool) {
            name = "bool"
        } else if object.ReferenceEquals(bare, TypeSymbol.Char) {
            name = "char"
        } else if object.ReferenceEquals(bare, TypeSymbol.Decimal) {
            name = "decimal"
        } else if object.ReferenceEquals(bare, TypeSymbol.Int8) {
            name = "int8"
        } else if object.ReferenceEquals(bare, TypeSymbol.Int16) {
            name = "int16"
        } else if object.ReferenceEquals(bare, TypeSymbol.Int32) {
            name = "int32"
        } else if object.ReferenceEquals(bare, TypeSymbol.Int64) {
            name = "int64"
        } else if object.ReferenceEquals(bare, TypeSymbol.UInt8) {
            name = "uint8"
        } else if object.ReferenceEquals(bare, TypeSymbol.UInt16) {
            name = "uint16"
        } else if object.ReferenceEquals(bare, TypeSymbol.UInt32) {
            name = "uint32"
        } else if object.ReferenceEquals(bare, TypeSymbol.UInt64) {
            name = "uint64"
        } else if object.ReferenceEquals(bare, TypeSymbol.Float32) {
            name = "float32"
        } else if object.ReferenceEquals(bare, TypeSymbol.Float64) {
            name = "float64"
        } else if object.ReferenceEquals(bare, TypeSymbol.NInt) {
            name = "nint"
        } else if object.ReferenceEquals(bare, TypeSymbol.NUInt) {
            name = "nuint"
        } else {
            return false
        }
        return true
    }

    private func SplitSourceAggregateTypeArguments(
        flattenedPositions ImmutableArray[TypeSymbol],
        fallbackEnclosing ImmutableArray[TypeSymbol],
        fallbackOwn ImmutableArray[TypeSymbol],
        ownParameters ImmutableArray[TypeParameterSymbol],
        ownParamCount int32
    )(Enclosing ImmutableArray[TypeSymbol], Own ImmutableArray[TypeSymbol]) {
        if !flattenedPositions.IsDefaultOrEmpty && flattenedPositions.Length >= ownParamCount {
            let enclosingCount = flattenedPositions.Length - ownParamCount
            let encBuilder = ImmutableArray.CreateBuilder[TypeSymbol](enclosingCount)
            for var i = 0; i < enclosingCount; i++ {
                encBuilder.Add(flattenedPositions[i])
            }
            let ownBuilder = ImmutableArray.CreateBuilder[TypeSymbol](ownParamCount)
            for var i = enclosingCount; i < flattenedPositions.Length; i++ {
                ownBuilder.Add(flattenedPositions[i])
            }
            return (encBuilder.ToImmutable(), ownBuilder.ToImmutable())
        }
        let own = if !fallbackOwn.IsDefaultOrEmpty {
            fallbackOwn
        } else {
            ownParameters.Cast[TypeSymbol]().ToImmutableArray()
        }
        return (fallbackEnclosing, own)
    }

    private func TryFormatSourceAggregate(
        rawName string,
        declaringPackage string?,
        containingType TypeSymbol?,
        enclosingArgs ImmutableArray[TypeSymbol],
        ownArgs ImmutableArray[TypeSymbol],
        currentPackage string?,
        shadowedNames HashSet[string],
        out formatted string
    ) bool {
        formatted = string.Empty
        if !TryEscapeSourceIdentifier(rawName, out var escapedName) {
            return false
        }
        var prefix = string.Empty
        if containingType is StructSymbol parentStruct {
            let parentOwnCount = (parentStruct.Definition ?? parentStruct).TypeParameters.Length
            let (grandParentArgs, parentOwnArgs) = SplitSourceAggregateTypeArguments(
                enclosingArgs,
                parentStruct.EnclosingTypeArguments,
                parentStruct.TypeArguments,
                parentStruct.TypeParameters,
                parentOwnCount
            )
            if !TryFormatSourceAggregate(
                parentStruct.Definition?.Name ?? parentStruct.Name,
                parentStruct.ContainingNamespace,
                parentStruct.ContainingType,
                grandParentArgs,
                parentOwnArgs,
                currentPackage,
                shadowedNames,
                out var parentText
            ) {
                return false
            }
            prefix = "${parentText}."
        } else if containingType is InterfaceSymbol parentIface {
            let parentOwnCount = (parentIface.Definition ?? parentIface).DeclaredTypeParameters.Length
            let (grandParentArgs, parentOwnArgs) = SplitSourceAggregateTypeArguments(
                enclosingArgs,
                parentIface.EnclosingTypeArguments,
                parentIface.TypeArguments,
                parentIface.DeclaredTypeParameters,
                parentOwnCount
            )
            if !TryFormatSourceAggregate(
                parentIface.Definition?.Name ?? parentIface.Name,
                parentIface.ContainingNamespace,
                parentIface.ContainingType,
                grandParentArgs,
                parentOwnArgs,
                currentPackage,
                shadowedNames,
                out var parentText
            ) {
                return false
            }
            prefix = "${parentText}."
        } else if containingType != nil {
            if !TryFormatSourceType(containingType, currentPackage, shadowedNames, out var parentText) {
                return false
            }
            prefix = "${parentText}."
        } else if !string.IsNullOrEmpty(declaringPackage) &&
            (
                !string.Equals(declaringPackage, currentPackage, StringComparison.Ordinal) || shadowedNames.Contains(
                    rawName
                )
            ) {
            if !TryEscapeQualifiedNamespace(declaringPackage, out var escapedPkg) {
                return false
            }
            prefix = "${escapedPkg}."
        }
        if ownArgs.IsDefaultOrEmpty {
            formatted = "${prefix}${escapedName}"
            return true
        }
        let argTexts = List[string](ownArgs.Length)
        for arg in ownArgs {
            if !TryFormatSourceType(arg, currentPackage, shadowedNames, out var argText) {
                return false
            }
            argTexts.Add(argText)
        }
        formatted = "${prefix}${escapedName}[${string.Join(", ", argTexts)}]"
        return true
    }

    private func TryFormatQualifiedClrTypeName(
        rawFullName string,
        typeArguments ImmutableArray[TypeSymbol],
        currentPackage string?,
        shadowedNames HashSet[string],
        out formatted string
    ) bool {
        formatted = string.Empty
        let normalized = rawFullName.Replace('+', '.')
        let rawSegments = normalized.Split('.')
        if rawSegments.Length == 0 {
            return false
        }
        let parsedSegments = List[(Name string, Arity int32)](rawSegments.Length)
        var totalArity = 0
        for segment in rawSegments {
            let tick = segment.IndexOf('`')
            var clean = segment
            var arity = 0
            if tick >= 0 {
                clean = segment.Substring(0, tick)
                let arityText = segment.Substring(tick + 1)
                if !int32.TryParse(
                    arityText,
                    System.Globalization.NumberStyles.None,
                    System.Globalization.CultureInfo.InvariantCulture,
                    out arity
                ) ||
                    arity < 0 {
                    return false
                }
            }
            if !TryEscapeSourceIdentifier(clean, out var escaped) {
                return false
            }
            parsedSegments.Add((escaped, arity))
            totalArity += arity
        }
        let actualArgCount = if typeArguments.IsDefaultOrEmpty {
            0
        } else {
            typeArguments.Length
        }
        if totalArity != actualArgCount {
            return false
        }
        let renderedSegments = List[string](parsedSegments.Count)
        var argOffset = 0
        for (name, arity) in parsedSegments {
            if arity == 0 {
                renderedSegments.Add(name)
                continue
            }
            let segArgs = List[string](arity)
            for var i = 0; i < arity; i++ {
                if !TryFormatSourceType(typeArguments[argOffset + i], currentPackage, shadowedNames, out var argText) {
                    return false
                }
                segArgs.Add(argText)
            }
            argOffset += arity
            renderedSegments.Add("${name}[${string.Join(", ", segArgs)}]")
        }
        formatted = string.Join(".", renderedSegments)
        return true
    }

    // Collects type-parameter names, nested type names, and import/type aliases that could
    // shadow a bare same-package type name at `expression`.
    private func CollectShadowedTypeNames(
        expression ExpressionSyntax,
        model SemanticModel,
        compilation GSharp.Core.CodeAnalysis.Compilation.Compilation,
        ct CancellationToken
    ) HashSet[string] {
        let shadowed = HashSet[string](StringComparer.Ordinal)
        var current SyntaxNode? = expression.Parent
        while current != nil {
            switch current {
                case fn is FunctionDeclarationSyntax when fn.TypeParameterList != nil {
                    for tp in fn.TypeParameterList.Parameters {
                        shadowed.Add(tp.Identifier.ValueText)
                    }
                }
                case st is StructDeclarationSyntax {
                    if st.TypeParameterList is {} stTypeParams {
                        for tp in stTypeParams.Parameters {
                            shadowed.Add(tp.Identifier.ValueText)
                        }
                    }
                    for nested in st.GetChildren() {
                        switch nested {
                            case ns is StructDeclarationSyntax {
                                shadowed.Add(ns.Identifier.ValueText)
                            }
                            case ni is InterfaceDeclarationSyntax {
                                shadowed.Add(ni.Identifier.ValueText)
                            }
                            case ne is EnumDeclarationSyntax {
                                shadowed.Add(ne.Identifier.ValueText)
                            }
                            case nd is DelegateDeclarationSyntax {
                                shadowed.Add(nd.Identifier.ValueText)
                            }
                        }
                    }
                }
                case iface is InterfaceDeclarationSyntax when iface.TypeParameterList != nil {
                    for tp in iface.TypeParameterList.Parameters {
                        shadowed.Add(tp.Identifier.ValueText)
                    }
                }
            }
            current = current.Parent
        }
        for node in expression.SyntaxTree.Root.Members {
            switch node {
                case imp is ImportSyntax when imp.AliasIdentifier != nil {
                    shadowed.Add(imp.AliasIdentifier.ValueText)
                }
                case aliasDecl is TypeAliasDeclarationSyntax {
                    shadowed.Add(aliasDecl.Identifier.ValueText)
                }
            }
        }
        return shadowed
    }

    private func TryEscapeQualifiedNamespace(rawNamespace string, out escaped string) bool {
        escaped = string.Empty
        let segments = rawNamespace.Split('.')
        if segments.Length == 0 {
            return false
        }
        let escapedSegments = List[string](segments.Length)
        for segment in segments {
            if !TryEscapeSourceIdentifier(segment, out var escapedSeg) {
                return false
            }
            escapedSegments.Add(escapedSeg)
        }
        escaped = string.Join(".", escapedSegments)
        return true
    }

    private func GetDeclaredPackageName(tree SyntaxTree) string? {
        for member in tree.Root.Members {
            if member is PackageSyntax pkg && !pkg.Identifiers.IsDefaultOrEmpty {
                return string.Join(".", pkg.Identifiers.Select((t SyntaxToken) -> t.ValueText))
            }
        }
        return nil
    }

    private func TryEscapeSourceIdentifier(name string, out escaped string) bool {
        escaped = string.Empty
        if string.IsNullOrEmpty(name) {
            return false
        }
        if !(char.IsLetter(name[0]) || name[0] == '_') {
            return false
        }
        for var i = 1; i < name.Length; i++ {
            if !(char.IsLetterOrDigit(name[i]) || name[i] == '_') {
                return false
            }
        }
        escaped = if SyntaxFacts.IsReservedIdentifier(name) {
            `$` + name
        } else {
            name
        }
        return true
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
