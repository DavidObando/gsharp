// <copyright file="DeclarationBinder.Incremental.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

/// Result of binding one incremental method or top-level function declaration (#6270).
internal class IncrementalMemberBindResult {
    internal init(
        symbol FunctionSymbol?,
        diagnostics ImmutableArray[Diagnostic],
        failedCalls ImmutableArray[BoundErrorExpression]
    ) {
        Symbol = symbol
        Diagnostics = diagnostics
        FailedCalls = failedCalls
    }

    internal prop Symbol FunctionSymbol? {
        get;
    }

    internal prop Diagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop FailedCalls ImmutableArray[BoundErrorExpression] {
        get;
    }
}

partial class Binder {
    shared {
        /// Binds one added or signature-changed struct or class method against a reused global scope (#6270).
        /// Does not mutate [`structSymbol`](paramref) or [`baseScope`](paramref).
        internal func BindIncrementalStructMethod(
            baseScope BoundGlobalScope,
            references ReferenceResolver?,
            structSymbol StructSymbol,
            $package PackageSymbol,
            methodSyntax FunctionDeclarationSyntax,
            isStatic bool,
            existingMethods IReadOnlyList[FunctionSymbol],
            overlay SymbolMemberOverlay?,
            forkRefDelegateCache SynthesizedRefDelegateCache
        ) IncrementalMemberBindResult {
            using let overlayScope = SymbolMemberOverlayContext.Enter(overlay)
            let parentScope = CreateBodyPassScope(
                baseScope,
                references,
                default(BodyBindingOptions),
                recordedBodyDiagnostics: nil,
                recordedBodyFailedCalls: nil,
                speculative: true
            )
            parentScope.InstallSynthesizedRefDelegateCache(forkRefDelegateCache)
            let binder = Binder(parentScope, function: nil)
            binder.binderCtx.SourceNullableConstraintDepth++
            binder.$scope.SetDeferUserGenericConstraintChecks(true)
            let previousPackage = binder.$scope.SetCurrentDeclaringPackage(structSymbol.PackageName)
            let previousTree = binder.$scope.SetCurrentReferencingSyntaxTree(methodSyntax.SyntaxTree)
            let failedCallsScope = CallCandidateRecorder.BeginBody()
            var recordedFailedCalls = ImmutableArray[BoundErrorExpression].Empty
            var symbol FunctionSymbol? = nil
            try {
                symbol = binder.declarations.BindIncrementalStructMethodCore(
                    structSymbol,
                    $package,
                    methodSyntax,
                    isStatic,
                    existingMethods
                )
                if symbol != nil {
                    binder.declarations.ValidateInteropFunction(
                        symbol,
                        BlittableDetector(),
                        KnownAttributes.HasDisableRuntimeMarshalling(baseScope.AssemblyAttributes)
                    )
                }
                binder.declarations.BindPendingParameterDefaultValues()
                binder.declarations.CheckPendingAttributeUsage()
                FlushPendingUserGenericConstraintChecks(binder.$scope, binder.Diagnostics)
            } finally {
                recordedFailedCalls = CallCandidateRecorder.EndBody(failedCallsScope)
                binder.$scope.SetCurrentDeclaringPackage(previousPackage)
                binder.$scope.SetCurrentReferencingSyntaxTree(previousTree)
            }
            let diagnostics = binder.Diagnostics.ToImmutableArray()
            Diagnostic.StampPhase(diagnostics, DiagnosticPhase.Declaration)
            return IncrementalMemberBindResult(symbol, diagnostics, recordedFailedCalls)
        }

        /// Binds one added or signature-changed top-level function against a reused global scope (#6270).
        /// Does not mutate [`baseScope`](paramref).
        internal func BindIncrementalTopLevelFunction(
            baseScope BoundGlobalScope,
            references ReferenceResolver?,
            $package PackageSymbol,
            functionSyntax FunctionDeclarationSyntax,
            existingFunctions ImmutableArray[FunctionSymbol],
            overlay SymbolMemberOverlay?,
            forkRefDelegateCache SynthesizedRefDelegateCache
        ) IncrementalMemberBindResult {
            using let overlayScope = SymbolMemberOverlayContext.Enter(overlay)
            let scopedBase = baseScope.CreateForkCopy(
                ImmutableArray[Diagnostic].Empty,
                existingFunctions,
                ImmutableArray[BoundErrorExpression].Empty,
                refDelegateCache: forkRefDelegateCache
            )
            let parentScope = CreateBodyPassScope(
                scopedBase,
                references,
                default(BodyBindingOptions),
                recordedBodyDiagnostics: nil,
                recordedBodyFailedCalls: nil,
                speculative: true
            )
            parentScope.InstallSynthesizedRefDelegateCache(forkRefDelegateCache)
            let binder = Binder(parentScope, function: nil)
            binder.binderCtx.SourceNullableConstraintDepth++
            binder.$scope.SetDeferUserGenericConstraintChecks(true)
            let previousPackage = binder.$scope.SetCurrentDeclaringPackage($package.Name)
            let previousTree = binder.$scope.SetCurrentReferencingSyntaxTree(functionSyntax.SyntaxTree)
            let failedCallsScope = CallCandidateRecorder.BeginBody()
            var recordedFailedCalls = ImmutableArray[BoundErrorExpression].Empty
            let existingSet = HashSet[FunctionSymbol](existingFunctions, ReferenceEqualityComparer.Instance)
            var declared FunctionSymbol? = nil
            try {
                binder.declarations.ValidateTopLevelProtected(functionSyntax.AccessibilityModifier)
                binder.declarations.BindFunctionDeclaration(functionSyntax, $package)
                binder.declarations.BindPendingParameterDefaultValues()
                binder.declarations.CheckPendingAttributeUsage()
                FlushPendingUserGenericConstraintChecks(binder.$scope, binder.Diagnostics)
                for candidate in binder.$scope.GetDeclaredFunctions() {
                    if !existingSet.Contains(candidate) &&
                        object.ReferenceEquals(candidate.Declaration, functionSyntax) {
                        declared = candidate
                        break
                    }
                }
                if declared != nil {
                    binder.declarations.ValidateInteropFunction(
                        declared,
                        BlittableDetector(),
                        KnownAttributes.HasDisableRuntimeMarshalling(baseScope.AssemblyAttributes)
                    )
                }
            } finally {
                recordedFailedCalls = CallCandidateRecorder.EndBody(failedCallsScope)
                binder.$scope.SetCurrentDeclaringPackage(previousPackage)
                binder.$scope.SetCurrentReferencingSyntaxTree(previousTree)
            }
            let diagnostics = binder.Diagnostics.ToImmutableArray()
            Diagnostic.StampPhase(diagnostics, DiagnosticPhase.Declaration)
            return IncrementalMemberBindResult(declared, diagnostics, recordedFailedCalls)
        }
    }
}

