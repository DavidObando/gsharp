// <copyright file="CallerInfo.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Threading

/// Decoded caller-info attributes on a G# or imported CLR parameter.
internal data struct CallerInfoAttributes(
    HasCallerLineNumber bool,
    HasCallerFilePath bool,
    HasCallerMemberName bool,
    CallerArgumentExpressionParameterName string?
) : IEquatable[CallerInfoAttributes] {
    /// Gets whether the parameter carries any caller-info attribute.
    internal prop HasAny bool -> HasCallerLineNumber ||
        HasCallerFilePath ||
        HasCallerMemberName ||
        CallerArgumentExpressionParameterName != nil
}

/// Call-site context used to substitute omitted caller-info optional parameters.
internal data struct CallerInfoContext(
    Location TextLocation,
    EnclosingFunction FunctionSymbol?,
    ResolveArgumentText((string) -> string?)?
) : IEquatable[CallerInfoContext] {
    /// Gets whether this context carries a real call site.
    internal prop HasCallSite bool -> Location.Text != nil || EnclosingFunction != nil || ResolveArgumentText != nil
}

/// Resolves C# caller-info attributes for omitted optional parameters on both
/// G# declarations and imported CLR metadata (issue #6478).
internal shared class CallerInfo {
    // The compilation scopes both binding passes. Workers inherit the map, independently of body reuse.
    private let currentPathMap AsyncLocal[ImmutableArray[KeyValuePair[string, string]]] = AsyncLocal[
        ImmutableArray[KeyValuePair[string, string]]
    ]()

    internal struct PathMapScope : IDisposable {
        private let previous ImmutableArray[KeyValuePair[string, string]]

        internal init(pathMap ImmutableArray[KeyValuePair[string, string]]) {
            previous = CallerInfo.currentPathMap.Value
            CallerInfo.currentPathMap.Value = pathMap
        }

        func Dispose() {
            CallerInfo.currentPathMap.Value = previous
        }
    }

    private const CallerLineNumberFullName string = "System.Runtime.CompilerServices.CallerLineNumberAttribute"
    private const CallerFilePathFullName string = "System.Runtime.CompilerServices.CallerFilePathAttribute"
    private const CallerMemberNameFullName string = "System.Runtime.CompilerServices.CallerMemberNameAttribute"
    private const CallerArgumentExpressionFullName string = "System.Runtime.CompilerServices.CallerArgumentExpressionAttribute"
    private const BackingFieldSuffix string = ">k__BackingField"

    /// Extracts caller-info attributes from bound source attributes.
    /// @param attributes The parameter's bound attributes.
    /// @returns The decoded caller-info attributes.
    internal func FromBoundAttributes(attributes ImmutableArray[BoundAttribute]) CallerInfoAttributes {
        if attributes.IsDefaultOrEmpty {
            return default(CallerInfoAttributes)
        }
        var hasLineNumber = false
        var hasFilePath = false
        var hasMemberName = false
        var argExprParamName string? = nil
        for attribute in attributes {
            if KnownAttributes.IsCallerLineNumber(attribute) {
                hasLineNumber = true
            } else if KnownAttributes.IsCallerFilePath(attribute) {
                hasFilePath = true
            } else if KnownAttributes.IsCallerMemberName(attribute) {
                hasMemberName = true
            } else if KnownAttributes.IsCallerArgumentExpression(attribute) &&
                argExprParamName == nil &&
                attribute.GetConstructorArgument(0, "parameterName")?.Value is string parameterName {
                argExprParamName = parameterName
            }
        }
        return CallerInfoAttributes(hasLineNumber, hasFilePath, hasMemberName, argExprParamName)
    }

    /// Extracts caller-info attributes from an imported CLR parameter.
    /// @param parameter The imported parameter metadata.
    /// @returns The decoded caller-info attributes.
    internal func FromClrParameter(parameter ParameterInfo) CallerInfoAttributes {
        let attributes = RefCapabilities.SafeGetCustomAttributesData(parameter)
        if attributes.Count == 0 {
            return default(CallerInfoAttributes)
        }
        var hasLineNumber = false
        var hasFilePath = false
        var hasMemberName = false
        var argExprParamName string? = nil
        for data in attributes {
            let fullName = data.AttributeType.FullName
            if string.Equals(fullName, CallerLineNumberFullName, StringComparison.Ordinal) {
                hasLineNumber = true
            } else if string.Equals(fullName, CallerFilePathFullName, StringComparison.Ordinal) {
                hasFilePath = true
            } else if string.Equals(fullName, CallerMemberNameFullName, StringComparison.Ordinal) {
                hasMemberName = true
            } else if string.Equals(fullName, CallerArgumentExpressionFullName, StringComparison.Ordinal) &&
                argExprParamName == nil &&
                data.ConstructorArguments.Count == 1 &&
                data.ConstructorArguments[0].Value is string parameterName {
                argExprParamName = parameterName
            }
        }
        return CallerInfoAttributes(hasLineNumber, hasFilePath, hasMemberName, argExprParamName)
    }

    /// Resolves the original receiver expression text for an extension or
    /// receiver-clause call (`value?.Ext()`, `box.Value.Ext()`), walking
    /// G#'s right-associative `AccessorExpressionSyntax` chain to recover the
    /// full receiver text.
    internal func ResolveExtensionReceiverText(callSyntax CallExpressionSyntax?, receiver BoundExpression?) string? {
        if callSyntax?.Parent is AccessorExpressionSyntax accessor && object.ReferenceEquals(
            accessor.RightPart,
            callSyntax
        ) {
            return GetChainedReceiverText(accessor.LeftPart, accessor)
        }
        return if receiver?.Syntax is {} receiverSyntax {
            GetArgumentExpressionText(receiverSyntax)
        } else {
            default(string?)
        }
    }

    /// Resolves the original receiver expression text for an extension indexer
    /// access (`box[1]`, `h.Child[1]`, `h.Child[2] = v`, `box[3] = v`).
    internal func ResolveIndexerReceiverText(
        boundIndices ImmutableArray[BoundExpression],
        fallbackReceiverSyntax SyntaxNode?
    ) string? {
        if !boundIndices.IsDefaultOrEmpty {
            var node SyntaxNode? = boundIndices[0].Syntax?.Parent
            while node is ParenthesizedExpressionSyntax or
                NamedArgumentExpressionSyntax or
                RefArgumentExpressionSyntax {
                node = node?.Parent
            }
            if node is IndexExpressionSyntax indexExpr {
                var chainAnchor SyntaxNode = indexExpr
                if chainAnchor.Parent is MemberIndexAssignmentExpressionSyntax memberAssign && object.ReferenceEquals(
                    memberAssign.Target,
                    chainAnchor
                ) {
                    chainAnchor = memberAssign
                } else if chainAnchor.Parent is CompoundIndexAssignmentExpressionSyntax compoundAssign &&
                    object.ReferenceEquals(compoundAssign.Target, chainAnchor) {
                    chainAnchor = compoundAssign
                }
                return GetChainedReceiverText(indexExpr.Target, chainAnchor)
            }
            if node is IndexAssignmentExpressionSyntax indexAssign {
                return GetChainedReceiverText(indexAssign.TargetIdentifier, indexAssign)
            }
        }
        return if fallbackReceiverSyntax is {} fallback {
            GetArgumentExpressionText(fallback)
        } else {
            default(string?)
        }
    }

    private func GetChainedReceiverText(receiverLeaf SyntaxNode, chainAnchor SyntaxNode) string? {
        var chain = chainAnchor
        var start = receiverLeaf.Span.Start
        var hasOuterAccessor = false
        while chain.Parent is AccessorExpressionSyntax outer && object.ReferenceEquals(outer.RightPart, chain) {
            if outer.IsNullConditional {
                start = outer.DotToken.Span.Start + 1
                hasOuterAccessor = true
                break
            }
            start = outer.Span.Start
            chain = outer
            hasOuterAccessor = true
        }
        if !hasOuterAccessor {
            return GetArgumentExpressionText(receiverLeaf)
        }
        let span = TextSpan.FromBounds(start, receiverLeaf.Span.End)
        return receiverLeaf.SyntaxTree.Text.ToString(span).Trim()
    }

    /// Builds caller-info context for a G# call with parameter-ordered argument syntax.
    internal func ForUserCall(
        location TextLocation,
        enclosingFunction FunctionSymbol?,
        parameters ImmutableArray[ParameterSymbol],
        parameterSyntax []ExpressionSyntax?,
        parameterOffset int32 = 0,
        receiverText string? = nil,
        receiverCallSyntax CallExpressionSyntax? = nil,
        receiverExpression BoundExpression? = nil
    ) CallerInfoContext -> CallerInfoContext(
        location,
        enclosingFunction,
        (targetName string) -> {
            if parameterOffset == 1 && parameters.Length > 0 && string.Equals(
                parameters[0].Name,
                targetName,
                StringComparison.Ordinal
            ) {
                return receiverText ?? ResolveExtensionReceiverText(receiverCallSyntax, receiverExpression)
            }
            for var i = parameterOffset; i < parameters.Length; i++ {
                if !string.Equals(parameters[i].Name, targetName, StringComparison.Ordinal) {
                    continue
                }
                let syntaxIndex = i - parameterOffset
                return if syntaxIndex >= 0 &&
                    syntaxIndex < parameterSyntax.Length &&
                    parameterSyntax[syntaxIndex] is {} argSyntax {
                    GetArgumentExpressionText(argSyntax)
                } else {
                    default(string?)
                }
            }
            return default(string?)
        }
    )

    /// Builds caller-info context for a G# call with positional argument syntax.
    internal func ForPositionalUserCall(
        location TextLocation,
        enclosingFunction FunctionSymbol?,
        parameters ImmutableArray[ParameterSymbol],
        argumentSyntaxAt((int32) -> ExpressionSyntax?)?,
        suppliedCount int32
    ) CallerInfoContext -> CallerInfoContext(
        location,
        enclosingFunction,
        if argumentSyntaxAt == nil {
            default(((string) -> string?)?)
        } else {
            (targetName string) -> {
                let limit = Math.Min(suppliedCount, parameters.Length)
                for var i = 0; i < limit; i++ {
                    if string.Equals(parameters[i].Name, targetName, StringComparison.Ordinal) {
                        return if argumentSyntaxAt(i) is {} argSyntax {
                            GetArgumentExpressionText(argSyntax)
                        } else {
                            default(string?)
                        }
                    }
                }
                return default(string?)
            }
        }
    )

    /// Builds caller-info context for an imported CLR call.
    internal func ForClrCall(
        location TextLocation,
        enclosingFunction FunctionSymbol?,
        parameters []ParameterInfo,
        sourceArguments SeparatedSyntaxList[ExpressionSyntax],
        parameterMapping ImmutableArray[int32] = default(ImmutableArray[int32]),
        receiverArgCount int32 = 0,
        receiverText string? = nil,
        receiverCallSyntax CallExpressionSyntax? = nil,
        receiverExpression BoundExpression? = nil
    ) CallerInfoContext -> CallerInfoContext(
        location,
        enclosingFunction,
        (targetName string) -> {
            var targetSlot = -1
            for var i = 0; i < parameters.Length; i++ {
                if string.Equals(parameters[i].Name, targetName, StringComparison.Ordinal) {
                    targetSlot = i
                    break
                }
            }
            if targetSlot < 0 {
                return default(string?)
            }
            if receiverArgCount == 1 && targetSlot == 0 {
                return receiverText ?? ResolveExtensionReceiverText(receiverCallSyntax, receiverExpression)
            }
            if parameterMapping.IsDefault {
                let argIndex = targetSlot - receiverArgCount
                return if argIndex >= 0 && argIndex < sourceArguments.Count {
                    GetArgumentExpressionText(sourceArguments[argIndex])
                } else {
                    default(string?)
                }
            }
            for var sourceIndex = 0; sourceIndex < parameterMapping.Length; sourceIndex++ {
                if parameterMapping[sourceIndex] != targetSlot {
                    continue
                }
                if receiverArgCount == 1 && sourceIndex == 0 {
                    return receiverText ?? ResolveExtensionReceiverText(receiverCallSyntax, receiverExpression)
                }
                let argIndex = sourceIndex - receiverArgCount
                return if argIndex >= 0 && argIndex < sourceArguments.Count {
                    GetArgumentExpressionText(sourceArguments[argIndex])
                } else {
                    default(string?)
                }
            }
            return default(string?)
        }
    )

    /// Builds caller-info context for an imported CLR call with positional argument syntax.
    internal func ForPositionalClrCall(
        location TextLocation,
        enclosingFunction FunctionSymbol?,
        parameters []ParameterInfo,
        argumentSyntaxAt((int32) -> ExpressionSyntax?)?,
        suppliedCount int32,
        receiverText string? = nil,
        resolveReceiverText(() -> string?)? = nil
    ) CallerInfoContext -> CallerInfoContext(
        location,
        enclosingFunction,
        if argumentSyntaxAt == nil && receiverText == nil && resolveReceiverText == nil {
            default(((string) -> string?)?)
        } else {
            (targetName string) -> {
                if (receiverText != nil || resolveReceiverText != nil) && parameters.Length > 0 && string.Equals(
                    parameters[0].Name,
                    targetName,
                    StringComparison.Ordinal
                ) {
                    if (receiverText ?? resolveReceiverText?()) is {} resolved {
                        return resolved
                    }
                }
                if argumentSyntaxAt == nil {
                    return default(string?)
                }
                let limit = Math.Min(suppliedCount, parameters.Length)
                for var i = 0; i < limit; i++ {
                    if string.Equals(parameters[i].Name, targetName, StringComparison.Ordinal) {
                        return if argumentSyntaxAt(i) is {} argSyntax {
                            GetArgumentExpressionText(argSyntax)
                        } else {
                            default(string?)
                        }
                    }
                }
                return default(string?)
            }
        }
    )

    /// Computes the C# caller member name for the active enclosing function.
    internal func GetCallerMemberName(function FunctionSymbol?) string {
        if function == nil {
            return string.Empty
        }
        if function.CallerMemberName is {} explicitName {
            return explicitName
        }
        if function.AssociatedSymbol is PropertySymbol property {
            if property.IsIndexer {
                if KnownAttributes.TryGetIndexerName(property.Attributes, out var indexerName) {
                    return indexerName
                }
                return "Item"
            }
            return property.Name
        }
        if function.IsTopLevelEntryPoint {
            return "<Main>$"
        }
        if function.IsStaticInitializer {
            return ".cctor"
        }
        return function.Name
    }

    /// Maps a field symbol name (including auto-property backing fields) to its
    /// source-level caller member name.
    internal func GetFieldInitializerMemberName(fieldName string) string {
        if fieldName.StartsWith("<", StringComparison.Ordinal) && fieldName.EndsWith(
            BackingFieldSuffix,
            StringComparison.Ordinal
        ) &&
            fieldName.Length > BackingFieldSuffix.Length +
            1 {
            return fieldName.Substring(1, fieldName.Length - BackingFieldSuffix.Length - 1)
        }
        return fieldName
    }

    /// Substitutes a caller-info argument when an optional parameter carries an
    /// applicable caller-info attribute, following C# precedence:
    /// CallerLineNumber > CallerFilePath > CallerMemberName > CallerArgumentExpression.
    internal func TryCreateArgument(
        attributes CallerInfoAttributes,
        omittedParameterName string?,
        targetType TypeSymbol,
        callerInfo CallerInfoContext
    ) BoundExpression? {
        if !attributes.HasAny || !callerInfo.HasCallSite {
            return nil
        }
        if attributes.HasCallerLineNumber &&
            callerInfo.Location.Text != nil &&
            TryCreateLineNumberArgument(callerInfo.Location.StartLine + 1, targetType) is {} lineArgument {
            return lineArgument
        }
        if attributes.HasCallerFilePath &&
            callerInfo.Location.Text != nil &&
            TryCreateStringArgument(
                SourcePathMapper.MapPath(callerInfo.Location.FileName ?? string.Empty, currentPathMap.Value),
                targetType
            ) is {} filePathArgument {
            return filePathArgument
        }
        if attributes.HasCallerMemberName &&
            TryCreateStringArgument(
                GetCallerMemberName(callerInfo.EnclosingFunction),
                targetType
            ) is {} memberArgument {
            return memberArgument
        }
        if attributes.CallerArgumentExpressionParameterName is {} targetParameterName && !string.Equals(
            targetParameterName,
            omittedParameterName,
            StringComparison.Ordinal
        ) &&
            callerInfo.ResolveArgumentText?(targetParameterName) is {} expressionText &&
            TryCreateStringArgument(expressionText, targetType) is {} exprArgument {
            return exprArgument
        }
        return nil
    }

    /// Extracts the trimmed argument expression text per C# CallerArgumentExpression rules.
    internal func GetArgumentExpressionText(syntax SyntaxNode) string? {
        if syntax is not ExpressionSyntax expressionSyntax {
            return syntax.SyntaxTree.Text.ToString(syntax.Span).Trim()
        }
        var current ExpressionSyntax = switch expressionSyntax {
            case named is NamedArgumentExpressionSyntax: named.Expression
            case namedTuple is NamedTupleElementSyntax: namedTuple.Expression
            default: expressionSyntax
        }
        if current is RefArgumentExpressionSyntax refArg {
            if refArg.Expression is {} inner {
                current = inner
            } else if refArg.IsInlineDeclaration {
                let startToken = refArg.DeclarationKeyword ?? refArg.DiscardToken
                if startToken == nil {
                    return nil
                }
                let span = TextSpan.FromBounds(startToken.Span.Start, refArg.Span.End)
                return refArg.SyntaxTree.Text.ToString(span).Trim()
            } else {
                return nil
            }
        }
        while current is ParenthesizedExpressionSyntax parenthesized {
            current = parenthesized.Expression
        }
        return current.SyntaxTree.Text.ToString(current.Span).Trim()
    }

    private func CanConvertCallerInfo(sourceType TypeSymbol, targetType TypeSymbol) bool {
        if targetType == TypeSymbol.Error || targetType == TypeSymbol.Void || NativeProtocolMetadata.IsProtocol(
            targetType.UnwrapAnyNullability()
        ) {
            return false
        }
        let conversion = Conversion.Classify(sourceType, targetType)
        return conversion.Exists &&
            (conversion.IsIdentity || conversion.IsImplicit) &&
            !conversion.IsStructuralProjection
    }

    private func IsReadOnlyCharSpan(targetType TypeSymbol) bool -> BindingAuxHandleQueries.IsReadOnlyCharSpan(
        targetType
    )

    private func TryCreateStringArgument(text string, targetType TypeSymbol) BoundExpression? {
        if CanConvertCallerInfo(TypeSymbol.String, targetType) {
            if targetType.StripToBareShape() == TypeSymbol.String {
                return BoundLiteralExpression(nil, text, targetType)
            }
            return BoundConversionExpression(nil, targetType, BoundLiteralExpression(nil, text, TypeSymbol.String))
        }
        if IsReadOnlyCharSpan(targetType) && ClrOperatorResolution.TryResolveConversionForTypes(
            TypeSymbol.String,
            targetType,
            allowExplicit: false,
            out var convMethod,
            out _
        ) &&
            BoundClrConversionCallExpression.CanApplyImplicitClrConversion(TypeSymbol.String, targetType, convMethod) {
            return BoundClrConversionCallExpression(
                nil,
                BoundLiteralExpression(nil, text, TypeSymbol.String),
                convMethod,
                targetType
            )
        }
        return nil
    }

    private func TryCreateLineNumberArgument(lineNumber int32, targetType TypeSymbol) BoundExpression? {
        if CanConvertCallerInfo(TypeSymbol.Int32, targetType) {
            let valueType = if targetType.TryGetValueNullableUnderlying(out var underlying) {
                underlying
            } else {
                targetType
            }
            let valueTypeName = if MetadataTypeSymbolQueries.TryGetFullName(valueType, out var resolvedName) {
                resolvedName
            } else {
                default(string?)
            }
            let converted BoundExpression = switch valueTypeName {
                case "System.Int32": BoundLiteralExpression(nil, lineNumber, valueType)
                case "System.Int64": BoundLiteralExpression(nil, cast[int64](lineNumber), valueType)
                case "System.Single": BoundLiteralExpression(nil, cast[float32](lineNumber), valueType)
                case "System.Double": BoundLiteralExpression(nil, cast[float64](lineNumber), valueType)
                case "System.Decimal": BoundLiteralExpression(nil, cast[decimal](lineNumber), valueType)
                default: BoundConversionExpression(
                    nil,
                    valueType,
                    BoundLiteralExpression(nil, lineNumber, TypeSymbol.Int32)
                )
            }
            return if object.ReferenceEquals(valueType, targetType) {
                converted
            } else {
                BoundConversionExpression(nil, targetType, converted)
            }
        }
        let maxIntLiteral = BoundLiteralExpression(nil, int32.MaxValue, TypeSymbol.Int32)
        let intLiteral = BoundLiteralExpression(nil, lineNumber, TypeSymbol.Int32)
        if targetType != TypeSymbol.Error && targetType != TypeSymbol.Void && ExpressionBinder.TryAdaptConstantInteger(
            maxIntLiteral,
            targetType,
            out _,
            out _
        ) &&
            ExpressionBinder.TryAdaptConstantInteger(
                intLiteral,
                targetType,
                out var adaptedValue,
                out var integerType
            ) {
            let adapted = BoundLiteralExpression(nil, adaptedValue, integerType)
            return if object.ReferenceEquals(integerType, targetType) {
                cast[BoundExpression](adapted)
            } else {
                cast[BoundExpression](BoundConversionExpression(nil, targetType, adapted))
            }
        }
        return nil
    }
}
