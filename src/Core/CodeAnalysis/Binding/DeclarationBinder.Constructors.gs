// <copyright file="DeclarationBinder.Constructors.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis

internal partial class DeclarationBinder {
    internal func ResolveRichAnonymousBaseConstructor(
        structSymbol StructSymbol,
        arguments ImmutableArray[BoundExpression],
        location TextLocation,
        argSyntax((int32) -> ExpressionSyntax)? = nil,
        substituteCallerInfo bool = true
    ) BaseConstructorInitializer? {
        let builder = arguments.ToBuilder()
        if DeclarationBinderHandleQueries.TryGetImportedReflectionType(
            structSymbol.ImportedBaseType,
            $scope.References,
            out var clrBase,
            allowSymbolicErasure: true
        ) {
            return ResolveClrBaseConstructor(
                (_ int32) -> location,
                clrBase,
                structSymbol.ImportedBaseType,
                builder,
                location,
                argSyntax,
                substituteCallerInfo: substituteCallerInfo
            )
        }
        if structSymbol.BaseClass is {} baseClass {
            return ResolveGSharpBaseConstructor(
                (_ int32) -> location,
                structSymbol.Name,
                baseClass,
                builder,
                location,
                argSyntax,
                substituteCallerInfo: substituteCallerInfo
            )
        }
        if !arguments.IsEmpty {
            Diagnostics.ReportBaseConstructorArgumentsWithoutBase(location)
        }
        return nil
    }

    /// Binds a class declaration's explicit `: Base(args)` initializer, or
    /// its implicit zero-argument base call when no `init` body owns that
    /// call. Resolution materializes omitted optional arguments, so the emitter
    /// calls the constructor that actually exists instead of inventing a
    /// parameterless MemberRef.
    private func BindBaseConstructorInitializer(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        baseClassSymbol StructSymbol?,
        importedBaseType TypeSymbol?,
        baseClassClause TypeClauseSyntax?,
        primaryCtorParameters ImmutableArray[ParameterSymbol]
    ) {
        if !syntax.HasBaseConstructorArguments &&
            (
                !MayNeedImplicitBaseConstructorResolution(baseClassSymbol, importedBaseType) ||
                    (
                        !$scope.ConditionalCompilation.Filter(syntax.Constructors).IsDefaultOrEmpty &&
                            !structSymbol.HasPrimaryConstructor
                    )
            ) {
            return
        }
        // Issue #1085: defer the actual argument binding and base-constructor
        // resolution until all declared types' explicit constructors exist.
        let capturedScope = $scope
        let capturedUnsafeContext = binderCtx.InUnsafeContext
        pendingBaseInitializerBindings.Add(
            () -> {
                using let unsafeContext = binderCtx.PushUnsafeContext(capturedUnsafeContext)
                let outerScope = $scope
                $scope = capturedScope
                // Issue #2342: re-establish this type's OWN owning package as the
                // ambient lookup preference (see field-initializer closure above
                // for the full rationale) for the duration of this deferred bind.
                let savedPackage = $scope.SetCurrentDeclaringPackage(structSymbol.PackageName)
                let savedTree = $scope.SetCurrentReferencingSyntaxTree(syntax.SyntaxTree)
                try {
                    if syntax.HasBaseConstructorArguments {
                        BindBaseConstructorInitializerCore(
                            syntax,
                            structSymbol,
                            baseClassSymbol,
                            importedBaseType,
                            baseClassClause,
                            primaryCtorParameters
                        )
                    } else {
                        BindImplicitBaseConstructorInitializer(
                            syntax,
                            structSymbol,
                            baseClassSymbol,
                            importedBaseType,
                            baseClassClause
                        )
                    }
                } finally {
                    $scope.SetCurrentDeclaringPackage(savedPackage)
                    $scope.SetCurrentReferencingSyntaxTree(savedTree)
                    $scope = outerScope
                }
            }
        )
    }

    private func MayNeedImplicitBaseConstructorResolution(baseClass StructSymbol?, importedBase TypeSymbol?) bool ->
    importedBase != nil ||
        (
            baseClass != nil &&
                (
                    NeedsImplicitSourceBaseConstructorResolution(baseClass) ||
                        (baseClass.Definition ?? baseClass).HasPrimaryConstructor
                )
        )

    // Check after base initializers bind. Forwarding optional arguments can remove the synthesized default constructor.
    private func NeedsImplicitSourceBaseConstructorResolution(baseClass StructSymbol) bool {
        let definition = baseClass.Definition ?? baseClass
        return !definition.EffectiveExplicitConstructors.IsDefaultOrEmpty ||
            (definition.IsData && definition.HasDeclaredPrimaryConstructor) ||
            (
                definition.HasPrimaryConstructor &&
                    (
                        definition.Declaration?.HasBaseConstructorArguments == true ||
                            definition.BaseConstructorInitializer != nil
                    )
            )
    }

    private func BindImplicitBaseConstructorInitializer(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        baseClassSymbol StructSymbol?,
        importedBaseType TypeSymbol?,
        baseClassClause TypeClauseSyntax?
    ) {
        let location = syntax.Identifier?.Location ?? syntax.Location
        let arguments = ImmutableArray.CreateBuilder[BoundExpression]()
        var initializer BaseConstructorInitializer?
        if DeclarationBinderHandleQueries.TryGetImportedReflectionType(
            importedBaseType,
            $scope.References,
            out var clrBase,
            allowSymbolicErasure: true
        ) {
            initializer = ResolveClrBaseConstructor(
                (_ int32) -> location,
                clrBase,
                importedBaseType,
                arguments,
                location,
                substituteCallerInfo: false
            )
        } else if baseClassSymbol != nil && NeedsImplicitSourceBaseConstructorResolution(baseClassSymbol) {
            initializer = ResolveGSharpBaseConstructor(
                (_ int32) -> location,
                structSymbol.Name,
                baseClassSymbol,
                arguments,
                location,
                substituteCallerInfo: false
            )
        } else {
            return
        }
        if initializer != nil {
            if initializer.Arguments.IsEmpty {
                structSymbol.ImplicitParameterlessBaseInitializer = initializer
            } else {
                structSymbol.SetBaseConstructorInitializer(initializer)
            }
            binderCtx
                .UseSiteSelections(baseClassClause?.ToNameToken()?.Location ?? location)
                .BaseConstructor(initializer)
        }
    }

    private func BindBaseConstructorInitializerCore(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        baseClassSymbol StructSymbol?,
        importedBaseType TypeSymbol?,
        baseClassClause TypeClauseSyntax?,
        primaryCtorParameters ImmutableArray[ParameterSymbol]
    ) {
        let location = Invariant
            .Required(
                syntax.BaseConstructorOpenParenthesisToken,
                "a base-constructor argument list has an opening parenthesis",
                expression: "syntax.BaseConstructorOpenParenthesisToken"
            )
            .Location
        // The arguments of a partial class belong to the base class that their own part names.
        if (baseClassSymbol == nil && importedBaseType == nil) ||
            baseClassClause == nil ||
            !OwnsBaseArguments(syntax, baseClassClause) {
            Diagnostics.ReportBaseConstructorArgumentsWithoutBase(location)
            return
        }
        // Bind the argument expressions with the primary-constructor parameters
        // in scope (they are the typical source of forwarded values). Issue
        // #1194: also expose the enclosing type's static members (consts, static
        // fields/properties, static methods) and — because this runs after all
        // top-level functions are declared — free functions, so a `: base(...)`
        // argument can reference them unqualified (matching C#).
        let savedScope = $scope
        let savedTypeParameters = binderCtx.CurrentTypeParameters
        if !structSymbol.TypeParameters.IsDefaultOrEmpty {
            this.binderCtx.CurrentTypeParameters = Dictionary[string, TypeParameterSymbol]()
            for tp in structSymbol.TypeParameters {
                binderCtx.CurrentTypeParameters!![tp.Name] = tp
            }
        }
        var boundArguments ImmutableArray[BoundExpression].Builder
        var clrInit BaseConstructorInitializer? = nil
        var gsharpInit BaseConstructorInitializer? = nil
        let savedFunction = getCurrentFunction()
        let primaryCtorBaseContext = CreateFieldInitializerAccessibilityContext(structSymbol)
        primaryCtorBaseContext.CallerMemberName = ".ctor"
        setCurrentFunction(primaryCtorBaseContext)
        try {
            {
                using let _ = PushStaticMemberScope(structSymbol)
                let staticScope = $scope
                $scope = BoundScope(staticScope)
                if !primaryCtorParameters.IsDefaultOrEmpty {
                    for p in primaryCtorParameters {
                        $scope.TryDeclareVariable(p)
                    }
                }
                let baseArguments = syntax.BaseConstructorArguments ??
                    throw InvalidOperationException(
                        "Invariant violated: a base-constructor argument list has an opening parenthesis."
                    )
                boundArguments = ImmutableArray.CreateBuilder[BoundExpression](baseArguments.Count)
                for var i = 0; i < baseArguments.Count; i++ {
                    boundArguments.Add(BindConstructorInitializerArgument(baseArguments[i]))
                }
                // Issue #1812: resolve (and, when needed, interpolation-rebind)
                // while the primary-ctor-parameter scope set up above is still
                // active — this must happen before the `using` block below tears
                // the parameter scope back down (`PushStaticMemberScope`'s
                // `Dispose` hard-resets `binderCtx.RootScope`, discarding the
                // child scope created above regardless of any assignment here).
                // See the matching comment in BindConstructorBaseInitializerCore.
                let argumentLocation(int32) -> TextLocation = (i int32) -> baseArguments[i].Location
                let argumentSyntax(int32) -> ExpressionSyntax = (i int32) -> baseArguments[i]
                if DeclarationBinderHandleQueries.TryGetImportedReflectionType(
                    importedBaseType,
                    $scope.References,
                    out var clrBase,
                    allowSymbolicErasure: true
                ) {
                    clrInit = ResolveClrBaseConstructor(
                        argumentLocation,
                        clrBase,
                        importedBaseType,
                        boundArguments,
                        location,
                        argumentSyntax,
                        argumentList: baseArguments
                    )
                } else {
                    gsharpInit = ResolveGSharpBaseConstructor(
                        argumentLocation,
                        structSymbol.Name,
                        Invariant.Required(
                            baseClassSymbol,
                            "a non-CLR base constructor has a declared GSharp base class",
                            expression: "baseClassSymbol"
                        ),
                        boundArguments,
                        location,
                        argumentSyntax,
                        argumentList: baseArguments
                    )
                }
                ReportInitializerDiagnostics(clrInit ?? gsharpInit)
                $scope = staticScope
            }
        } finally {
            setCurrentFunction(savedFunction)
        }
        binderCtx
            .UseSiteSelections(baseClassClause?.ToNameToken()?.Location ?? location)
            .BaseConstructor(clrInit ?? gsharpInit)
        if clrInit != nil {
            structSymbol.SetBaseConstructorInitializer(clrInit)
        } else if gsharpInit != nil {
            structSymbol.SetBaseConstructorInitializer(gsharpInit)
        }
        $scope = savedScope
        this.binderCtx.CurrentTypeParameters = savedTypeParameters
    }