partial class DeclarationBinder {
    internal func BindIncrementalStructMethodCore(
        structSymbol StructSymbol,
        $package PackageSymbol,
        methodSyntax FunctionDeclarationSyntax,
        isStatic bool,
        existingMethods IReadOnlyList[FunctionSymbol]
    ) FunctionSymbol? {
        let previousTypeParameters = binderCtx.CurrentTypeParameters
        let previousContainingType = binderCtx.CurrentContainingType
        let previousUnsafeDepth = binderCtx.UnsafeDepth
        binderCtx.UnsafeDepth = 0
        var current TypeSymbol? = structSymbol
        while current is StructSymbol containingStruct {
            let definition = containingStruct.Definition ?? containingStruct
            if definition.Declaration?.IsUnsafe == true {
                binderCtx.UnsafeDepth = 1
                break
            }
            current = definition.ContainingType
        }
        this.binderCtx.CurrentContainingType = structSymbol
        try {
            let enclosingTypeParameters = CollectEnclosingTypeParameters(structSymbol.ContainingType)
            if !structSymbol.TypeParameters.IsDefaultOrEmpty || enclosingTypeParameters.Count > 0 {
                this.binderCtx.CurrentTypeParameters = Dictionary[string, TypeParameterSymbol]()
                for tp in enclosingTypeParameters {
                    binderCtx.CurrentTypeParameters!![tp.Name] = tp
                }
                if !structSymbol.TypeParameters.IsDefaultOrEmpty {
                    for tp in structSymbol.TypeParameters {
                        binderCtx.CurrentTypeParameters!![tp.Name] = tp
                    }
                }
            } else {
                this.binderCtx.CurrentTypeParameters = nil
            }
            if (!structSymbol.IsClass || !structSymbol.IsOpen) && !(structSymbol.IsClass && methodSyntax.IsOverride) {
                ReportProtectedToken(methodSyntax.AccessibilityModifier)
            }
            let methodName = methodSyntax.Identifier.ValueText
            if structSymbol.IsInline && IsInlineSynthesizedMemberName(methodName) {
                Diagnostics.ReportInlineStructSynthesizedMemberConflict(
                    methodSyntax.Identifier.Location,
                    structSymbol.Name,
                    methodName
                )
                return nil
            }
            if structSymbol.IsData &&
                IsDataStructSynthesizedMemberName(methodName) &&
                (isStatic || !IsUserOverridableDataMemberName(methodName)) {
                Diagnostics.ReportDataStructSynthesizedMemberConflict(
                    methodSyntax.Identifier.Location,
                    structSymbol.Name,
                    structSymbol.IsClass,
                    methodName
                )
                return nil
            }
            if isStatic {
                if HasNonMethodMemberName(structSymbol, methodName) {
                    Diagnostics.ReportSymbolAlreadyDeclared(methodSyntax.Identifier.Location, methodName)
                    return nil
                }
            } else if structSymbol.TryGetField(methodName, out _) ||
                HasNamedProperty(structSymbol.Properties, methodName) ||
                HasNamedEvent(structSymbol.Events, methodName) {
                Diagnostics.ReportSymbolAlreadyDeclared(methodSyntax.Identifier.Location, methodName)
                return nil
            }
            let methodTypeParameters = BindTypeParameterList(methodSyntax.TypeParameterList)
            let savedMethodTypeParameters = binderCtx.CurrentTypeParameters
            if !methodTypeParameters.IsDefaultOrEmpty {
                this.binderCtx.CurrentTypeParameters = if savedMethodTypeParameters == nil {
                    Dictionary[string, TypeParameterSymbol]()
                } else {
                    Dictionary[string, TypeParameterSymbol](savedMethodTypeParameters)
                }
                for tp in methodTypeParameters {
                    binderCtx.CurrentTypeParameters!![tp.Name] = tp
                }
            }
            try {
                using let sigUnsafeContext = binderCtx.PushUnsafeContext(methodSyntax.IsUnsafe)
                let parameters = ImmutableArray.CreateBuilder[ParameterSymbol]()
                let seenParameterNames = HashSet[string]()
                for parameterSyntax in methodSyntax.Parameters {
                    let parameterName = parameterSyntax.Identifier!!.ValueText
                    var parameterType = if parameterSyntax.Type is {} parameterTypeSyntax {
                        bindTypeClause(parameterTypeSyntax) ?? TypeSymbol.Error
                    } else {
                        TypeSymbol.Error
                    }
                    let isVariadic = parameterSyntax.IsVariadic
                    if isVariadic && parameterType != TypeSymbol.Error {
                        parameterType = VariadicCarriers.ResolveDeclaredParameterType(parameterType)
                    }
                    let parameterRefKind = conversions.BindAndValidateParameterRefKind(
                        parameterSyntax,
                        parameterName,
                        parameterType,
                        isVariadic,
                        asyncOrIteratorKind: if methodSyntax.IsAsync {
                            "async"
                        } else {
                            (if methodSyntax.IsSuspend { "suspend" } else { default(string?) })
                        }
                    )
                    if parameterSyntax.Identifier?.Kind != SyntaxKind.UnderscoreKeyword &&
                        !seenParameterNames.Add(parameterName) {
                        Diagnostics.ReportParameterAlreadyDeclared(parameterSyntax.Location, parameterName)
                    } else {
                        let methodParam = ParameterSymbol(
                            parameterName,
                            parameterType,
                            isVariadic,
                            declaringSyntax: parameterSyntax.Identifier,
                            isScoped: parameterSyntax.IsScoped,
                            refKind: parameterRefKind
                        )
                        DeferParameterDefaultValueBinding(
                            parameterSyntax,
                            methodParam,
                            structSymbol,
                            $package,
                            methodTypeParameters
                        )
                        BindAndAttachParameterAttributes(parameterSyntax, methodParam)
                        parameters.Add(methodParam)
                    }
                }
                ValidateVariadicParameterShape(methodSyntax.Parameters)
                var returnType = BindIteratorReturnType(methodSyntax)
                let methodAccessibility = resolveAccessibility(methodSyntax.AccessibilityModifier)
                returnType = InferAnonymousClassLiteralReturnType(methodSyntax, returnType, methodAccessibility)
                let methodIsAsyncVoid = IsExplicitAsyncVoid(methodSyntax, returnType)
                returnType = NormalizeAsyncDeclaredReturnType(
                    returnType,
                    methodSyntax.IsAsync,
                    out var returnTypeIsValueTask
                )
                let methodReturnRefKind = ValidateReturnRefKind(methodSyntax, returnType)
                let methodParameters = parameters.ToImmutable()
                let methodIsAsync = methodSyntax.IsAsync ||
                    (
                        isAsyncIteratorReturnType(returnType) &&
                            methodSyntax.Body is {} methodBody &&
                            IteratorDetection.ContainsActiveYield(methodBody, $scope.ConditionalCompilation)
                    )
                if structSymbol.IsData {
                    if !isStatic &&
                        methodName == "ToString" &&
                        !IsCompatibleDataToStringOverride(
                            methodSyntax.Parameters.Count,
                            returnType,
                            methodReturnRefKind,
                            methodIsAsync,
                            methodSyntax.IsUnsafe,
                            methodTypeParameters,
                            methodAccessibility
                        ) {
                        Diagnostics.ReportIncompatibleDataToStringOverride(
                            methodSyntax.Identifier.Location,
                            structSymbol.Name,
                            structSymbol.IsClass
                        )
                        return nil
                    }
                    if DataPrintMembersModel.IsSlotCandidate(
                        methodName,
                        methodSyntax.HasExplicitInterfaceClause,
                        methodParameters
                    ) &&
                        (
                            isStatic ||
                                !IsCompatibleDataPrintMembers(
                                    structSymbol,
                                    returnType,
                                    methodReturnRefKind,
                                    methodIsAsync,
                                    methodSyntax.IsSuspend,
                                    methodSyntax.IsOverride,
                                    methodTypeParameters,
                                    methodAccessibility
                                )
                        ) {
                        Diagnostics.ReportIncompatibleDataPrintMembers(
                            methodSyntax.Identifier.Location,
                            structSymbol.Name,
                            structSymbol.IsClass,
                            if DataPrintMembersModel.GetRequiredAccessibility(structSymbol) == Accessibility.Private {
                                "private"
                            } else {
                                "protected"
                            }
                        )
                        return nil
                    }
                }
                if !isStatic && structSymbol.BaseClass != nil && !methodSyntax.IsOverride {
                    let baseOverloads = structSymbol.BaseClass!!.GetMethodsIncludingInherited(methodName)
                    let baseTypeArgSubst = BuildBaseTypeArgumentSubstitution(structSymbol)
                    for shadowed in baseOverloads {
                        if !shadowed.IsOpen {
                            continue
                        }
                        let shadowedTypeArgSubst = WithMethodTypeParameterSubstitution(
                            baseTypeArgSubst,
                            shadowed,
                            methodTypeParameters
                        )
                        if SignaturesMatch(
                            shadowed,
                            methodParameters,
                            returnType,
                            methodReturnRefKind,
                            shadowedTypeArgSubst,
                            methodIsAsync,
                            methodIsAsyncVoid
                        ) {
                            if shadowed.ReceiverType is {} shadowedReceiverType {
                                Diagnostics.ReportMissingOverride(
                                    methodSyntax.Identifier.Location,
                                    shadowedReceiverType.Name,
                                    methodName
                                )
                            }
                            break
                        }
                    }
                }
                let methodSymbol = if isStatic {
                    FunctionSymbol(
                        methodName,
                        methodParameters,
                        returnType,
                        methodSyntax,
                        $package,
                        methodAccessibility,
                        receiverType: default(TypeSymbol?)
                    )
                } else {
                    FunctionSymbol(
                        methodName,
                        methodParameters,
                        returnType,
                        methodSyntax,
                        $package,
                        methodAccessibility,
                        receiverType: structSymbol,
                        isOpen: false,
                        isOverride: false
                    )
                }
                if isStatic {
                    methodSymbol.IsStatic = true
                    methodSymbol.StaticOwnerType = structSymbol
                }
                methodSymbol.TypeParameters = methodTypeParameters
                methodSymbol.ReturnRefKind = methodReturnRefKind
                methodSymbol.IsAsync = methodIsAsync
                methodSymbol.IsAsyncVoid = methodIsAsyncVoid
                methodSymbol.SuspendingKind = if methodSyntax.IsSuspend {
                    SuspendingKind.Declared
                } else {
                    SuspendingKind.None
                }
                methodSymbol.AsyncReturnsValueTask = returnTypeIsValueTask || methodSyntax.IsSuspend
                methodSymbol.IsUnsafe = binderCtx.InUnsafeContext
                Binder.AttachDocumentation(methodSymbol, methodSyntax)
                if !methodSyntax.Annotations.IsDefaultOrEmpty {
                    let methodAttributes = BindFunctionAttributes(methodSyntax, returnType, "a method declaration")
                    methodSymbol.SetAttributes(methodAttributes)
                    PInvokeBinder.BindFunctionReturnMarshalAs(methodSymbol, Diagnostics)
                    ValidateInlineDataNilArguments(methodAttributes, methodSymbol.Parameters)
                }
                ValidateUnscopedRefPlacement(methodSymbol)
                let hasUnsafeAccessor = UnsafeAccessorBinder.TryMarkUnsafeAccessor(
                    methodSymbol,
                    methodSyntax,
                    Diagnostics
                )
                if methodSyntax.HasSemicolonBody {
                    if isStatic {
                        if !hasUnsafeAccessor {
                            Diagnostics.ReportSemicolonBodyRequiresImplementationAttribute(
                                methodSyntax.Identifier.Location,
                                methodSymbol.Name
                            )
                        }
                    } else {
                        methodSymbol.IsAbstract = true
                        if !hasUnsafeAccessor {
                            Diagnostics.ReportAbstractMethodRequiresOpenClass(
                                methodSyntax.Identifier.Location,
                                methodName,
                                structSymbol.Name
                            )
                        }
                    }
                }
                for existingMethod in existingMethods {
                    if BoundScope.FunctionSignaturesEqual(existingMethod, methodSymbol) {
                        Diagnostics.ReportDuplicateOverloadSignature(
                            methodSyntax.Identifier.Location,
                            methodName,
                            Binder.FormatOverloadSignature(methodSymbol)
                        )
                        return nil
                    }
                }
                return methodSymbol
            } finally {
                this.binderCtx.CurrentTypeParameters = savedMethodTypeParameters
            }
        } finally {
            this.binderCtx.CurrentTypeParameters = previousTypeParameters
            this.binderCtx.CurrentContainingType = previousContainingType
            binderCtx.UnsafeDepth = previousUnsafeDepth
        }
    }

