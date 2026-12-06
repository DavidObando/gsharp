// <copyright file="DiagnosticPayloads.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Symbols.Display
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Reflection
import System.Text

/// Builds deterministic (cref:Diagnostic.Properties) bags for structured binding diagnostics.
internal shared class DiagnosticPayloads {
    /// Resolves the full receiver span in the diagnostic's source text.
    /// @param memberNode The failing member or call syntax node, when available.
    /// @param receiverSyntax The immediate receiver syntax node, when known.
    /// @param receiverStart The start offset of a chained receiver, when earlier than [`receiverSyntax`](paramref).
    /// @param diagnosticText The source text that owns the diagnostic location.
    /// @returns The receiver span when it belongs to the same source text, or `null`.
    func ResolveReceiverSpan(
        memberNode SyntaxNode?,
        receiverSyntax SyntaxNode? = nil,
        receiverStart int32? = nil,
        diagnosticText SourceText? = nil
    ) TextSpan? {
        if receiverStart == nil &&
            memberNode != nil &&
            memberNode.Parent is AccessorExpressionSyntax immediate &&
            object.ReferenceEquals(immediate.RightPart, memberNode) {
            let tree = immediate.SyntaxTree
            if diagnosticText == nil || object.ReferenceEquals(tree.Text, diagnosticText) {
                var outermost SyntaxNode = immediate
                while outermost.Parent is AccessorExpressionSyntax parentAccessor && object.ReferenceEquals(
                    parentAccessor.RightPart,
                    outermost
                ) {
                    outermost = parentAccessor
                }
                let start = outermost.Span.Start
                let end = immediate.LeftPart.Span.End
                if start >= 0 && start <= end && end <= tree.Text.Length {
                    return TextSpan.FromBounds(start, end)
                }
            }
        }
        if receiverSyntax != nil {
            let tree = receiverSyntax.SyntaxTree
            if diagnosticText == nil || object.ReferenceEquals(tree.Text, diagnosticText) {
                let start = receiverStart ?? receiverSyntax.Span.Start
                let end = receiverSyntax.Span.End
                if start >= 0 && start <= end && end <= tree.Text.Length {
                    return TextSpan.FromBounds(start, end)
                }
            }
        }
        if receiverStart != nil &&
            memberNode != nil &&
            memberNode.Parent is AccessorExpressionSyntax fallbackImmediate &&
            object.ReferenceEquals(fallbackImmediate.RightPart, memberNode) {
            let tree = fallbackImmediate.SyntaxTree
            if diagnosticText == nil || object.ReferenceEquals(tree.Text, diagnosticText) {
                var outermost SyntaxNode = fallbackImmediate
                while outermost.Parent is AccessorExpressionSyntax parentAccessor && object.ReferenceEquals(
                    parentAccessor.RightPart,
                    outermost
                ) {
                    outermost = parentAccessor
                }
                let start = outermost.Span.Start
                let end = fallbackImmediate.LeftPart.Span.End
                if start >= 0 && start <= end && end <= tree.Text.Length {
                    return TextSpan.FromBounds(start, end)
                }
            }
        }
        return nil
    }

    /// Builds the structured payload for a GS0158 missing-member diagnostic.
    /// @param memberName The missing member name.
    /// @param receiverSpan The receiver span in source text, when available.
    /// @param receiverType The receiver type symbol, when available.
    /// @param clrReceiverType The reflected receiver type when no type symbol is available.
    /// @returns The immutable property bag.
    func ForMissingMember(
        memberName string,
        receiverSpan TextSpan? = nil,
        receiverType TypeSymbol? = nil,
        clrReceiverType Type? = nil
    ) ImmutableDictionary[string, string?] -> ForMissingReceiverSymbol(
        memberName,
        receiverSpan,
        receiverType,
        clrReceiverType
    )

    /// Builds the structured payload for a GS0159 missing-function diagnostic.
    /// @param functionName The missing function or method name.
    /// @param receiverSpan The receiver span in source text, when available.
    /// @param receiverType The receiver type symbol, when available.
    /// @param clrReceiverType The reflected receiver type when no type symbol is available.
    /// @returns The immutable property bag.
    func ForMissingFunction(
        functionName string,
        receiverSpan TextSpan? = nil,
        receiverType TypeSymbol? = nil,
        clrReceiverType Type? = nil
    ) ImmutableDictionary[string, string?] -> ForMissingReceiverSymbol(
        functionName,
        receiverSpan,
        receiverType,
        clrReceiverType
    )

    /// Builds the structured payload for a GS0125 or GS0130 unknown-name diagnostic.
    /// @param name The unresolved identifier name.
    /// @param location The diagnostic location.
    /// @param boundScope The active lexical scope, when available.
    /// @param currentFunction The enclosing function or method, when available.
    /// @returns The immutable property bag.
    func ForUnknownNameInScope(
        name string,
        location TextLocation,
        boundScope BoundScope? = nil,
        currentFunction FunctionSymbol? = nil
    ) ImmutableDictionary[string, string?] {
        let builder = ImmutableDictionary.CreateBuilder[string, string?]()
        if !string.IsNullOrEmpty(name) {
            builder[DiagnosticPropertyKeys.MissingName] = name
        }
        builder[DiagnosticPropertyKeys.LookupPosition] = location.Span.Start.ToString(CultureInfo.InvariantCulture)
        if currentFunction != nil && !IsSyntheticFunction(currentFunction) {
            let isCtor = IsConstructor(currentFunction)
            let owner TypeSymbol? = GetSourceMethodOwner(currentFunction)
            let scopeKind = if isCtor {
                "Constructor"
            } else if owner != nil {
                "Method"
            } else {
                "Function"
            }
            builder[DiagnosticPropertyKeys.ScopeKind] = scopeKind
            let enclosingDisplay = FormatScopeFunctionName(currentFunction, owner, isCtor)
            if !string.IsNullOrEmpty(enclosingDisplay) {
                builder[DiagnosticPropertyKeys.EnclosingScope] = enclosingDisplay
            }
            if SymbolDocumentationIdProvider.GetDocumentationId(
                function: currentFunction.OriginalDefinition ?? currentFunction
            ) is {Length: > 0} docId {
                builder[DiagnosticPropertyKeys.EnclosingScopeId] = docId
            }
        } else if currentFunction != nil && !currentFunction.IsTopLevelEntryPoint && currentFunction.Name.StartsWith(
            "<lambda",
            StringComparison.Ordinal
        ) {
            builder[DiagnosticPropertyKeys.ScopeKind] = "Function"
            let lexicalOwner TypeSymbol? = currentFunction.LexicalEnclosingType ?? GetSourceMethodOwner(currentFunction)
            if lexicalOwner != nil && lexicalOwner != TypeSymbol.Error {
                builder[DiagnosticPropertyKeys.EnclosingScope] = FormatTypeDisplay(lexicalOwner)
                if GetTypeId(lexicalOwner) is {Length: > 0} lexicalDocId {
                    builder[DiagnosticPropertyKeys.EnclosingScopeId] = lexicalDocId
                }
            } else if ResolvePackageName(currentFunction, boundScope) is {Length: > 0} lambdaPackage {
                builder[DiagnosticPropertyKeys.EnclosingScope] = lambdaPackage
                builder[DiagnosticPropertyKeys.EnclosingScopeId] = "N:$lambdaPackage"
            }
        } else {
            let enclosingType TypeSymbol? = (
                if currentFunction != nil {
                    GetSourceMethodOwner(currentFunction) ?? currentFunction.LexicalEnclosingType
                } else {
                    default(TypeSymbol?)
                }
            ) ??
                (boundScope?.TryLookupSymbol("this") as VariableSymbol)?.Type
            if enclosingType != nil && enclosingType != TypeSymbol.Error {
                builder[DiagnosticPropertyKeys.ScopeKind] = "Type"
                builder[DiagnosticPropertyKeys.EnclosingScope] = FormatTypeDisplay(enclosingType)
                if GetTypeId(enclosingType) is {Length: > 0} typeDocId {
                    builder[DiagnosticPropertyKeys.EnclosingScopeId] = typeDocId
                }
            } else if ResolvePackageName(currentFunction, boundScope) is {Length: > 0} packageName {
                builder[DiagnosticPropertyKeys.ScopeKind] = "Package"
                builder[DiagnosticPropertyKeys.EnclosingScope] = packageName
                builder[DiagnosticPropertyKeys.EnclosingScopeId] = "N:$packageName"
            } else {
                builder[DiagnosticPropertyKeys.ScopeKind] = "Global"
            }
        }
        return builder.ToImmutable()
    }

    /// Builds the structured payload for a GS0154 argument-type-mismatch diagnostic.
    /// @param parameterName The target parameter name.
    /// @param expectedType The expected parameter type.
    /// @param actualType The actual argument type, when known as a symbol.
    /// @param actualDescription The actual argument description when no type symbol is supplied.
    /// @param context The enclosing call diagnostic context, when available.
    /// @returns The immutable property bag.
    func ForArgumentTypeMismatch(
        parameterName string,
        expectedType TypeSymbol?,
        actualType TypeSymbol? = nil,
        actualDescription string? = nil,
        context DiagnosticBag.CallDiagnosticContext? = nil
    ) ImmutableDictionary[string, string?] {
        let builder = ImmutableDictionary.CreateBuilder[string, string?]()
        if !string.IsNullOrEmpty(parameterName) {
            builder[DiagnosticPropertyKeys.ParameterName] = parameterName
        }
        if expectedType != nil && expectedType != TypeSymbol.Error {
            builder[DiagnosticPropertyKeys.ExpectedType] = FormatArgumentTypeDisplay(expectedType)
        }
        if actualType != nil && actualType != TypeSymbol.Error {
            builder[DiagnosticPropertyKeys.ActualType] = FormatArgumentTypeDisplay(actualType)
        } else if !string.IsNullOrEmpty(actualDescription) {
            builder[DiagnosticPropertyKeys.ActualType] = actualDescription
        }
        if context is {} callCtx {
            if !string.IsNullOrEmpty(callCtx.CalleeName) {
                builder[DiagnosticPropertyKeys.CalleeName] = StripGenericArity(callCtx.CalleeName)
            }
            let calleeDisplay = FormatCalleeDisplay(callCtx)
            if !string.IsNullOrEmpty(calleeDisplay) {
                builder[DiagnosticPropertyKeys.CalleeDisplay] = calleeDisplay
            }
            let calleeId = GetCalleeId(callCtx)
            if !string.IsNullOrEmpty(calleeId) {
                builder[DiagnosticPropertyKeys.CalleeSymbolId] = calleeId
            }
            let candidates = FormatCandidateOverloads(callCtx, calleeDisplay)
            if !string.IsNullOrEmpty(candidates) {
                builder[DiagnosticPropertyKeys.CandidateOverloads] = candidates
            }
            AddReceiverProperties(builder, callCtx.ReceiverSpan, callCtx.ReceiverType, callCtx.ClrReceiverType)
        }
        return builder.ToImmutable()
    }

    private func ForMissingReceiverSymbol(
        missingName string,
        receiverSpan TextSpan?,
        receiverType TypeSymbol?,
        clrReceiverType Type?
    ) ImmutableDictionary[string, string?] {
        let builder = ImmutableDictionary.CreateBuilder[string, string?]()
        if !string.IsNullOrEmpty(missingName) {
            builder[DiagnosticPropertyKeys.MissingName] = missingName
        }
        AddReceiverProperties(builder, receiverSpan, receiverType, clrReceiverType)
        return builder.ToImmutable()
    }

    private func AddReceiverProperties(
        builder ImmutableDictionary[string, string?].Builder,
        receiverSpan TextSpan?,
        receiverType TypeSymbol?,
        clrReceiverType Type?
    ) {
        if receiverSpan is {} span {
            builder[DiagnosticPropertyKeys.ReceiverSpanStart] = span.Start.ToString(CultureInfo.InvariantCulture)
            builder[DiagnosticPropertyKeys.ReceiverSpanLength] = span.Length.ToString(CultureInfo.InvariantCulture)
        }
        if receiverType != nil && receiverType != TypeSymbol.Error && receiverType != TypeSymbol.Null {
            builder[DiagnosticPropertyKeys.ReceiverType] = FormatTypeDisplay(receiverType)
            if GetTypeId(receiverType) is {Length: > 0} typeId {
                builder[DiagnosticPropertyKeys.ReceiverTypeId] = typeId
            }
        } else if clrReceiverType != nil {
            builder[DiagnosticPropertyKeys.ReceiverType] = SymbolDisplay.ToTypeDisplayString(clrReceiverType)
            let clrId = DocumentationIdProvider.GetDocumentationId(clrReceiverType)
            if !string.IsNullOrEmpty(clrId) {
                builder[DiagnosticPropertyKeys.ReceiverTypeId] = clrId
            }
        }
    }

    internal func FormatTypeDisplay(type TypeSymbol) string -> if object.ReferenceEquals(type, TypeSymbol.Null) {
        "nil"
    } else {
        SymbolDisplay.ToTypeDisplayString(type)
    }

    private func FormatArgumentTypeDisplay(type TypeSymbol) string -> if object.ReferenceEquals(type, TypeSymbol.Null) {
        "nil"
    } else {
        SymbolDisplay.FormatTypeWithInnerNullability(type)
    }

    internal func GetTypeId(type TypeSymbol?) string? {
        if type == nil || type == TypeSymbol.Error || type == TypeSymbol.Null {
            return nil
        }
        let unwrapped = PlatformTypeSymbol.StripTopLevel(type)
        if unwrapped is NullabilityAnnotatedTypeSymbol annotated {
            return GetTypeId(annotated.BaseType)
        }
        if unwrapped is NullableTypeSymbol nullable {
            if NullableLifting.IsAnyValueTypeNullable(nullable) {
                return "T:System.Nullable`1"
            }
            return GetTypeId(nullable.UnderlyingType)
        }
        if SymbolDocumentationIdProvider.GetDocumentationId(type: unwrapped) is {Length: > 0} sourceDocId {
            return sourceDocId
        }
        if unwrapped is ImportedTypeSymbol imported {
            let clr = imported.OpenDefinition ?? imported.Type ?? imported.ClrType
            if clr != nil {
                return DocumentationIdProvider.GetDocumentationId(clr)
            }
        }
        if unwrapped.ClrType is {} clrType {
            return DocumentationIdProvider.GetDocumentationId(clrType)
        }
        return nil
    }

    private func IsSyntheticFunction(function FunctionSymbol) bool -> function.IsTopLevelEntryPoint ||
        (function.Declaration == nil && function.Name.Length > 0 && function.Name[0] == '<')

    private func ResolvePackageName(
        currentFunction FunctionSymbol?,
        boundScope BoundScope?
    ) string? -> if !string.IsNullOrEmpty(currentFunction?.Package?.Name) {
        currentFunction!!.Package!!.Name
    } else {
        boundScope?.GetCurrentDeclaringPackageName()
    }

    private func IsConstructor(function FunctionSymbol) bool -> string.Equals(
        function.Name,
        ".ctor",
        StringComparison.Ordinal
    ) ||
        string.Equals(function.Name, ".cctor", StringComparison.Ordinal)

    private func FormatScopeFunctionName(function FunctionSymbol, owner TypeSymbol?, isCtor bool) string {
        let name = if isCtor {
            "init"
        } else {
            function.Name
        }
        if owner != nil {
            return "${FormatTypeDisplay(owner)}.$name"
        }
        if !string.IsNullOrEmpty(function.Package?.Name) {
            return "${function.Package!!.Name}.$name"
        }
        return name
    }

    private func FormatCalleeDisplay(context DiagnosticBag.CallDiagnosticContext) string? {
        if context.CalleeFunction is {} function {
            return FormatFunctionSignature(function, context.SourceTypeSubstitution)
        }
        if context.CalleeMethod is {} method {
            return FormatMethodBaseSignature(
                method,
                context.SymbolicDeclaringType ?? context.ReceiverType,
                context.SymbolicMethodTypeArguments
            )
        }
        if context.CalleeProperty is {} property {
            return FormatIndexerSignature(property, context.CalleePropertyOwner)
        }
        if context.CalleeType is StructSymbol primaryStruct && primaryStruct.HasPrimaryConstructor {
            return FormatPrimaryConstructorSignature(primaryStruct)
        }
        if context.CalleeType is {} calleeType && calleeType != TypeSymbol.Error {
            return FormatTypeDisplay(calleeType)
        }
        return nil
    }

    private func GetSourceMethodOwner(function FunctionSymbol) TypeSymbol? -> function.ReceiverType ??
        function.StaticOwnerType ??
        function.ContainingType

    private func GetCalleeId(context DiagnosticBag.CallDiagnosticContext) string? {
        if (
            context.CalleeIdentityFunction ?? context.CalleeFunction?.OriginalDefinition ?? context.CalleeFunction
        ) is {} function {
            return SymbolDocumentationIdProvider.GetDocumentationId(function: function)
        }
        if context.CalleeMethod is {} method {
            let idMethod MethodBase = if method is MethodInfo{
                IsGenericMethod: true,
                IsGenericMethodDefinition: false
            } constructedMethod {
                constructedMethod.GetGenericMethodDefinition()
            } else {
                method
            }
            return DocumentationIdProvider.GetDocumentationId(idMethod)
        }
        if context.CalleeProperty is {} property {
            let idProperty = property.OriginalDefinition ?? property
            let declaringOwner TypeSymbol? = idProperty.ContainingType ??
                idProperty.GetterSymbol?.ReceiverType ??
                idProperty.GetterSymbol?.StaticOwnerType ??
                idProperty.GetterSymbol?.ContainingType ??
                idProperty.SetterSymbol?.ReceiverType ??
                idProperty.SetterSymbol?.StaticOwnerType ??
                idProperty.SetterSymbol?.ContainingType ??
                context.CalleePropertyOwner
            let ownerForId = switch declaringOwner {
                case ownerStruct is StructSymbol: cast[TypeSymbol](ownerStruct.Definition ?? ownerStruct)
                case ownerInterface is InterfaceSymbol: cast[TypeSymbol](ownerInterface.Definition ?? ownerInterface)
                default: declaringOwner
            }
            return SymbolDocumentationIdProvider.GetDocumentationId(cast[Symbol](idProperty), ownerForId)
        }
        if context.CalleeType is StructSymbol primaryStruct && primaryStruct.HasPrimaryConstructor {
            let definition = primaryStruct.Definition ?? primaryStruct
            let syntheticCtor = FunctionSymbol(
                ".ctor",
                definition.PrimaryConstructorParameters,
                TypeSymbol.Void,
                nil,
                nil,
                Accessibility.Public,
                definition
            )
            return SymbolDocumentationIdProvider.GetDocumentationId(function: syntheticCtor)
        }
        if context.CalleeType is {} calleeType {
            return GetTypeId(calleeType)
        }
        return nil
    }

    private func FormatCandidateOverloads(context DiagnosticBag.CallDiagnosticContext, calleeDisplay string?) string? {
        let seen = HashSet[string](StringComparer.Ordinal)
        let list = List[string]()
        if !context.FunctionCandidates.IsDefaultOrEmpty {
            for candidate in context.FunctionCandidates {
                let signature = FormatFunctionSignature(candidate, context.SourceTypeSubstitution)
                if seen.Add(signature) {
                    list.Add(signature)
                }
            }
        } else if context.CalleeFunction is {} calleeFn {
            AddSiblingMemberCandidates(calleeFn, context.SourceTypeSubstitution, seen, list)
        }
        let declaringType = context.SymbolicDeclaringType ?? context.ReceiverType
        if context.MethodCandidates != nil {
            for candidate in context.MethodCandidates {
                let signature = FormatMethodBaseSignature(candidate, declaringType, context.SymbolicMethodTypeArguments)
                if seen.Add(signature) {
                    list.Add(signature)
                }
            }
        } else if context.CalleeMethod is {} calleeMethod {
            AddSiblingClrMethodCandidates(calleeMethod, declaringType, context.SymbolicMethodTypeArguments, seen, list)
        }
        if list.Count == 0 && !string.IsNullOrEmpty(calleeDisplay) {
            list.Add(calleeDisplay)
        }
        if list.Count == 0 {
            return nil
        }
        list.Sort(StringComparer.Ordinal)
        return string.Join("\n", list)
    }

    private func AddSiblingClrMethodCandidates(
        calleeMethod MethodBase,
        declaringType TypeSymbol?,
        symbolicMethodTypeArguments ImmutableArray[TypeSymbol?],
        seen HashSet[string],
        list List[string]
    ) {
        if calleeMethod.DeclaringType is not{} ownerClr {
            return
        }
        if calleeMethod.IsConstructor {
            let flags = BindingFlags.Public |
            (
                if calleeMethod.IsStatic {
                    BindingFlags.Static
                } else {
                    BindingFlags.Instance
                }
            )
            for ctor in ClrTypeUtilities.SafeGetConstructors(ownerClr, flags) {
                let sig = FormatMethodBaseSignature(ctor, declaringType, default(ImmutableArray[TypeSymbol?]))
                if seen.Add(sig) {
                    list.Add(sig)
                }
            }
            return
        }
        let flags = BindingFlags.Public |
        (
            if calleeMethod.IsStatic {
                BindingFlags.Static
            } else {
                BindingFlags.Instance
            }
        )
        for candidate in ClrTypeUtilities.SafeGetMethods(ownerClr, flags) {
            if !string.Equals(candidate.Name, calleeMethod.Name, StringComparison.Ordinal) {
                continue
            }
            let sig = FormatMethodBaseSignature(candidate, declaringType, symbolicMethodTypeArguments)
            if seen.Add(sig) {
                list.Add(sig)
            }
        }
    }

    private func AddSiblingMemberCandidates(
        function FunctionSymbol,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]?,
        seen HashSet[string],
        list List[string]
    ) {
        let owner = GetSourceMethodOwner(function)
        if IsConstructor(function) {
            if owner is StructSymbol ctorOwner {
                for ctor in ctorOwner.EffectiveExplicitConstructors {
                    let sig = FormatFunctionSignature(ctor.Function, substitution)
                    if seen.Add(sig) {
                        list.Add(sig)
                    }
                }
            }
            return
        }
        if function.StaticOwnerType is StructSymbol staticOwner {
            for sibling in TypeMemberModel.GetMethods(
                staticOwner,
                function.Name,
                MemberQuery.InheritedStatic(MemberKinds.Method)
            ) {
                let sig = FormatFunctionSignature(sibling, substitution)
                if seen.Add(sig) {
                    list.Add(sig)
                }
            }
            return
        }
        if function.StaticOwnerType is InterfaceSymbol staticIfaceOwner {
            for sibling in TypeMemberModel.GetMethods(
                staticIfaceOwner,
                function.Name,
                MemberQuery.Static(MemberKinds.Method)
            ) {
                let sig = FormatFunctionSignature(sibling, substitution)
                if seen.Add(sig) {
                    list.Add(sig)
                }
            }
            return
        }
        if owner is StructSymbol instanceOwner {
            for sibling in TypeMemberModel.GetMethods(
                instanceOwner,
                function.Name,
                MemberQuery.Instance(MemberKinds.Method)
            ) {
                let sig = FormatFunctionSignature(sibling, substitution)
                if seen.Add(sig) {
                    list.Add(sig)
                }
            }
        } else if owner is InterfaceSymbol ifaceOwner {
            for sibling in TypeMemberModel.GetMethods(
                ifaceOwner,
                function.Name,
                MemberQuery.Instance(MemberKinds.Method)
            ) {
                let sig = FormatFunctionSignature(sibling, substitution)
                if seen.Add(sig) {
                    list.Add(sig)
                }
            }
        }
    }

    private func FormatPrimaryConstructorSignature(structSymbol StructSymbol) string {
        let builder = StringBuilder()
        builder.Append(FormatTypeDisplay(structSymbol)).Append(".init(")
        let parameters = structSymbol.PrimaryConstructorParameters
        for var i = 0; i < parameters.Length; i++ {
            if i > 0 {
                builder.Append(", ")
            }
            let parameter = parameters[i]
            AppendRefKindPrefix(builder, parameter.RefKind)
            if parameter.IsVariadic {
                builder.Append("...")
                let variadicType = if parameter.Type is SliceTypeSymbol sliceParam {
                    sliceParam.ElementType
                } else {
                    parameter.Type
                }
                builder.Append(
                    if variadicType != nil {
                        FormatTypeDisplay(variadicType)
                    } else {
                        "?"
                    }
                )
            } else {
                builder.Append(
                    if parameter.Type != nil {
                        FormatTypeDisplay(parameter.Type)
                    } else {
                        "?"
                    }
                )
            }
        }
        builder.Append(')')
        return builder.ToString()
    }

    private func FormatSourceOwner(owner TypeSymbol, substitution Dictionary[TypeParameterSymbol, TypeSymbol]?) string {
        if substitution == nil || substitution.Count == 0 {
            return FormatTypeDisplay(owner)
        }
        if owner is StructSymbol ownerStruct &&
            (ownerStruct.Definition == nil || object.ReferenceEquals(ownerStruct.Definition, ownerStruct)) &&
            !ownerStruct.TypeParameters.IsDefaultOrEmpty {
            let builder = StringBuilder()
            if ownerStruct.ContainingType is {} containing {
                builder.Append(FormatSourceOwner(containing, substitution)).Append('.')
            }
            builder.Append(ownerStruct.Name).Append('[')
            for var i = 0; i < ownerStruct.TypeParameters.Length; i++ {
                if i > 0 {
                    builder.Append(", ")
                }
                let tp = ownerStruct.TypeParameters[i]
                let resolved = if substitution.TryGetValue(tp, out var concrete) {
                    concrete
                } else {
                    cast[TypeSymbol](tp)
                }
                builder.Append(FormatTypeDisplay(resolved))
            }
            builder.Append(']')
            return builder.ToString()
        }
        if owner is InterfaceSymbol ownerIface &&
            (ownerIface.Definition == nil || object.ReferenceEquals(ownerIface.Definition, ownerIface)) &&
            !ownerIface.DeclaredTypeParameters.IsDefaultOrEmpty {
            let builder = StringBuilder()
            if ownerIface.ContainingType is {} containing {
                builder.Append(FormatSourceOwner(containing, substitution)).Append('.')
            }
            builder.Append(ownerIface.Name).Append('[')
            for var i = 0; i < ownerIface.DeclaredTypeParameters.Length; i++ {
                if i > 0 {
                    builder.Append(", ")
                }
                let tp = ownerIface.DeclaredTypeParameters[i]
                let resolved = if substitution.TryGetValue(tp, out var concrete) {
                    concrete
                } else {
                    cast[TypeSymbol](tp)
                }
                builder.Append(FormatTypeDisplay(resolved))
            }
            builder.Append(']')
            return builder.ToString()
        }
        return FormatTypeDisplay(Binder.SubstituteType(owner, substitution))
    }

    internal func FormatFunctionSignature(
        function FunctionSymbol,
        substitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
    ) string {
        let builder = StringBuilder()
        let owner TypeSymbol? = GetSourceMethodOwner(function)
        let isCtor = IsConstructor(function)
        if owner != nil {
            builder.Append(FormatSourceOwner(owner, substitution)).Append('.')
        }
        builder.Append(
            if isCtor {
                "init"
            } else {
                function.Name
            }
        )
        if !isCtor && !function.TypeParameters.IsDefaultOrEmpty {
            builder.Append('[')
            for var i = 0; i < function.TypeParameters.Length; i++ {
                if i > 0 {
                    builder.Append(", ")
                }
                let tp = function.TypeParameters[i]
                if substitution != nil && substitution.TryGetValue(tp, out var concreteArg) {
                    builder.Append(FormatTypeDisplay(concreteArg))
                } else {
                    builder.Append(tp.Name)
                }
            }
            builder.Append(']')
        }
        builder.Append('(')
        let start = if function.ReceiverType != nil && function.ExplicitReceiverParameter != nil {
            1
        } else {
            0
        }
        for var i = start; i < function.Parameters.Length; i++ {
            if i > start {
                builder.Append(", ")
            }
            let parameter = function.Parameters[i]
            AppendRefKindPrefix(builder, parameter.RefKind)
            let rawParamType TypeSymbol? = if substitution != nil && parameter.Type != nil {
                Binder.SubstituteType(parameter.Type, substitution)
            } else {
                parameter.Type
            }
            if parameter.IsVariadic {
                builder.Append("...")
                let variadicType = if rawParamType is SliceTypeSymbol sliceParam {
                    sliceParam.ElementType
                } else {
                    rawParamType
                }
                builder.Append(
                    if variadicType != nil {
                        FormatTypeDisplay(variadicType)
                    } else {
                        "?"
                    }
                )
            } else {
                builder.Append(
                    if rawParamType != nil {
                        FormatTypeDisplay(rawParamType)
                    } else {
                        "?"
                    }
                )
            }
        }
        builder.Append(')')
        return builder.ToString()
    }

    internal func FormatMethodBaseSignature(
        method MethodBase,
        symbolicDeclaringType TypeSymbol? = nil,
        symbolicMethodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
    ) string {
        let builder = StringBuilder()
        let unwrappedSymbolic = UnwrapSymbolicOwner(symbolicDeclaringType)
        if unwrappedSymbolic != nil && unwrappedSymbolic != TypeSymbol.Error {
            let ownerSymbol = MemberLookup.GetClrMemberDeclaringTypeSymbol(unwrappedSymbolic, method)
            builder.Append(FormatTypeDisplay(ownerSymbol)).Append('.')
        } else if method.DeclaringType is {} declaringType {
            builder.Append(SymbolDisplay.ToTypeDisplayString(declaringType)).Append('.')
        }
        builder.Append(
            if method.IsConstructor {
                "init"
            } else {
                method.Name
            }
        )
        var matchingMethodTypeArgs = default(ImmutableArray[TypeSymbol?])
        if method.IsGenericMethod {
            let genericArgs = method.GetGenericArguments()
            if !symbolicMethodTypeArguments.IsDefault && symbolicMethodTypeArguments.Length == genericArgs.Length {
                matchingMethodTypeArgs = symbolicMethodTypeArguments
            }
            if genericArgs.Length > 0 {
                builder.Append('[')
                for var i = 0; i < genericArgs.Length; i++ {
                    if i > 0 {
                        builder.Append(", ")
                    }
                    if !matchingMethodTypeArgs.IsDefault &&
                        matchingMethodTypeArgs[i] is {} symArg &&
                        symArg != TypeSymbol.Error {
                        builder.Append(FormatTypeDisplay(symArg))
                    } else {
                        builder.Append(SymbolDisplay.ToTypeDisplayString(genericArgs[i]))
                    }
                }
                builder.Append(']')
            }
        }
        builder.Append('(')
        let parameters = method.GetParameters()
        for var i = 0; i < parameters.Length; i++ {
            if i > 0 {
                builder.Append(", ")
            }
            let parameter = parameters[i]
            if parameter.ParameterType.IsByRef {
                if parameter.IsOut {
                    builder.Append("out ")
                } else if parameter.IsIn {
                    builder.Append("in ")
                } else {
                    builder.Append("ref ")
                }
            }
            var paramType TypeSymbol = if unwrappedSymbolic != nil && unwrappedSymbolic != TypeSymbol.Error {
                MemberLookup.GetClrMethodParameterTypeSymbol(unwrappedSymbolic, method, i, matchingMethodTypeArgs)
            } else if !matchingMethodTypeArgs.IsDefaultOrEmpty &&
                method is MethodInfo genericMethod &&
                genericMethod.IsGenericMethod {
                let openMethod = genericMethod.GetGenericMethodDefinition()
                MemberLookup.GetClrOpenParameterTypeSymbol(
                    openMethod.GetParameters()[i],
                    openDefinition: nil,
                    ImmutableArray[TypeSymbol].Empty,
                    openMethod,
                    matchingMethodTypeArgs
                )
            } else {
                ClrNullability.GetParameterTypeSymbol(parameter)
            }
            if paramType is ByRefTypeSymbol byRefParam {
                paramType = byRefParam.PointeeType
            }
            builder.Append(FormatTypeDisplay(paramType))
        }
        builder.Append(')')
        return builder.ToString()
    }

    private func UnwrapSymbolicOwner(type TypeSymbol?) TypeSymbol? {
        if type == nil {
            return nil
        }
        let unwrapped = PlatformTypeSymbol.StripTopLevel(type)
        if unwrapped is NullabilityAnnotatedTypeSymbol annotated {
            return UnwrapSymbolicOwner(annotated.BaseType)
        }
        if unwrapped is NullableTypeSymbol nullable && !NullableLifting.IsAnyValueTypeNullable(nullable) {
            return UnwrapSymbolicOwner(nullable.UnderlyingType)
        }
        return unwrapped
    }

    private func FormatIndexerSignature(property PropertySymbol, owner TypeSymbol?) string {
        let builder = StringBuilder()
        if owner != nil {
            builder.Append(FormatTypeDisplay(owner)).Append('.')
        }
        builder.Append("this[")
        if !property.Parameters.IsDefaultOrEmpty {
            for var i = 0; i < property.Parameters.Length; i++ {
                if i > 0 {
                    builder.Append(", ")
                }
                let parameter = property.Parameters[i]
                AppendRefKindPrefix(builder, parameter.RefKind)
                let paramType TypeSymbol? = switch owner {
                    case ownerStruct is StructSymbol: ownerStruct.SubstituteMemberType(parameter.Type)
                    case ownerInterface is InterfaceSymbol when parameter.Type != nil: ownerInterface.SubstituteMemberType(
                        parameter.Type
                    )
                    default: parameter.Type
                }
                builder.Append(
                    if paramType != nil {
                        FormatTypeDisplay(paramType)
                    } else {
                        "?"
                    }
                )
            }
        }
        builder.Append(']')
        return builder.ToString()
    }

    private func StripGenericArity(name string) string {
        let backtick = name.IndexOf('`')
        return if backtick > 0 {
            name[.. backtick]
        } else {
            name
        }
    }

    private func AppendRefKindPrefix(builder StringBuilder, refKind RefKind) {
        switch refKind {
            case RefKind.Ref {
                builder.Append("ref ")
            }
            case RefKind.Out {
                builder.Append("out ")
            }
            case RefKind.In {
                builder.Append("in ")
            }
            default { }
        }
    }
}