    /// Resolves a base-constructor initializer against an imported CLR base type's constructors (issue
    /// #306). Returns `null` (after reporting a diagnostic) when no accessible constructor matches.
    private func ResolveClrBaseConstructor(
        argLocation(int32) -> TextLocation,
        clrBase Type,
        importedBaseType TypeSymbol?,
        boundArguments ImmutableArray[BoundExpression].Builder,
        location TextLocation,
        argSyntax((int32) -> ExpressionSyntax)? = nil,
        substituteCallerInfo bool = true,
        argumentList SeparatedSyntaxList[ExpressionSyntax]? = nil
    ) BaseConstructorInitializer? {
        var argumentNames = default(ImmutableArray[string])
        if argumentList != nil && !overloads.TryAnalyzeCallArgumentLayout(argumentList, out _, out argumentNames) {
            return nil
        }
        let visibleConstructors = List[ConstructorInfo]()
        let includeInternal = binderCtx.CanAccessInternalMembers(clrBase.Assembly)
        for constructor in ClrTypeUtilities.SafeGetConstructors(
            clrBase,
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
        ) {
            if ClrMemberVisibility.IsVisibleFromDerived(constructor, includeInternal) {
                visibleConstructors.Add(constructor)
            }
        }
        var ctors = visibleConstructors.ToArray()
        let refCompatibleCtors = visibleConstructors
            .Where((ctor ConstructorInfo) -> IsCompatibleClrBaseRefArguments(ctor, boundArguments))
            .ToArray()
        if argumentNames.IsDefault && refCompatibleCtors.Length > 0 {
            ctors = refCompatibleCtors
        }
        if argumentNames.IsDefault {
            RebindDeferredArgumentsWithCommonClrTargets(ctors, boundArguments, importedBaseType)
        }
        let argTypes = [boundArguments.Count]Type?
        var argsAllTyped = true
        for var i = 0; i < boundArguments.Count; i++ {
            // Issue #530 / #3984: use the OVERLOAD-RESOLUTION projection (see
            // the instance-method path) so an argument with no CLR backing of
            // its own — `[]T`, `map[K, V]`, `chan[T]`, a symbolic tuple, a
            // same-compilation user type — still ranks on its erased shape
            // instead of abandoning resolution here.
            // Issue #533: allow null (nil literal) through.
            // #6734: a bare `default` takes its type from the selected
            // parameter, exactly like an ordinary imported call (#1391).
            if boundArguments[i] is BoundDefaultExpression{Type: var defType} && defType == TypeSymbol.Error {
                argTypes[i] = ClrOverloadResolution.DefaultLiteralArgumentType
                continue
            }
            let t Type? = getEffectiveArgumentClrTypeForOverloadResolution(boundArguments[i].Type)
            if t == nil && boundArguments[i].Type != TypeSymbol.Null {
                argsAllTyped = false
                break
            }
            argTypes[i] = t
        }
        var bestCtor ConstructorInfo? = nil
        var rejectedCtor ConstructorInfo? = nil
        var rejectedExpanded = false
        var isExpanded = false
        if argsAllTyped {
            // Issue #1812: a `: base($"...")` argument to an imported CLR base
            // constructor is convertible to an IFormattable/FormattableString
            // (or interpolated-string-handler) parameter just like any other
            // CLR call site, so mark which source arguments are interpolated-string literals.
            let interpolatedStringArgs = ComputeInterpolatedStringArgFlags(argSyntax, boundArguments.Count)
            let ResolveBaseConstructor = (requireSubstitution bool) -> ClrOverloadResolution.Resolve[ConstructorInfo](
                ctors,
                argTypes,
                interpolatedStringArgs: interpolatedStringArgs,
                argumentNames: if argumentNames.IsDefault { nil } else { argumentNames },
                constantNarrowingArgumentCheck: ExpressionBinder.MakeConstantNarrowingArgumentCheck(boundArguments),
                structuralProjectionArgumentCheck: ExpressionBinder.MakeStructuralProjectionArgumentCheck(
                    boundArguments,
                    nativeConversions: conversions
                ),
                erasedArgumentMismatchCheck: ExpressionBinder.MakeErasedArgumentMismatchCheck(boundArguments),
                delegateArgumentCheck: ExpressionBinder.MakeDelegateArgumentCheck(boundArguments),
                symbolicArgumentConversionClassifier: ExpressionBinder.MakeSymbolicArgumentConversionClassifier(
                    boundArguments,
                    nativeConversions: conversions,
                    receiverType: importedBaseType,
                    requireSubstitutedParameter: requireSubstitution
                ),
                symbolicParameterType: (method MethodBase, index int32, isExpanded bool) -> if importedBaseType != nil {
                    MemberLookup.GetClrMethodParameterTypeSymbol(importedBaseType, method, index)
                } else {
                    ClrNullability.GetParameterTypeSymbol(method.GetParameters()[index])
                },
                anonymousFunctionArgumentCheck: ExpressionBinder.MakeAnonymousFunctionArgumentCheck(boundArguments),
                boundArguments: boundArguments
            )
            let resolution = ResolveBaseConstructor(true)
            switch resolution.Outcome {
                case ClrOverloadResolution.ResolutionOutcome.Resolved {
                    bestCtor = resolution.Best as ConstructorInfo
                    isExpanded = resolution.IsExpanded
                }
                case ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                    Diagnostics.ReportAmbiguousOverload(
                        location,
                        clrBase.Name,
                        resolution.Ambiguous.Length,
                        resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
                    )
                    return nil
                }
                default {
                    if resolution.MissingArgumentHierarchyType != nil &&
                        MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                            resolution.MissingArgumentHierarchyType,
                            $scope.References,
                            out var missingArgumentBase
                        ) {
                        Diagnostics.ReportMissingAssemblyReference(
                            location,
                            missingArgumentBase.TypeName,
                            missingArgumentBase.AssemblyName
                        )
                        return nil
                    }
                    if importedBaseType != nil {
                        // The erased candidate supplies a diagnostic target only.
                        let erased = ResolveBaseConstructor(false)
                        rejectedCtor = erased.Best as ConstructorInfo
                        rejectedExpanded = rejectedCtor != nil && erased.IsExpanded
                    }
                }
            }
        }
        if bestCtor == nil {
            if !argumentNames.IsDefault {
                Diagnostics.ReportNoMatchingBaseConstructor(location, clrBase.Name, boundArguments.Count)
                return nil
            }
            if boundArguments.Count == 1 && TypeSymbol.ContainsNullLiteralType(boundArguments[0].Type) {
                let matching = ctors.Where((ctor ConstructorInfo) -> AcceptsArgumentCount(ctor, 1)).Take(2).ToArray()
                if matching.Length == 1 &&
                    matching[0].GetParameters().Length == 1 &&
                    conversions.RejectUntargetedLambdaResult(
                        boundArguments[0],
                        if importedBaseType is {} receiverType {
                            MemberLookup.GetClrMethodParameterTypeSymbol(receiverType, matching[0], 0)
                        } else {
                            ClrNullability.GetParameterTypeSymbol(matching[0].GetParameters()[0])
                        }
                    ) {
                    return nil
                }
            }
            if argsAllTyped {
                for var pass = 0; pass < 2; pass++ {
                    for var index = 0; index < boundArguments.Count; index++ {
                        if ByRefStorageMatching.TryGetStorageType(boundArguments[index]) is not{} storage {
                            continue
                        }
                        for ctor in ctors {
                            let parameters = ctor.GetParameters()
                            if !AcceptsArgumentCount(ctor, boundArguments.Count) ||
                                index >= parameters.Length ||
                                !parameters[index].ParameterType.IsByRef ||
                                parameters[index].ParameterType.ContainsGenericParameters {
                                continue
                            }
                            let slot = if importedBaseType != nil {
                                MemberLookup.GetClrMethodParameterTypeSymbol(importedBaseType, ctor, index)
                            } else {
                                ClrNullability.GetParameterTypeSymbol(parameters[index])
                            }
                            let pointee = if slot is ByRefTypeSymbol reference { reference.PointeeType } else { slot }
                            let expectedType = ByRefStorageMatching.PreserveNominalClrPointeeType(
                                parameters[index].ParameterType,
                                pointee
                            )
                            if ByRefStorageMatching.AreSameStorageType(storage, expectedType, out _, out _, out _) {
                                continue
                            }
                            let isValueNullablePair = (
                                storage.TryGetValueNullableUnderlying(out var storageUnderlying) &&
                                    !expectedType.IsStatedNullable &&
                                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                                        storageUnderlying,
                                        expectedType
                                    )
                            ) ||
                                (
                                    expectedType.TryGetValueNullableUnderlying(out var expectedUnderlying) &&
                                        !storage.IsStatedNullable &&
                                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                                            expectedUnderlying,
                                            storage
                                        )
                                )
                            if pass == 0 && !isValueNullablePair {
                                continue
                            }
                            let ctorCandidates = List[MethodBase](ctors.Length)
                            for c in ctors {
                                ctorCandidates.Add(c)
                            }
                            let mismatchLocation = argSyntax?(index)?.Location ?? location
                            using let _ = Diagnostics.PushCallDiagnosticContext(
                                DiagnosticBag.CallDiagnosticContext(
                                    callText: mismatchLocation.Text,
                                    callSpan: mismatchLocation.Span,
                                    calleeName: clrBase.Name,
                                    calleeMethod: ctor,
                                    methodCandidates: ctorCandidates,
                                    symbolicDeclaringType: importedBaseType
                                )
                            )
                            conversions.ReportByRefStorageMismatch(
                                mismatchLocation,
                                parameters[index].Name ?? "value",
                                expectedType,
                                storage
                            )
                            return nil
                        }
                    }
                }
            }
            // Issue #3984: GS0214 says the base declares no accessible
            // constructor of this ARITY. Say that only when it is true. Once
            // resolution has actually run (`argsAllTyped`), a base that does
            // declare a constructor callable with this many arguments failed
            // on applicability, not on arity — which is the same situation the
            // ordinary imported-constructor probe reports as GS0267, so the
            // two positions now name the same problem the same way.
            if argsAllTyped && ctors.Any((ctor ConstructorInfo) -> AcceptsArgumentCount(ctor, boundArguments.Count)) {
                if importedBaseType != nil {
                    let matching = ctors
                        .Where((ctor ConstructorInfo) -> AcceptsArgumentCount(ctor, boundArguments.Count))
                        .Take(2)
                        .ToArray()
                    let diagnosticCtor = rejectedCtor ?? (if matching.Length == 1 { matching[0] } else { nil })
                    if diagnosticCtor != nil {
                        let parameters = diagnosticCtor.GetParameters()
                        let limit = if rejectedExpanded {
                            boundArguments.Count
                        } else {
                            Math.Min(boundArguments.Count, parameters.Length)
                        }
                        for var index = 0; index < limit; index++ {
                            let slot = Math.Min(index, parameters.Length - 1)
                            let parameter = parameters[slot]
                            let argument = boundArguments[index]
                            let isParams = ClrOverloadResolution.IsParamsArrayParameter(parameter)
                            let parameterType = MemberLookup.GetClrMethodParameterTypeSymbol(
                                importedBaseType,
                                diagnosticCtor,
                                slot
                            )
                            let target = if isParams && rejectedExpanded {
                                VariadicCarriers.GetElementType(parameterType)
                            } else {
                                parameterType
                            }
                            if !parameter.ParameterType.IsByRef &&
                                (!isParams || rejectedExpanded) &&
                                (
                                    Conversion.NeedsSymbolicNominalProof(argument.Type) ||
                                        Conversion.NeedsSymbolicNominalProof(target)
                                ) &&
                                target != TypeSymbol.Error {
                                let conversion = conversions.ClassifyArgumentConversion(argument, target)
                                if !conversion.IsImplicit &&
                                    !ExpressionBinder.IsImplicitConstantNarrowingArgument(argument, target) &&
                                    !conversions.CanApplyUserDefinedImplicitArgumentConversion(argument, target) {
                                    if conversion.IsExplicit {
                                        Diagnostics.ReportCannotConvertImplicitly(
                                            argLocation(index),
                                            argument.Type,
                                            target
                                        )
                                    } else {
                                        Diagnostics.ReportCannotConvert(argLocation(index), argument.Type, target)
                                    }
                                    return nil
                                }
                            }
                        }
                    }
                }
                Diagnostics.ReportNoApplicableOverload(location, clrBase.Name)
            } else {
                Diagnostics.ReportNoMatchingBaseConstructor(location, clrBase.Name, boundArguments.Count)
            }
            return nil
        }
        let ctorParams = bestCtor.GetParameters()
        var sourceToParameter = default(ImmutableArray[int32])
        if !argumentNames.IsDefault {
            if !ClrOverloadResolution.TryBuildNamedArgumentReordering(
                bestCtor,
                boundArguments.Count,
                argumentNames,
                isExpanded,
                out var mapping
            ) {
                Diagnostics.ReportNoMatchingBaseConstructor(location, clrBase.Name, boundArguments.Count)
                return nil
            }
            if isExpanded {
                for var i = 0; i < mapping.Length; i++ {
                    if mapping[i] == ctorParams.Length - 1 && argumentNames[i] != nil {
                        Diagnostics.ReportNoMatchingBaseConstructor(argLocation(i), clrBase.Name, boundArguments.Count)
                        return nil
                    }
                }
            }
            sourceToParameter = ImmutableArray.Create(mapping)
        }
        let SourceIndexAt = (parameterIndex int32) -> if sourceToParameter.IsDefault {
            if parameterIndex < boundArguments.Count {
                parameterIndex
            } else {
                -1
            }
        } else {
            sourceToParameter.IndexOf(parameterIndex)
        }
        let ParameterSyntaxAt = (parameterIndex int32) -> {
            let sourceIndex = SourceIndexAt(parameterIndex)
            return if sourceIndex >= 0 { argSyntax?(sourceIndex) } else { default(ExpressionSyntax?) }
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(
            bestCtor,
            out var unsupportedBaseCtor,
            checkDeclaringType: false
        ) {
            Diagnostics.ReportUnsupportedCompilerFeatureRequired(
                location,
                unsupportedBaseCtor.SymbolName,
                unsupportedBaseCtor.FeatureName
            )
        }
        // Issue #1812: mirror RebindFormattableInterpolationArguments (the
        // step every ExpressionBinder CLR-call path runs) — now that overload
        // resolution has selected `bestCtor`, re-lower each interpolated-string
        // `: base(...)` argument whose chosen parameter is
        // IFormattable/FormattableString-shaped to
        // FormattableStringFactory.Create(...). A no-op (and safe) when the caller has no
        // bindInterpolatedStringAsFormattable delegate wired or no argSyntax was
        // supplied.
        if argSyntax != nil && bindInterpolatedStringAsFormattable != nil {
            for var i = 0; i < boundArguments.Count; i++ {
                let slot = if sourceToParameter.IsDefault {
                    Math.Min(i, ctorParams.Length - 1)
                } else {
                    sourceToParameter[i]
                }
                let target = if isExpanded && slot == ctorParams.Length - 1 {
                    ClrOverloadResolution.GetParamsElementClrType(ctorParams[slot].ParameterType)
                } else {
                    ctorParams[slot].ParameterType
                }
                if OverloadResolver.UnwrapNamedArgumentValue(
                    argSyntax(i)
                ) is InterpolatedStringExpressionSyntax interpolated &&
                    target != nil &&
                    ClrOverloadResolution.IsFormattableStringTarget(target) {
                    let rebound = bindInterpolatedStringAsFormattable!!(interpolated, nil)
                    if isExpanded &&
                        slot == ctorParams.Length - 1 &&
                        VariadicCarriers.IsAddCollection(ctorParams[^1].ParameterType) {
                        rebound.ImplicitConversionOperand = boundArguments[i]
                    }
                    boundArguments[i] = rebound
                }
            }
        }
        // Issue #3984: the open definition's constructor is where the parameter
        // types still mention the base's own generic parameters; `clrBase` has
        // already erased them.
        let openBaseDefinition = if clrBase.IsConstructedGenericType {
            clrBase.GetGenericTypeDefinition()
        } else {
            default(Type?)
        }
        let openBaseCtorParams = TryGetOpenBaseConstructorParameters(openBaseDefinition, bestCtor)
        let baseTypeArguments = if importedBaseType is ImportedTypeSymbol importedBase {
            importedBase.TypeArguments
        } else {
            default(ImmutableArray[TypeSymbol])
        }
        // Issue #306 (item 2): honor `ref`/`out`/`in` base-constructor parameters.
        // For a by-ref parameter the bound argument must already be an address-of
        // expression (`&x`); the emitter forwards the address rather than a value.
        let baseCtorCandidates = List[MethodBase](ctors.Length)
        for baseCtor in ctors {
            baseCtorCandidates.Add(baseCtor)
        }
        using let _ = Diagnostics.PushCallDiagnosticContext(
            DiagnosticBag.CallDiagnosticContext(
                callText: location.Text,
                callSpan: TextSpan(0, location.Text?.Length ?? 0),
                calleeName: clrBase.Name,
                calleeMethod: bestCtor,
                methodCandidates: baseCtorCandidates,
                symbolicDeclaringType: importedBaseType
            )
        )
        // Issue #506 follow-up: when overload resolution selected the expanded
        // form of a `params T[]` base ctor (e.g. `init() : base(1, 2, 3, 4)`
        // flowing into a C# `Base(int x, params int[] tail)`), pack the trailing
        // positional arguments into a synthesised slice/array first. The fixed
        // leading parameters and the synthesised array slot then go through the
        // same per-parameter ref/conversion loop as the normal-form path.
        let baseCtorCallerInfoForLoop = if substituteCallerInfo {
            CallerInfo.ForPositionalClrCall(
                location,
                getCurrentFunction(),
                ctorParams,
                ParameterSyntaxAt,
                ctorParams.Length
            )
        } else {
            default(CallerInfoContext)
        }
        var orderedArgs ImmutableArray[BoundExpression]
        if isExpanded {
            let paramsIndex = ctorParams.Length - 1
            let paramArrayType = ctorParams[paramsIndex].ParameterType
            let elementClrType Type? = ClrOverloadResolution.GetParamsElementClrType(paramArrayType)
            // Issue #3984 (review): the packed array is what the emitter pushes
            // at the base call, so it has to be built over the SYMBOLIC element
            // — `params T[]` on a `Base[T]` is `!T0[]`, not the erased
            // `object[]` the constructed type reports. Building the erased one
            // boxed each element and handed an `object[]` to a MemberRef whose
            // signature says `T0[]`, which ILVerify rejects.
            let projectedParams = TryProjectSymbolicBaseParameterType(
                openBaseCtorParams,
                openBaseDefinition,
                baseTypeArguments,
                paramsIndex
            )?.UnwrapAnyNullability()
            let symbolicParamsSlice SliceTypeSymbol? = projectedParams as SliceTypeSymbol
            let projectedElement = if projectedParams == nil {
                TypeSymbol.Error
            } else {
                VariadicCarriers.GetElementType(projectedParams)
            }
            // Preserve the imported element's nullability and symbolic shape.
            let elementTypeSymbol = symbolicParamsSlice?.ElementType ??
                (if projectedElement != TypeSymbol.Error { projectedElement } else { nil }) ??
                (
                    if elementClrType == nil {
                        TypeSymbol.Object
                    } else {
                        ReadParamsElementShape(ctorParams[paramsIndex])
                    }
                )
            let sliceType = symbolicParamsSlice ?? SliceTypeSymbol.Get(elementTypeSymbol)
            let tailCount = Math.Max(0, boundArguments.Count - paramsIndex)
            let packed = ImmutableArray.CreateBuilder[BoundExpression](tailCount)
            for var j = 0; j < tailCount; j++ {
                let srcIndex = paramsIndex + j
                let element = conversions.BindParamsElementConversion(
                    argLocation(srcIndex),
                    boundArguments[srcIndex],
                    ctorParams[paramsIndex],
                    elementTypeSymbol
                )
                packed.Add(VariadicCarriers.KeepOriginalAddElement(paramArrayType, boundArguments[srcIndex], element))
            }
            let arrayExpr = BoundArrayCreationExpression(syntax: nil, sliceType, packed.MoveToImmutable())
            let expandedBuilder = ImmutableArray.CreateBuilder[BoundExpression](ctorParams.Length)
            for var i = 0; i < paramsIndex; i++ {
                let sourceIndex = SourceIndexAt(i)
                expandedBuilder.Add(
                    if sourceIndex >= 0 {
                        boundArguments[sourceIndex]
                    } else {
                        ConversionClassifier.CreateOptionalDefaultArgument(
                            ctorParams[i],
                            callerInfo: baseCtorCallerInfoForLoop
                        )
                    }
                )
            }
            let carrierType = projectedParams ?? ClrNullability.GetParameterTypeSymbol(ctorParams[paramsIndex])
            expandedBuilder.Add(
                VariadicCarriers.WrapImportedParams(
                    conversions,
                    Diagnostics,
                    arrayExpr.Syntax,
                    paramArrayType,
                    carrierType,
                    elementTypeSymbol,
                    arrayExpr
                )
            )
            orderedArgs = expandedBuilder.MoveToImmutable()
        } else if sourceToParameter.IsDefault {
            // Issue #3984 (review): a constructor selected with OMITTED optional
            // parameters supplies fewer arguments than it has parameters, and
            // the per-parameter loop below walks the parameters. Materialize the
            // omitted defaults first — the same step every ordinary CLR call
            // site runs — or the loop indexes past the supplied arguments and
            // the compiler crashes with an IndexOutOfRangeException. Before this
            // fix the case was unreachable from an erased argument only because
            // resolution never ran at all.
            orderedArgs = ConversionClassifier.AppendOmittedOptionalArguments(
                boundArguments.ToImmutable(),
                ctorParams,
                callerInfo: baseCtorCallerInfoForLoop
            )
        } else {
            let namedBuilder = ImmutableArray.CreateBuilder[BoundExpression](ctorParams.Length)
            for var i = 0; i < ctorParams.Length; i++ {
                let sourceIndex = SourceIndexAt(i)
                namedBuilder.Add(
                    if sourceIndex >= 0 {
                        boundArguments[sourceIndex]
                    } else {
                        ConversionClassifier.CreateOptionalDefaultArgument(
                            ctorParams[i],
                            callerInfo: baseCtorCallerInfoForLoop
                        )
                    }
                )
            }
            orderedArgs = namedBuilder.MoveToImmutable()
        }
        let refKindsBuilder = ImmutableArray.CreateBuilder[RefKind](ctorParams.Length)
        let convertedArgs = ImmutableArray.CreateBuilder[BoundExpression](ctorParams.Length)
        for var i = 0; i < ctorParams.Length; i++ {
            // Synthesized defaults and params arrays have no source argument.
            let sourceIndex = SourceIndexAt(i)
            let argLoc = if (isExpanded && i == ctorParams.Length - 1) || sourceIndex < 0 {
                location
            } else {
                argLocation(sourceIndex)
            }
            let clrParamType = ctorParams[i].ParameterType
            if clrParamType.IsByRef {
                if sourceIndex < 0 &&
                    ConversionClassifier.IsImplicitInClrParameter(ctorParams[i]) &&
                    TryProjectSymbolicBaseInPointeeType(
                        openBaseCtorParams,
                        openBaseDefinition,
                        baseTypeArguments,
                        i
                    ) is {} optionalPointee {
                    orderedArgs = orderedArgs.SetItem(
                        i,
                        ConversionClassifier.CreateOptionalDefaultArgument(
                            ctorParams[i],
                            parameterType: optionalPointee,
                            callerInfo: baseCtorCallerInfoForLoop
                        )
                    )
                }
                let refKind = RefCapabilities.GetParameterRefKind(ctorParams[i])
                refKindsBuilder.Add(refKind)
                // Issue #4400: a plain argument at an imported `in` base
                // constructor parameter is passed by readonly reference.
                // For a generic base (`Base<T>(in T)`) the pointee is projected
                // through the base's own type arguments exactly as the by-value
                // branch below projects its target (#3984); the erased closed
                // `object&` is not what the emitted `.ctor(!0&)` takes.
                if ConversionClassifier.IsImplicitInClrArgument(orderedArgs[i], ctorParams[i]) {
                    let inPointee = TryProjectSymbolicBaseInPointeeType(
                        openBaseCtorParams,
                        openBaseDefinition,
                        baseTypeArguments,
                        i
                    ) ??
                        ConversionClassifier.GetImplicitInClrPointeeType(
                            ctorParams[i],
                            i,
                            method: nil,
                            receiverType: nil,
                            symbolicMethodTypeArgs: default(ImmutableArray[TypeSymbol?])
                        )
                    let inLocation = argLoc
                    convertedArgs.Add(
                        (
                            if conversions.TryRejectClrPlatformContainerArgument(
                                orderedArgs[i],
                                ctorParams[i],
                                inPointee,
                                inLocation,
                                out var rejectedArgument
                            ) {
                                rejectedArgument
                            } else {
                                conversions.BindImplicitInArgument(
                                    inLocation,
                                    orderedArgs[i],
                                    inPointee,
                                    parameter: nil
                                )
                            }
                        )
                    )
                    continue
                }
                if ConversionClassifier.IsPlainValueArgument(orderedArgs[i]) {
                    Diagnostics.ReportArgumentMustBePassedByRef(argLoc, i + 1, clrBase.Name)
                    convertedArgs.Add(BoundErrorExpression(orderedArgs[i].Syntax))
                    continue
                }
                if !IsCompatibleExplicitByRefBaseArgument(orderedArgs[i], refKind, out var explicitClrRefKind) {
                    if explicitClrRefKind != RefKind.None && explicitClrRefKind != refKind {
                        Diagnostics.ReportRefKindMismatch(
                            argLoc,
                            i + 1,
                            ctorParams[i].Name ?? "value",
                            refKindToString(refKind),
                            refKindToString(explicitClrRefKind)
                        )
                    } else {
                        Diagnostics.ReportReadOnlyArgumentForWritableRef(
                            argLoc,
                            i + 1,
                            clrBase.Name,
                            refKindToString(refKind)
                        )
                    }
                    convertedArgs.Add(BoundErrorExpression(orderedArgs[i].Syntax))
                    continue
                }
                // A by-ref argument is forwarded as-is (it is already a managed
                // pointer, e.g. the result of `&x`); no value conversion applies.
                if ByRefStorageMatching.TryGetStorageType(orderedArgs[i], refKind) is {} baseByRefStorage {
                    let baseByRefPointee = ByRefStorageMatching.PreserveNominalClrPointeeType(
                        clrParamType,
                        TryProjectSymbolicBaseInPointeeType(
                            openBaseCtorParams,
                            openBaseDefinition,
                            baseTypeArguments,
                            i
                        ) ??
                            ConversionClassifier.GetImplicitInClrPointeeType(
                                ctorParams[i],
                                i,
                                method: nil,
                                receiverType: nil,
                                symbolicMethodTypeArgs: default(ImmutableArray[TypeSymbol?])
                            )
                    )
                    let syntheticParameter = ParameterSymbol(
                        ctorParams[i].Name ?? "value",
                        baseByRefPointee,
                        refKind: refKind
                    )
                    let reference = ByRefStorageMatching.ResolveExplicitInArgument(
                        orderedArgs[i],
                        baseByRefPointee,
                        refKind
                    )
                    if baseByRefPointee != TypeSymbol.Error &&
                        !conversions.CheckByRefArgumentStorage(
                            argLoc,
                            syntheticParameter,
                            baseByRefStorage,
                            baseByRefPointee,
                            reference
                        ) {
                        conversions.ReportByRefStorageMismatch(
                            argLoc,
                            ctorParams[i].Name ?? "value",
                            baseByRefPointee,
                            baseByRefStorage
                        )
                        convertedArgs.Add(BoundErrorExpression(orderedArgs[i].Syntax))
                        continue
                    }
                    convertedArgs.Add(reference)
                    continue
                }
                convertedArgs.Add(orderedArgs[i])
                continue
            }
            refKindsBuilder.Add(RefKind.None)
            // The expanded slot was already packed using the selected parameter's element type and carrier.
            if isExpanded && i == ctorParams.Length - 1 {
                convertedArgs.Add(orderedArgs[i])
                continue
            }
            var targetType = ClrNullability.GetParameterTypeSymbol(ctorParams[i])
            // Issue #3984: for a GENERIC base the erased CLR parameter type
            // above is not what the emitter writes. `List[T]`'s CLR shape is
            // `List<object>`, so `ctorParams[i].ParameterType` is
            // `IEnumerable<object>` — but the base-constructor MemberRef is
            // parented at the SYMBOLIC TypeSpec, and its signature reads
            // `IEnumerable<!T0>`. Converting to the erased shape therefore
            // targets a type the call does not have: for an argument with no
            // CLR identity (`[]T`) `Conversion` has no rule at all and the
            // whole initializer failed, and for one that does
            // (`[]string`, `(int32, object)`) it silently succeeded and left
            // ILVerify's StackUnexpected in the emitted constructor. Recover
            // the symbolic parameter by substituting the base's own type
            // arguments into the OPEN definition's constructor — the same
            // projection `ConversionClassifier.TrySubstituteParameterTypeFrom
            // Receiver` applies to an imported instance call's parameters.
            var orderedArg = orderedArgs[i]
            let symbolicTarget TypeSymbol? = TryProjectSymbolicBaseParameterType(
                openBaseCtorParams,
                openBaseDefinition,
                baseTypeArguments,
                i
            )
            if symbolicTarget != nil {
                targetType = symbolicTarget
            }
            // Issue #3984 (review follow-up): an omitted optional is
            // materialised from the parameter's ERASED CLR type, so
            // `T fallback = default` on a `Base[T]` arrives as
            // `default(object)` and meets a symbolic `T` slot it cannot
            // convert to. Re-materialise it at the recovered target instead —
            // the same recovery #1471 applies to an explicit `default`
            // argument, and the reason it matters is identical: `default(T)`
            // must reify over the real slot rather than lower to `ldnull`.
            if symbolicTarget != nil && sourceIndex < 0 {
                orderedArg = ConversionClassifier.CreateOptionalDefaultArgument(
                    ctorParams[i],
                    parameterType: symbolicTarget,
                    callerInfo: baseCtorCallerInfoForLoop
                )
            }
            if ClrOverloadResolution.IsParamsArrayParameter(ctorParams[i]) &&
                VariadicCarriers.CanUseClrParamsArrayView(
                    orderedArg.Type,
                    targetType,
                    if symbolicTarget == nil { ctorParams[i] } else { nil }
                ) {
                convertedArgs.Add(orderedArg)
                continue
            }
            if orderedArg.Type != targetType &&
                !conversions.ClassifyArgumentConversion(orderedArg, targetType).IsImplicit &&
                conversions.TryApplyUserDefinedImplicitArgumentConversion(
                    orderedArg,
                    targetType,
                    out var implicitArgument
                ) {
                convertedArgs.Add(implicitArgument)
                continue
            }
            if conversions.TryRejectClrPlatformContainerArgument(
                orderedArg,
                ctorParams[i],
                targetType,
                argLoc,
                out var rejectedValueArgument
            ) {
                convertedArgs.Add(rejectedValueArgument)
                continue
            }
            if symbolicTarget == nil &&
                DeclarationBinderHandleQueries.MatchesReflectionType(orderedArg.Type, clrParamType, $scope.References) {
                convertedArgs.Add(orderedArg)
            } else if orderedArg.Type == targetType {
                convertedArgs.Add(orderedArg)
            } else {
                convertedArgs.Add(conversions.BindConversion(argLoc, orderedArg, targetType))
            }
        }
        var finalArgs = convertedArgs.MoveToImmutable()
        if !sourceToParameter.IsDefault &&
            !TryPreserveBaseArgumentOrder(
                finalArgs,
                sourceToParameter,
                location,
                clrBase.Name,
                out finalArgs,
                isExpanded
            ) {
            return nil
        }
        return BaseConstructorInitializer(finalArgs, bestCtor, refKindsBuilder.ToImmutable())
    }

    private func BindConstructorInitializerArgument(syntax ExpressionSyntax) BoundExpression {
        let syntax = OverloadResolver.UnwrapNamedArgumentValue(syntax)
        if ExpressionBinder.IsTargetDependentBlockArgumentSyntax(syntax) {
            return BoundErrorExpression(syntax)
        }
        if !ExpressionBinder.IsTargetTypedBranchyArgumentSyntax(syntax) {
            return bindExpression(syntax)
        }
        let previous = binderCtx.DeferTargetlessConditional
        this.binderCtx.DeferTargetlessConditional = true
        try {
            return bindExpression(syntax)
        } finally {
            this.binderCtx.DeferTargetlessConditional = previous
        }
    }

    private func TryPreserveBaseArgumentOrder(
        arguments ImmutableArray[BoundExpression],
        mapping ImmutableArray[int32],
        location TextLocation,
        baseName string,
        out ordered ImmutableArray[BoundExpression],
        isExpanded bool = false
    ) bool {
        ordered = if isExpanded {
            OverloadResolver.PreserveExpandedArgumentEvaluationOrder(arguments, mapping)
        } else {
            OverloadResolver.PreserveMappedArgumentEvaluationOrder(arguments, mapping)
        }
        if ordered.Equals(arguments) {
            for var i = 1; i < mapping.Length; i++ {
                if mapping[i - 1] > mapping[i] {
                    Diagnostics.ReportNoMatchingBaseConstructor(location, baseName, mapping.Length)
                    return false
                }
            }
        }
        return true
    }

    private func TryMapSourceBaseArguments(
        argumentList SeparatedSyntaxList[ExpressionSyntax],
        arguments ImmutableArray[BoundExpression],
        parameters ImmutableArray[ParameterSymbol],
        baseName string,
        out mapping ImmutableArray[int32]
    ) bool {
        mapping = default(ImmutableArray[int32])
        if !overloads.TryReorderUserCallArguments(
            argumentList,
            arguments,
            parameters.Length,
            (i int32) -> parameters[i].CallSiteName,
            (i int32) -> parameters[i].HasExplicitDefaultValue,
            baseName,
            out var parameterSyntax,
            out _
        ) {
            return false
        }
        let builder = ImmutableArray.CreateBuilder[int32](argumentList.Count)
        for var i = 0; i < argumentList.Count; i++ {
            builder.Add(Array.IndexOf(parameterSyntax, argumentList[i]))
        }
        mapping = builder.MoveToImmutable()
        return true
    }

    /// Issue #4453: a `: base(...)` argument is code of the
    /// constructor's class but is bound outside its body, so the
    /// protected-receiver pass runs over the resolved initializer's final
    /// arguments, after constructor resolution has rebound any deferred
    /// (target-dependent) argument. Primary and explicit constructors both
    /// call this. Final method-group and pointer validation belongs here
    /// for the same reason.
    /// @param initializer The resolved base-constructor initializer, if resolution succeeded.
    private func ReportInitializerDiagnostics(initializer BaseConstructorInitializer?) {
        if initializer == nil {
            return
        }
        for argument in initializer.Arguments {
            ProtectedReceiverDiagnostics.Report(argument, getCurrentFunction(), Diagnostics)
            MethodGroupDiagnostics.ReportUnresolved(argument, Diagnostics)
            LambdaBinder.ReportUnmaterializedNilLambdas(argument, Diagnostics)
        }
    }

    private func RebindDeferredArgumentsWithCommonClrTargets(
        constructors []ConstructorInfo,
        boundArguments ImmutableArray[BoundExpression].Builder,
        importedBaseType TypeSymbol? = nil
    ) {
        let deferred = List[int32]()
        for var i = 0; i < boundArguments.Count; i++ {
            if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(boundArguments[i], out _) {
                deferred.Add(i)
            }
        }
        if deferred.Count == 0 {
            return
        }
        let deferredSet = HashSet[int32](deferred)
        let applicabilityArgumentTypes = [boundArguments.Count]Type?
        for var i = 0; i < boundArguments.Count; i++ {
            if deferredSet.Contains(i) {
                applicabilityArgumentTypes[i] = ClrOverloadResolution.DefaultLiteralArgumentType
                continue
            }
            let argumentType Type? = getEffectiveArgumentClrTypeForOverloadResolution(boundArguments[i].Type)
            if argumentType == nil && boundArguments[i].Type != TypeSymbol.Null {
                return
            }
            applicabilityArgumentTypes[i] = argumentType
        }
        let delegateArgumentCheck = ExpressionBinder.MakeDelegateArgumentCheck(boundArguments)
        let compatible = List[(Constructor ConstructorInfo, Parameters[]ParameterInfo)]()
        for constructor in constructors {
            let parameters = constructor.GetParameters()
            if parameters.Length != boundArguments.Count {
                continue
            }
            var deferredTargetsMatch = true
            for index in deferred {
                var targetClrType = parameters[index].ParameterType
                if targetClrType.IsByRef {
                    targetClrType = targetClrType.GetElementType() ?? targetClrType
                }
                if !ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(boundArguments[index], out var syntax) ||
                    !ExpressionBinder.CanTargetDependentBlockArgument(
                        syntax,
                        ClrNullability.GetParameterTypeSymbol(parameters[index])
                    ) {
                    deferredTargetsMatch = false
                    break
                }
            }
            if !deferredTargetsMatch {
                continue
            }
            let delegateCheck(int32, Type) -> ClrOverloadResolution.ImplicitConversionKind? = (
                index int32,
                targetType Type
            ) -> if deferredSet.Contains(index) { nil } else { delegateArgumentCheck?(index, targetType) }
            let resolution = ClrOverloadResolution.Resolve[ConstructorInfo](
                []ConstructorInfo{constructor},
                applicabilityArgumentTypes,
                constantNarrowingArgumentCheck: ExpressionBinder.MakeConstantNarrowingArgumentCheck(boundArguments),
                structuralProjectionArgumentCheck: ExpressionBinder.MakeStructuralProjectionArgumentCheck(
                    boundArguments,
                    nativeConversions: conversions
                ),
                erasedArgumentMismatchCheck: ExpressionBinder.MakeErasedArgumentMismatchCheck(boundArguments),
                delegateArgumentCheck: delegateCheck,
                symbolicArgumentConversionClassifier: ExpressionBinder.MakeSymbolicArgumentConversionClassifier(
                    boundArguments,
                    nativeConversions: conversions,
                    receiverType: importedBaseType
                )
            )
            if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved {
                compatible.Add((constructor, parameters))
            }
        }
        for index in deferred {
            var commonTargetType Type? = nil
            var commonTargetParameter ParameterInfo? = nil
            var targetsDisagree = false
            for candidate in compatible {
                var candidateTargetType = candidate.Parameters[index].ParameterType
                if candidateTargetType.IsByRef {
                    candidateTargetType = candidateTargetType.GetElementType() ?? candidateTargetType
                }
                if commonTargetType == nil {
                    commonTargetType = candidateTargetType
                    commonTargetParameter = candidate.Parameters[index]
                } else if !ClrTypeUtilities.AreSame(commonTargetType, candidateTargetType) {
                    targetsDisagree = true
                    break
                }
            }
            if commonTargetParameter == nil || targetsDisagree {
                continue
            }
            let targetType = ClrNullability.GetParameterTypeSymbol(commonTargetParameter)
            boundArguments[index] = conversions.BindConversion(
                boundArguments[index].Syntax?.Location ?? default(TextLocation),
                boundArguments[index],
                targetType
            )
        }
    }

    /// Resolves a base-constructor initializer against a GSharp base class's constructors (issue #306).
    /// Returns `null` (after reporting a diagnostic) when no match.
    private func ResolveGSharpBaseConstructor(
        argLocation(int32) -> TextLocation,
        derivedNameForDiag string,
        baseClassSymbol StructSymbol?,
        boundArguments ImmutableArray[BoundExpression].Builder,
        location TextLocation,
        argSyntax((int32) -> ExpressionSyntax?)? = nil,
        substituteCallerInfo bool = true,
        argumentList SeparatedSyntaxList[ExpressionSyntax]? = nil
    ) BaseConstructorInitializer? {
        if baseClassSymbol == nil {
            Diagnostics.ReportNoMatchingBaseConstructor(location, derivedNameForDiag, boundArguments.Count)
            return nil
        }
        var names = default(ImmutableArray[string])
        if argumentList != nil && !overloads.TryAnalyzeCallArgumentLayout(argumentList, out _, out names) {
            return nil
        }
        let namedList = if names.IsDefault { default(SeparatedSyntaxList[ExpressionSyntax]?) } else { argumentList }
        // Issue #1060: when the base class declares explicit `init(...)`
        // constructors, the `: base(args)` initializer must resolve against the
        // full overload set — every explicit init plus (when present) the
        // synthesized primary-constructor designated init — selecting the best
        // overload by argument types, mirroring C# where a derived constructor
        // may chain to any accessible base constructor. The primary-only fast
        // path below covers classes that declare no explicit init bodies.
        // Issue #1087: a constructed generic base (e.g. `Base[int32]`) does not
        // carry its own explicit-constructor table — consult the open
        // definition's via EffectiveExplicitConstructors.
        if !baseClassSymbol.EffectiveExplicitConstructors.IsDefaultOrEmpty {
            return ResolveGSharpExplicitBaseConstructor(
                argLocation,
                baseClassSymbol,
                boundArguments,
                location,
                argSyntax,
                substituteCallerInfo,
                namedList,
                names
            )
        }
        let baseParams = baseClassSymbol.PrimaryConstructorParameters
        var requiredCount = baseParams.Length
        while requiredCount > 0 && baseParams[requiredCount - 1].HasExplicitDefaultValue {
            requiredCount--
        }
        if boundArguments.Count < requiredCount || boundArguments.Count > baseParams.Length {
            Diagnostics.ReportNoMatchingBaseConstructor(location, baseClassSymbol.Name, boundArguments.Count)
            return nil
        }
        var mapping = default(ImmutableArray[int32])
        if namedList != nil {
            let reported = Diagnostics.Count
            if !TryMapSourceBaseArguments(
                namedList,
                boundArguments.ToImmutable(),
                baseParams,
                baseClassSymbol.Name,
                out mapping
            ) {
                // The count check passes when a named argument fills an optional
                // slot and leaves a required one empty. The mapping rejects that
                // layout without a diagnostic.
                if Diagnostics.Count == reported {
                    Diagnostics.ReportNoMatchingBaseConstructor(location, baseClassSymbol.Name, boundArguments.Count)
                }
                return nil
            }
        }
        let SourceIndexAt = (parameterIndex int32) -> if mapping.IsDefault {
            parameterIndex
        } else {
            mapping.IndexOf(parameterIndex)
        }
        let primaryBaseCallerInfo = if substituteCallerInfo {
            CallerInfo.ForPositionalUserCall(
                location,
                getCurrentFunction(),
                baseParams,
                (k int32) -> {
                    let sourceIndex = SourceIndexAt(k)
                    return if sourceIndex >= 0 && sourceIndex < boundArguments.Count {
                        argSyntax?(sourceIndex) ?? (boundArguments[sourceIndex].Syntax as ExpressionSyntax)
                    } else {
                        default(ExpressionSyntax?)
                    }
                },
                baseParams.Length
            )
        } else {
            default(CallerInfoContext)
        }
        let convertedArgs = ImmutableArray.CreateBuilder[BoundExpression](baseParams.Length)
        for var i = 0; i < baseParams.Length; i++ {
            let parameter = baseParams[i]
            let sourceIndex = SourceIndexAt(i)
            if sourceIndex < 0 || sourceIndex >= boundArguments.Count {
                convertedArgs.Add(
                    OverloadResolver.CreateOptionalUserDefaultArgument(parameter, parameter.Type, primaryBaseCallerInfo)
                )
                continue
            }
            var argument = boundArguments[sourceIndex]
            if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(argument, out _) {
                argument = conversions.BindConversion(argLocation(sourceIndex), argument, parameter.Type)
                boundArguments[sourceIndex] = argument
            }
            if parameter.RefKind != RefKind.None && !IsImplicitInArgument(parameter, argument) {
                if !IsCompatibleExplicitByRefBaseArgument(argument, parameter.RefKind, out _) ||
                    !TryGetAddressedArgumentType(argument, out var addressedType) ||
                    (
                        addressedType != parameter.Type &&
                            !ByRefStorageMatching.AreSameStorageType(addressedType, parameter.Type, out _, out _, out _)
                    ) {
                    Diagnostics.ReportNoMatchingBaseConstructor(location, baseClassSymbol.Name, boundArguments.Count)
                    return nil
                }
                let _ = conversions.CheckByRefArgumentStorage(
                    argLocation(sourceIndex),
                    parameter,
                    addressedType,
                    parameter.Type,
                    argument
                )
                convertedArgs.Add(argument)
                continue
            }
            // Issue #3907: an `@AllowNull` base-constructor parameter declares
            // that it accepts a nil-carrying input.
            if ConversionClassifier.AcceptsNilAnnotatedArgument(parameter, argument.Type, parameter.Type) {
                convertedArgs.Add(
                    if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
                        conversions.CreateImplicitInReference(argument, parameter.Type)
                    } else {
                        argument
                    }
                )
                continue
            }
            if argument.Type != parameter.Type &&
                !Conversion.Classify(argument.Type, parameter.Type).IsImplicit &&
                !ExpressionBinder.IsImplicitConstantNarrowingArgument(argument, parameter.Type) {
                if argument.Type != TypeSymbol.Error {
                    Diagnostics.ReportNoMatchingBaseConstructor(location, baseClassSymbol.Name, boundArguments.Count)
                }
                return nil
            }
            convertedArgs.Add(
                if RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) {
                    conversions.BindImplicitInArgument(argLocation(sourceIndex), argument, parameter.Type, parameter)
                } else {
                    conversions.BindConversion(argLocation(sourceIndex), argument, parameter.Type)
                }
            )
        }
        var finalArgs = convertedArgs.MoveToImmutable()
        if !mapping.IsDefault &&
            !TryPreserveBaseArgumentOrder(finalArgs, mapping, location, baseClassSymbol.Name, out finalArgs) {
            return nil
        }
        return BaseConstructorInitializer(finalArgs, baseClassSymbol)
    }

    /// Issue #1060: resolves a `: base(args)` initializer against the explicit
    /// `init(...)` constructors declared on a GSharp base class (which already
    /// includes the synthesized primary-constructor designated init when present),
    /// selecting the best overload by argument types. Returns `null` (after
    /// reporting a diagnostic) when no accessible base constructor matches.
    private func ResolveGSharpExplicitBaseConstructor(
        argLocation(int32) -> TextLocation,
        baseClassSymbol StructSymbol,
        boundArguments ImmutableArray[BoundExpression].Builder,
        location TextLocation,
        argSyntax((int32) -> ExpressionSyntax?)? = nil,
        substituteCallerInfo bool = true,
        namedList SeparatedSyntaxList[ExpressionSyntax]? = nil,
        argumentNames ImmutableArray[string] = default(ImmutableArray[string])
    ) BaseConstructorInitializer? {
        let candidates = ImmutableArray.CreateBuilder[ConstructorSymbol]()
        let candidateMappings = Dictionary[ConstructorSymbol, ImmutableArray[int32]]()
        let sourceArguments = boundArguments.ToImmutable()
        var anyArgIsError = false
        for arg in boundArguments {
            if arg.Type == TypeSymbol.Error {
                anyArgIsError = true
            }
        }
        // Issue #1087: iterate the effective explicit-constructor set (the open
        // definition's, for a constructed generic base) and compare against each
        // candidate's type-argument-substituted parameter signature so that a
        // generic base ctor such as `init(a T)` matches `: base(value)` on a
        // constructed `Base[int32]`.
        for candidate in baseClassSymbol.EffectiveExplicitConstructors {
            let paramTypes = baseClassSymbol.GetConstructorParameterTypesForConstruction(candidate)
            var requiredCount = candidate.Parameters.Length
            while requiredCount > 0 && candidate.Parameters[requiredCount - 1].HasExplicitDefaultValue {
                requiredCount--
            }
            if boundArguments.Count < requiredCount || boundArguments.Count > paramTypes.Length {
                continue
            }
            var mapping = default(ImmutableArray[int32])
            if namedList != nil {
                using let _ = Diagnostics.BeginTransaction()
                if !TryMapSourceBaseArguments(
                    namedList,
                    sourceArguments,
                    candidate.Parameters,
                    baseClassSymbol.Name,
                    out mapping
                ) {
                    continue
                }
            }
            var applicable = true
            for var i = 0; i < boundArguments.Count; i++ {
                let argType = boundArguments[i].Type
                let slot = if mapping.IsDefault { i } else { mapping[i] }
                let paramType = paramTypes[slot]
                let parameter = candidate.Parameters[slot]
                // Issue #4400: a plain argument at an `in` parameter is
                // applicable like a by-value one (it is passed by implicit
                // readonly reference after the ordinary conversion).
                if parameter.RefKind != RefKind.None && !IsImplicitInArgument(parameter, boundArguments[i]) {
                    if !IsCompatibleExplicitByRefBaseArgument(boundArguments[i], parameter.RefKind, out _) ||
                        !TryGetAddressedArgumentType(boundArguments[i], out var addressedType) ||
                        (
                            addressedType != paramType &&
                                !ByRefStorageMatching.AreSameStorageType(addressedType, paramType, out _, out _, out _)
                        ) {
                        applicable = false
                        break
                    }
                    continue
                }
                if (
                    boundArguments[i] is BoundAddressOfExpression and
                        {IsUnmanaged: false} or
                        BoundConditionalAddressExpression
                ) {
                    applicable = false
                    break
                }
                if argType == paramType {
                    continue
                }
                // Error-typed arguments don't disqualify a candidate: a prior
                // diagnostic already explains the bad argument.
                if argType == TypeSymbol.Error {
                    if ExpressionBinder.IsDeferredBranchyArgumentPlaceholder(
                        boundArguments[i],
                        out var deferredSyntax
                    ) &&
                        !ExpressionBinder.CanTargetDependentBlockArgument(deferredSyntax, paramType) {
                        applicable = false
                        break
                    }
                    continue
                }
                // Issue #1307: a constant integer argument that fits a narrower /
                // cross-sign integer parameter is implicitly convertible there
                // (C# §10.2.11, issue #1281), so it must not disqualify the
                // candidate even though the lattice conversion is not implicit.
                if ExpressionBinder.IsImplicitConstantNarrowingArgument(boundArguments[i], paramType) {
                    continue
                }
                if !Conversion.Classify(argType, paramType).IsImplicit {
                    applicable = false
                    break
                }
            }
            if !applicable {
                continue
            }
            candidates.Add(candidate)
            if !mapping.IsDefault {
                candidateMappings.Add(candidate, mapping)
            }
        }
        let best = overloads.SelectBestConstructor(
            candidates.ToImmutable(),
            baseClassSymbol,
            sourceArguments,
            argumentNames
        )
        if best == nil {
            // Suppress the GS0214 cascade when an argument already failed to
            // bind (an error type was produced upstream).
            if !anyArgIsError {
                Diagnostics.ReportNoMatchingBaseConstructor(location, baseClassSymbol.Name, boundArguments.Count)
            }
            return nil
        }
        let bestParamTypes = baseClassSymbol.GetConstructorParameterTypesForConstruction(best)
        _ = candidateMappings.TryGetValue(best, out var selectedMapping)
        let SourceIndexAt = (parameterIndex int32) -> if selectedMapping.IsDefault {
            parameterIndex
        } else {
            selectedMapping.IndexOf(parameterIndex)
        }
        let explicitBaseCallerInfo = if substituteCallerInfo {
            CallerInfo.ForPositionalUserCall(
                location,
                getCurrentFunction(),
                best.Parameters,
                (k int32) -> {
                    let sourceIndex = SourceIndexAt(k)
                    return if sourceIndex >= 0 && sourceIndex < boundArguments.Count {
                        argSyntax?(sourceIndex) ?? (boundArguments[sourceIndex].Syntax as ExpressionSyntax)
                    } else {
                        default(ExpressionSyntax?)
                    }
                },
                best.Parameters.Length
            )
        } else {
            default(CallerInfoContext)
        }
        let convertedArgs = ImmutableArray.CreateBuilder[BoundExpression](best.Parameters.Length)
        for var i = 0; i < best.Parameters.Length; i++ {
            let sourceIndex = SourceIndexAt(i)
            if sourceIndex < 0 || sourceIndex >= boundArguments.Count {
                convertedArgs.Add(
                    OverloadResolver.CreateOptionalUserDefaultArgument(
                        best.Parameters[i],
                        bestParamTypes[i],
                        explicitBaseCallerInfo
                    )
                )
                continue
            }
            let argument = boundArguments[sourceIndex]
            if IsImplicitInArgument(best.Parameters[i], argument) {
                convertedArgs.Add(
                    conversions.BindImplicitInArgument(
                        argLocation(sourceIndex),
                        argument,
                        bestParamTypes[i],
                        best.Parameters[i]
                    )
                )
            } else if best.Parameters[i].RefKind != RefKind.None {
                if TryGetAddressedArgumentType(argument, out var selectedAddressedType) &&
                    selectedAddressedType != TypeSymbol.Error &&
                    bestParamTypes[i] != TypeSymbol.Error {
                    let _ = conversions.CheckByRefArgumentStorage(
                        argLocation(sourceIndex),
                        best.Parameters[i],
                        selectedAddressedType,
                        bestParamTypes[i],
                        argument
                    )
                }
                convertedArgs.Add(argument)
            } else {
                convertedArgs.Add(conversions.BindConversion(argLocation(sourceIndex), argument, bestParamTypes[i]))
            }
        }
        var finalArgs = convertedArgs.MoveToImmutable()
        if !selectedMapping.IsDefault &&
            !TryPreserveBaseArgumentOrder(finalArgs, selectedMapping, location, baseClassSymbol.Name, out finalArgs) {
            return nil
        }
        return BaseConstructorInitializer(finalArgs, baseClassSymbol, best)
    }

    /// Issue #306 / #2766: binds standalone user-defined constructors (`init(...)`)
    /// declared in a class or plain struct body. Each constructor becomes a (cref:ConstructorSymbol)
    /// whose body is bound in (cref:Binder.BindProgram(BoundGlobalScope, ReferenceResolver)) as an
    /// instance-method body and
    /// emitted/interpreted as a `.ctor`.
    private func BindConstructorDeclarations(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        $package PackageSymbol,
        baseClassSymbol StructSymbol?,
        importedBaseType TypeSymbol?
    ) {
        // ADR-0065 §5: a class with a primary-constructor parameter list and
        // no explicit `init(...)` body still needs ExplicitConstructors set up
        // for the convenience-init self-delegation lookup, but the emitter
        // already handles the primary-ctor-only case via its existing
        // ClassPrimaryCtorHandles path. We only need to materialize a
        // synthesized designated ConstructorSymbol when there are also
        // explicit init(...) bodies (so that primary becomes a peer in the
        // overload set), or when a class needs an init(...) overload for
        // diagnostics or chaining purposes. For pure primary-ctor classes we
        // leave the existing path unchanged.
        if $scope.ConditionalCompilation.Filter(syntax.Constructors).IsDefaultOrEmpty {
            return
        }
        // ADR-0065 §5: when both a primary-constructor parameter list and
        // explicit `init(...)` bodies are declared, the primary constructor
        // becomes a synthesized designated initializer that participates in
        // the overload set alongside the explicit bodies. Duplicate signatures
        // are diagnosed below by the same overload-equality check that catches
        // collisions between two user-declared init overloads. Data structs
        // share these signatures with ordinary calls and self-delegation.
        var synthesizedPrimary ConstructorSymbol? = nil
        if structSymbol.HasPrimaryConstructor ||
            (
                structSymbol.UsesConstructorOwnedDataConstruction &&
                    (
                        structSymbol.HasDeclaredPrimaryConstructor ||
                            !$scope
                                .ConditionalCompilation
                                .Filter(syntax.Constructors)
                                .Any((constructor ConstructorDeclarationSyntax) -> constructor.Parameters.Count == 0)
                    )
            ) {
            synthesizedPrimary = SynthesizePrimaryConstructor(structSymbol, $package)
        }
        // ADR-0063 §9: bind every declared init(...) constructor. Duplicate
        // signatures are diagnosed as GS0264 the same way as duplicate method
        // overloads, so each surviving ConstructorSymbol carries a unique
        // signature within the overload family.
        let ctorBuilder = ImmutableArray.CreateBuilder[ConstructorSymbol]()
        if (structSymbol.IsClass || structSymbol.UsesConstructorOwnedDataConstruction) && synthesizedPrimary != nil {
            ctorBuilder.Add(synthesizedPrimary)
        }
        for ctorSyntax in $scope.ConditionalCompilation.Filter(syntax.Constructors) {
            let ctor ConstructorSymbol? = BindSingleConstructorDeclaration(
                ctorSyntax,
                structSymbol,
                $package,
                baseClassSymbol,
                importedBaseType
            )
            if ctor == nil {
                continue
            }
            // ADR-0065 §2: enforce constraints on convenience initializers.
            // Issue #1085: base-initializer resolution is deferred, so detect the
            // `: base(...)` presence from syntax rather than the (not-yet-set)
            // resolved BaseInitializer symbol.
            if ctor.IsConvenience && ctorSyntax.HasBaseInitializer {
                Diagnostics.ReportConvenienceInitMayNotCallBase(
                    Invariant
                        .Required(
                            ctorSyntax.BaseKeyword,
                            "a constructor with a base initializer has a base keyword",
                            expression: "ctorSyntax.BaseKeyword"
                        )
                        .Location,
                    structSymbol.Name
                )
            }
            // Check the owning primary signature before accepting an authored overload.
            var duplicate = synthesizedPrimary != nil &&
                BoundScope.FunctionSignaturesEqual(synthesizedPrimary.Function, ctor.Function)
            for existing in ctorBuilder {
                if BoundScope.FunctionSignaturesEqual(existing.Function, ctor.Function) {
                    duplicate = true
                    break
                }
            }
            if duplicate {
                // ADR-0065 §5: distinguish duplication against the synthesized
                // primary ctor from duplication between two user inits so users
                // get an actionable message.
                if synthesizedPrimary != nil &&
                    BoundScope.FunctionSignaturesEqual(synthesizedPrimary.Function, ctor.Function) {
                    Diagnostics.ReportInitDuplicatesPrimaryCtor(
                        ctorSyntax.InitKeyword.Location,
                        structSymbol.Name,
                        Binder.FormatOverloadSignature(ctor.Function)
                    )
                } else {
                    Diagnostics.ReportDuplicateOverloadSignature(
                        ctorSyntax.InitKeyword.Location,
                        "init",
                        Binder.FormatOverloadSignature(ctor.Function)
                    )
                }
                continue
            }
            ctorBuilder.Add(ctor)
        }
        structSymbol.SetExplicitConstructors(ctorBuilder.ToImmutable())
        // Issue #4143: validate every EXPLICIT `init(...)` overload's
        // parameter types too — `csc` checks CS0181 against every
        // constructor of an attribute class, not just the primary one. The
        // synthesized primary constructor (if any) is skipped here: its
        // parameters were already validated once, against the primary
        // constructor's own parameter list, where the class's base clause
        // was bound (`BindStructBaseAndInterfaces`) — validating it again
        // here would double-report the same offending parameter.
        // The header scheduler completes nested source bases before constructor validation.
        if structSymbol.DerivesFromSystemAttribute() {
            for ctor in ctorBuilder {
                if ctor == synthesizedPrimary {
                    continue
                }
                ValidateAttributeConstructorParameterTypes(ctor.Parameters, syntax.Identifier.Location)
            }
        }
    }

    /// ADR-0068 / issue #698: binds the optional `deinit { … }` destructor
    /// on a class body into a synthesized (cref:FunctionSymbol) named
    /// `Finalize`. The body itself is bound later in
    /// (cref:Binder.BindProgram(BoundGlobalScope, ReferenceResolver))
    /// alongside method and constructor bodies. Non-class types are rejected
    /// here so the parser-level GS0289 is never the only signal in tools that
    /// skip parser diagnostics.
    private func BindDeinitDeclaration(
        syntax StructDeclarationSyntax,
        structSymbol StructSymbol,
        $package PackageSymbol
    ) {
        let deinitSyntax DeinitDeclarationSyntax? = syntax.Deinitializer
        if deinitSyntax == nil || !$scope.ConditionalCompilation.IsActive(deinitSyntax) {
            return
        }
        // Defence-in-depth: the parser already reports GS0289 when `deinit`
        // appears inside a non-class body, but if a downstream tool feeds us
        // such a tree directly we must still refuse to synthesise a Finalize
        // symbol for the value type.
        if !structSymbol.IsClass {
            return
        }
        let ctorFunction = FunctionSymbol(
            "Finalize",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.Void,
            declaration: nil,
            $package,
            Accessibility.Private,
            receiverType: structSymbol
        ){IsUnsafe = binderCtx.InUnsafeContext}
        let deinitSymbol = DeinitSymbol(ctorFunction, deinitSyntax)
        structSymbol.SetDeinitializer(deinitSymbol)
    }

    /// ADR-0065 §5: synthesizes a designated (cref:ConstructorSymbol)
    /// whose signature matches the type's primary-constructor parameter list.
    /// The emitter produces its body (field assignments per parameter) directly
    /// rather than reading from `BoundProgram.Functions`; we leave the
    /// function's body unbound here. The synthesized ctor is marked with
    /// (cref:ConstructorSymbol.IsSynthesizedFromPrimaryConstructor) so
    /// emit and overload-resolution paths can detect it.
    private func SynthesizePrimaryConstructor(structSymbol StructSymbol, $package PackageSymbol) ConstructorSymbol {
        // Reuse the primary-ctor parameter symbols verbatim — they already
        // carry the right names, types, ref-kinds and any defaults. The
        // emitter looks up the matching same-named field for each parameter.
        let parameters = structSymbol.PrimaryConstructorParameters
        let ctorFunction = FunctionSymbol(
            ".ctor",
            parameters,
            TypeSymbol.Void,
            declaration: nil,
            $package,
            Accessibility.Public,
            receiverType: structSymbol
        ){IsSpecialName = true, IsUnsafe = binderCtx.InUnsafeContext}
        let ctorSymbol = ConstructorSymbol(ctorFunction, declaration: nil)
        ctorSymbol.MarkSynthesizedFromPrimaryConstructor()
        return ctorSymbol
    }

    /// ADR-0063 §9: binds a single `init(...)` constructor declaration into a
    /// (cref:ConstructorSymbol) with the optional `: base(args)` initializer
    /// resolved. The caller is responsible for collecting all constructors and
    /// rejecting same-signature duplicates.
    private func BindSingleConstructorDeclaration(
        ctorSyntax ConstructorDeclarationSyntax,
        structSymbol StructSymbol,
        $package PackageSymbol,
        baseClassSymbol StructSymbol?,
        importedBaseType TypeSymbol?
    ) ConstructorSymbol {
        let parameters = ImmutableArray.CreateBuilder[ParameterSymbol]()
        let seenParameterNames = HashSet[string]()
        for parameterSyntax in ctorSyntax.Parameters {
            // ADR-0185: a constructor parameter never comes from the
            // destructured arrow-lambda path (Parser.Members.cs's
            // ParseParameter always sets Identifier).
            let parameterName = parameterSyntax.Identifier!!.ValueText
            var parameterType = if parameterSyntax.Type is {} parameterTypeSyntax {
                bindTypeClause(parameterTypeSyntax) ?? TypeSymbol.Error
            } else {
                TypeSymbol.Error
            }
            // ADR-0101 follow-up / issue #812: variadic parameters are now
            // accepted on explicit `init(...)` constructors. The body sees
            // the parameter as `[]T`; constructor calls (and
            // `: this(...)` / `: base(...)` chaining) go through the
            // constructor overload paths that pack trailing arguments.
            let isVariadic = parameterSyntax.IsVariadic
            if isVariadic && parameterType != TypeSymbol.Error {
                parameterType = VariadicCarriers.ResolveDeclaredParameterType(parameterType)
            }
            let parameterRefKind = conversions.BindAndValidateParameterRefKind(
                parameterSyntax,
                parameterName,
                parameterType,
                isVariadic,
                asyncOrIteratorKind: nil
            )
            // Issue #1262: `_` is the discard identifier — repeated `_` parameters are
            // permitted on named functions/methods. Each `_` occupies a positional slot
            // but is not added to the body scope, so non-`_` duplicates still error.
            if parameterSyntax.Identifier?.Kind != SyntaxKind.UnderscoreKeyword &&
                !seenParameterNames.Add(parameterName) {
                Diagnostics.ReportParameterAlreadyDeclared(parameterSyntax.Location, parameterName)
            } else {
                let ctorParam = ParameterSymbol(
                    parameterName,
                    parameterType,
                    isVariadic,
                    declaringSyntax: parameterSyntax.Identifier,
                    isScoped: parameterSyntax.IsScoped,
                    refKind: parameterRefKind
                )
                DeferParameterDefaultValueBinding(parameterSyntax, ctorParam, structSymbol, $package)
                BindAndAttachParameterAttributes(parameterSyntax, ctorParam)
                parameters.Add(ctorParam)
            }
        }
        ValidateVariadicParameterShape(ctorSyntax.Parameters)
        let ctorAccessibility = resolveAccessibility(ctorSyntax.AccessibilityModifier)
        let ctorFunction = FunctionSymbol(
            ".ctor",
            parameters.ToImmutable(),
            TypeSymbol.Void,
            declaration: nil,
            $package,
            ctorAccessibility,
            receiverType: structSymbol
        ){IsSpecialName = true, IsUnsafe = binderCtx.InUnsafeContext}
        ctorFunction.SetAttributes(
            BindAttributes(
                ctorSyntax.Annotations,
                AttributeTargetKind.Method,
                Binder.FunctionDeclarationAllowedTargets,
                "a constructor declaration",
                AttributeTargets.Constructor
            )
        )
        let constructorSymbol = ConstructorSymbol(ctorFunction, ctorSyntax)
        Binder.AttachDocumentation(ctorFunction, ctorSyntax)
        // ADR-0065 §2: propagate the contextual `convenience` modifier from
        // syntax onto the symbol so the binder/emitter can apply the §2
        // rules (delegation-first, no `: base()`, this(args) chaining).
        if ctorSyntax.IsConvenience {
            constructorSymbol.MarkConvenience()
        }
        // The parser diagnoses invalid targets. Do not bind their arguments or synthesize an implicit base call.
        if ctorSyntax.BaseColonToken != nil && !ctorSyntax.HasBaseInitializer {
            return constructorSymbol
        }
        // Resolve the explicit `: base(args)` initializer, or the implicit
        // zero-argument base call of a designated constructor, with the
        // constructor parameters in scope so explicit arguments can be
        // forwarded to the base.
        //
        // Issue #1085: the argument expressions may construct other user types
        // whose explicit constructors are not yet populated when this type body
        // is bound (the constructed type may live in a source file processed
        // later). Defer the argument binding and base-constructor resolution to
        // a post-pass that runs after every declared type's constructors exist.
        if ctorSyntax.HasBaseInitializer ||
            (!ctorSyntax.IsConvenience && MayNeedImplicitBaseConstructorResolution(baseClassSymbol, importedBaseType)) {
            let capturedScope = $scope
            let capturedUnsafeContext = binderCtx.InUnsafeContext
            pendingBaseInitializerBindings.Add(
                () -> {
                    if !ctorSyntax.HasBaseInitializer &&
                        importedBaseType == nil &&
                        (baseClassSymbol == nil || !NeedsImplicitSourceBaseConstructorResolution(baseClassSymbol)) {
                        return
                    }
                    using let unsafeContext = binderCtx.PushUnsafeContext(capturedUnsafeContext)
                    let outerScope = $scope
                    $scope = capturedScope
                    // Issue #2342: re-establish this type's OWN owning package as
                    // the ambient lookup preference (see field-initializer closure
                    // above for the full rationale) for the duration of this
                    // deferred bind.
                    let savedPackage = $scope.SetCurrentDeclaringPackage(structSymbol.PackageName)
                    let savedTree = $scope.SetCurrentReferencingSyntaxTree(ctorSyntax.SyntaxTree)
                    try {
                        BindConstructorBaseInitializerCore(
                            ctorSyntax,
                            constructorSymbol,
                            ctorFunction,
                            structSymbol,
                            baseClassSymbol,
                            importedBaseType
                        )
                    } finally {
                        $scope.SetCurrentDeclaringPackage(savedPackage)
                        $scope.SetCurrentReferencingSyntaxTree(savedTree)
                        $scope = outerScope
                    }
                }
            )
        }
        return constructorSymbol
    }

    private func BindConstructorBaseInitializerCore(
        ctorSyntax ConstructorDeclarationSyntax,
        constructorSymbol ConstructorSymbol,
        ctorFunction FunctionSymbol,
        structSymbol StructSymbol,
        baseClassSymbol StructSymbol?,
        importedBaseType TypeSymbol?
    ) {
        let hasExplicitBaseInitializer = ctorSyntax.HasBaseInitializer
        let location = if hasExplicitBaseInitializer {
            Invariant
                .Required(
                    ctorSyntax.BaseKeyword,
                    "a constructor base initializer has a base keyword",
                    expression: "ctorSyntax.BaseKeyword"
                )
                .Location
        } else {
            ctorSyntax.InitKeyword.Location
        }
        // Issue #1194: expose the enclosing type's static members (consts, static
        // fields/properties, static methods) and — because this runs after all
        // top-level functions are declared — free functions, so a `: base(...)`
        // argument can reference them unqualified (matching C#).
        let savedScope = $scope
        let savedTypeParameters = binderCtx.CurrentTypeParameters
        if !structSymbol.TypeParameters.IsDefaultOrEmpty {
            this.binderCtx.CurrentTypeParameters = Dictionary[string, TypeParameterSymbol]()
            for tp in structSymbol.TypeParameters {
                binderCtx.CurrentTypeParameters!![tp.Name] = tp
            }
        }
        var boundArguments ImmutableArray[BoundExpression].Builder
        var init BaseConstructorInitializer? = nil
        let savedFunction = getCurrentFunction()
        let savedInitializerContext = ctorFunction.IsExpressionInitializer
        ctorFunction.IsExpressionInitializer = true
        setCurrentFunction(ctorFunction)
        try {
            using let initializerContext = binderCtx.PushConstructorInitializerContext()
            {
                using let _ = PushStaticMemberScope(structSymbol)
                let staticScope = $scope
                $scope = BoundScope(staticScope)
                for p in ctorFunction.Parameters {
                    $scope.TryDeclareVariable(p)
                }
                let baseArgumentCount = if hasExplicitBaseInitializer { ctorSyntax.BaseArguments.Count } else { 0 }
                boundArguments = ImmutableArray.CreateBuilder[BoundExpression](baseArgumentCount)
                for var i = 0; i < baseArgumentCount; i++ {
                    boundArguments.Add(BindConstructorInitializerArgument(ctorSyntax.BaseArguments[i]))
                }
                // Issue #1812: resolve (and, when needed, interpolation-rebind)
                // while the ctor-parameter scope set up above is still active, so
                // a `: base($"...{n}...")` argument referencing an explicit ctor
                // parameter (`n`) can be re-bound against the chosen
                // FormattableString parameter — this must happen before the
                // `using` block below tears the parameter scope back down
                // (`PushStaticMemberScope`'s `Dispose` hard-resets
                // `binderCtx.RootScope`, discarding the child scope created above
                // regardless of any assignment here), otherwise the rebind would
                // fail to resolve `n` (issue #377/#1638's
                // RebindFormattableInterpolationArguments does not have this
                // problem because ExpressionBinder never tears its scope down
                // mid-call the way this deferred base-initializer pass does).
                if baseClassSymbol == nil && importedBaseType == nil {
                    Diagnostics.ReportBaseConstructorArgumentsWithoutBase(location)
                } else if DeclarationBinderHandleQueries.TryGetImportedReflectionType(
                    importedBaseType,
                    $scope.References,
                    out var clrBase,
                    allowSymbolicErasure: true
                ) {
                    let argumentLocation(int32) -> TextLocation = (i int32) -> if hasExplicitBaseInitializer {
                        ctorSyntax.BaseArguments[i].Location
                    } else {
                        location
                    }
                    let argumentSyntax((int32) -> ExpressionSyntax)? = if hasExplicitBaseInitializer {
                        (i int32) -> ctorSyntax.BaseArguments[i]
                    } else {
                        default(((int32) -> ExpressionSyntax)?)
                    }
                    init = ResolveClrBaseConstructor(
                        argumentLocation,
                        clrBase,
                        importedBaseType,
                        boundArguments,
                        location,
                        argumentSyntax,
                        substituteCallerInfo: hasExplicitBaseInitializer,
                        argumentList: if hasExplicitBaseInitializer { ctorSyntax.BaseArguments } else { nil }
                    )
                } else {
                    let argumentLocation(int32) -> TextLocation = (i int32) -> if hasExplicitBaseInitializer {
                        ctorSyntax.BaseArguments[i].Location
                    } else {
                        location
                    }
                    let argumentSyntax((int32) -> ExpressionSyntax?)? = if hasExplicitBaseInitializer {
                        (i int32) -> ctorSyntax.BaseArguments[i]
                    } else {
                        default(((int32) -> ExpressionSyntax?)?)
                    }
                    init = ResolveGSharpBaseConstructor(
                        argumentLocation,
                        structSymbol.Name,
                        Invariant.Required(
                            baseClassSymbol,
                            "a non-CLR base constructor has a declared GSharp base class",
                            expression: "baseClassSymbol"
                        ),
                        boundArguments,
                        location,
                        argumentSyntax,
                        substituteCallerInfo: hasExplicitBaseInitializer,
                        argumentList: if hasExplicitBaseInitializer { ctorSyntax.BaseArguments } else { nil }
                    )
                }
                ReportInitializerDiagnostics(init)
                binderCtx
                    .UseSiteSelections(ctorSyntax.BaseKeyword?.Location ?? ctorSyntax.InitKeyword.Location)
                    .BaseConstructor(init)
                $scope = staticScope
            }
        } finally {
            ctorFunction.IsExpressionInitializer = savedInitializerContext
            setCurrentFunction(savedFunction)
        }
        if init != nil {
            constructorSymbol.SetBaseInitializer(init)
        }
        $scope = savedScope
        this.binderCtx.CurrentTypeParameters = savedTypeParameters
    }

    shared {
        /// Issue #3984: reports whether [`ctor`](paramref) is callable with
        /// [`argumentCount`](paramref) positional arguments — its fixed arity,
        /// or fewer once optional parameters are omitted, or more once a trailing
        /// `params` array is expanded. Used to keep GS0214's arity claim
        /// honest.
        /// @param ctor The candidate constructor.
        /// @param argumentCount The number of supplied arguments.
        /// @returns Whether the constructor accepts that many arguments.
        private func AcceptsArgumentCount(ctor ConstructorInfo, argumentCount int32) bool {
            let parameters = ctor.GetParameters()
            if parameters.Length == argumentCount {
                return true
            }
            // `ClrOverloadResolution.IsParamsArrayParameter` reads the marker by
            // name, which is what keeps this working for a base type loaded through
            // a MetadataLoadContext.
            if parameters.Length > 0 &&
                ClrOverloadResolution.IsParamsArrayParameter(parameters[^1]) &&
                argumentCount >= parameters.Length - 1 {
                return true
            }
            var required = 0
            for parameter in parameters {
                if !parameter.IsOptional {
                    required++
                }
            }
            return argumentCount >= required && argumentCount <= parameters.Length
        }

        /// Issue #3984: finds [`bestCtor`](paramref) on the base type's OPEN
        /// generic definition, whose parameter types still mention the base's own
        /// generic parameters.
        /// @param openBaseDefinition The base type's open generic definition, or `null` for a non-generic base.
        /// @param bestCtor The constructor overload resolution selected, on the constructed (erased) type.
        /// @returns The open constructor's parameters, or `null`.
        private func TryGetOpenBaseConstructorParameters(
            openBaseDefinition Type?,
            bestCtor ConstructorInfo
        ) []?ParameterInfo {
            if openBaseDefinition == nil {
                return nil
            }
            return (
                ClrTypeUtilities.FindMetadataDefinition(
                    openBaseDefinition,
                    bestCtor,
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance,
                    safeEnumeration: true
                ) as ConstructorInfo
            )?.GetParameters()
        }

        /// Issue #3984: substitutes the base type's symbolic type arguments into
        /// the open base constructor's parameter at [`index`](paramref),
        /// producing the type the emitted MemberRef's signature actually carries
        /// (`IEnumerable[T]` for `List[T]`, not
        /// `IEnumerable[object]`).
        /// @remarks Returns `null` unless the substitution genuinely changes
        /// something — a base closed over concrete types (`List[int32]`) maps
        /// back to the same shape the erased signature already gave, so those call
        /// sites keep the exact target, conversion and IL they have today.
        /// @param openBaseCtorParams The open base constructor's parameters.
        /// @param openBaseDefinition The base type's open generic definition.
        /// @param baseTypeArguments The base type's symbolic type arguments.
        /// @param index The parameter ordinal.
        /// @returns The symbolic parameter type, or `null`.
        private func TryProjectSymbolicBaseParameterType(
            openBaseCtorParams []?ParameterInfo,
            openBaseDefinition Type?,
            baseTypeArguments ImmutableArray[TypeSymbol],
            index int32
        ) TypeSymbol? {
            if openBaseCtorParams == nil ||
                openBaseDefinition == nil ||
                baseTypeArguments.IsDefaultOrEmpty ||
                index < 0 ||
                index >= openBaseCtorParams.Length {
                return nil
            }
            let raw = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                openBaseCtorParams[index],
                openBaseDefinition,
                baseTypeArguments
            )
            // Issue #3987: #3984 canonicalised `raw` here — a `Dictionary`2`-shaped
            // `ImportedTypeSymbol` became a `MapTypeSymbol`, a `ValueTuple`n`-shaped
            // one a `TupleTypeSymbol` — because `Conversion` related the two
            // spellings of one type only while their `ClrType`s were readable, and
            // an argument the author wrote as `map[K, V]` therefore could not reach
            // the `Dictionary[K, V]` parameter it IS. That rewrite (and the
            // `ShouldCanonicalizeAgainst` guard that kept it from breaking the
            // opposite spelling) is DELETED: `Conversion` now recognises both
            // shapes by shape rather than by spelling, so the raw projection is
            // accepted whichever way either side is written.
            let mapped = raw
            if mapped == TypeSymbol.Error {
                return nil
            }
            let keepsSymbolicShape = TypeSymbol.ContainsTypeParameter(mapped) ||
                TypeSymbol.ContainsSameCompilationUserType(mapped) ||
                TypeSymbol.RequiresSymbolicProjection(mapped) ||
                TypeSymbol.ContainsFixedLengthArray(mapped) ||
                mapped is TupleTypeSymbol
            return if keepsSymbolicShape { mapped } else { default(TypeSymbol?) }
        }

        // Issue #4400: the symbolic pointee of a generic base constructor's `in`
        // parameter (`Base<T>(in T)` → `T`), or null when nothing was erased.
        private func TryProjectSymbolicBaseInPointeeType(
            openBaseCtorParams []?ParameterInfo,
            openBaseDefinition Type?,
            baseTypeArguments ImmutableArray[TypeSymbol],
            index int32
        ) TypeSymbol? {
            if openBaseCtorParams == nil ||
                openBaseDefinition == nil ||
                baseTypeArguments.IsDefaultOrEmpty ||
                index < 0 ||
                index >= openBaseCtorParams.Length ||
                !openBaseCtorParams[index].ParameterType.IsByRef {
                return nil
            }
            // Keep every symbolic shape the receiver projection keeps
            // (ConversionClassifier.TrySubstituteParameterTypeFromReceiver): a
            // type parameter or same-compilation type in the pointee, or a base
            // type argument whose nullability, fixed length or tuple names the
            // erased closed signature cannot carry (`Base[string?]`, `Base[[3]int32]`).
            let mapped = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                openBaseCtorParams[index],
                openBaseDefinition,
                baseTypeArguments
            )
            let keepsSymbolicShape = TypeSymbol.ContainsTypeParameter(mapped) ||
                TypeSymbol.ContainsSameCompilationUserType(mapped) ||
                baseTypeArguments.Any(
                    (argument TypeSymbol) -> TypeSymbol.RequiresSymbolicProjection(argument) ||
                        TypeSymbol.ContainsFixedLengthArray(argument) ||
                        argument is TupleTypeSymbol
                )
            return if mapped != TypeSymbol.Error && keepsSymbolicShape { mapped } else { default(TypeSymbol?) }
        }

        /// Marks interpolated strings in source order for CLR overload resolution.
        private func ComputeInterpolatedStringArgFlags(
            argSyntax((int32) -> ExpressionSyntax)?,
            count int32
        ) IReadOnlyList[bool]? {
            if argSyntax == nil {
                return nil
            }
            var flags []?bool = nil
            for var i = 0; i < count; i++ {
                if OverloadResolver.UnwrapNamedArgumentValue(argSyntax(i)) is InterpolatedStringExpressionSyntax {
                    flags ??= [count]bool
                    flags[i] = true
                }
            }
            return flags
        }

        // Issue #4400: a plain (non-address) argument at an `in` parameter.
        private func IsImplicitInArgument(
            parameter ParameterSymbol,
            argument BoundExpression
        ) bool -> RefCapabilities.IsReadOnlyParameterKind(parameter.RefKind) &&
            !TryGetAddressedArgumentType(argument, out _) &&
            !(argument.Syntax is RefArgumentExpressionSyntax)

        private func IsCompatibleExplicitByRefBaseArgument(
            argument BoundExpression,
            parameterRefKind RefKind,
            out explicitRefKind RefKind
        ) bool {
            explicitRefKind = if argument.Syntax is RefArgumentExpressionSyntax refArgument {
                GetRefKindFromModifierText(refArgument.RefKindModifier.Text)
            } else {
                RefKind.None
            }
            if explicitRefKind != RefKind.None &&
                !RefCapabilities.IsCompatibleArgumentRefKind(parameterRefKind, explicitRefKind) {
                return false
            }
            if !RefCapabilities.IsReadOnlyParameterKind(parameterRefKind) &&
                RefCapabilities.IsReadOnlyStorage(argument) {
                return false
            }
            return true
        }

        private func IsCompatibleClrBaseRefArguments(
            ctor ConstructorInfo,
            boundArguments ImmutableArray[BoundExpression].Builder
        ) bool {
            let parameters = ctor.GetParameters()
            let isVariadic = parameters.Length > 0 && ClrOverloadResolution.IsParamsArrayParameter(parameters[^1])
            let fixedCount = if isVariadic { parameters.Length - 1 } else { parameters.Length }
            let count = Math.Min(boundArguments.Count, fixedCount)
            for var i = 0; i < count; i++ {
                let argument = boundArguments[i]
                let parameter = parameters[i]
                if parameter.ParameterType.IsByRef {
                    let refKind = RefCapabilities.GetParameterRefKind(parameter)
                    if ConversionClassifier.IsImplicitInClrArgument(argument, parameter) &&
                        !(argument.Syntax is RefArgumentExpressionSyntax) {
                        continue
                    }
                    if !TryGetAddressedArgumentType(argument, out _) ||
                        !IsCompatibleExplicitByRefBaseArgument(argument, refKind, out _) {
                        return false
                    }
                } else if TryGetAddressedArgumentType(argument, out _) ||
                    argument.Syntax is RefArgumentExpressionSyntax {
                    return false
                }
            }
            return true
        }

        private func GetRefKindFromModifierText(text string?) RefKind -> switch text {
            case "ref": RefKind.Ref
            case "out": RefKind.Out
            case "in": RefKind.In
            default: RefKind.None
        }

        private func TryGetAddressedArgumentType(
            argument BoundExpression,
            @NotNullWhen(true) out addressedType TypeSymbol?
        ) bool {
            switch argument {
                case BoundAddressOfExpression{IsUnmanaged: false} address {
                    addressedType = address.Operand.Type
                    return true
                }
                case conditionalAddress is BoundConditionalAddressExpression {
                    addressedType = conditionalAddress.PointeeType
                    return true
                }
                default {
                    addressedType = nil
                    return false
                }
            }
        }

        private func ReadParamsElementShape(paramsParameter ParameterInfo) TypeSymbol {
            let element = VariadicCarriers.GetElementType(ClrNullability.GetParameterTypeSymbol(paramsParameter))
            return if element != TypeSymbol.Error { element } else { TypeSymbol.Object }
        }
    }
}