    private func HasNonMethodMemberName(structSymbol StructSymbol, name string) bool {
        if structSymbol.TryGetField(name, out _) ||
            structSymbol.TryGetStaticField(name, out _) ||
            HasNamedField(structSymbol.ConstFields, name) ||
            HasNamedProperty(structSymbol.Properties, name) ||
            HasNamedProperty(structSymbol.StaticProperties, name) ||
            HasNamedEvent(structSymbol.Events, name) ||
            HasNamedEvent(structSymbol.StaticEvents, name) {
            return true
        }
        return false
    }

    private func HasNamedField(fields ImmutableArray[FieldSymbol], name string) bool {
        if fields.IsDefaultOrEmpty {
            return false
        }
        for field in fields {
            if field.Name == name {
                return true
            }
        }
        return false
    }

    private func HasNamedProperty(properties ImmutableArray[PropertySymbol], name string) bool {
        if properties.IsDefaultOrEmpty {
            return false
        }
        for property in properties {
            if property.Name == name {
                return true
            }
        }
        return false
    }

    private func HasNamedEvent(events ImmutableArray[EventSymbol], name string) bool {
        if events.IsDefaultOrEmpty {
            return false
        }
        for ev in events {
            if ev.Name == name {
                return true
            }
        }
        return false
    }
}
