// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection

/// Describes how a pattern unwraps an imported C# 15 union scrutinee (#6366).
internal enum UnionUnwrapKind {
    NullCheck,
    TryGetValue,
    ValueProperty
}

/// Captures the runtime unwrapping plan for a pattern over an imported C# 15 union type (#6366).
internal class UnionPatternUnwrapPlan {
    internal init(
        kind UnionUnwrapKind,
        unionType TypeSymbol,
        isNullableValueWrapper bool,
        isReferenceUnion bool,
        declaringContainerType TypeSymbol,
        declaringInterfaceType TypeSymbol?,
        accessProperty PropertyInfo?,
        accessMethod MethodInfo,
        outValueType TypeSymbol?,
        matchedCaseType TypeSymbol?,
        inputLocal LocalVariableSymbol?,
        unwrappedLocal LocalVariableSymbol?,
        outLocal LocalVariableSymbol?,
        valueLocal LocalVariableSymbol?
    ) {
        Kind = kind
        UnionType = unionType
        IsNullableValueWrapper = isNullableValueWrapper
        IsReferenceUnion = isReferenceUnion
        DeclaringContainerType = declaringContainerType
        DeclaringInterfaceType = declaringInterfaceType
        AccessProperty = accessProperty
        AccessMethod = accessMethod
        OutValueType = outValueType
        MatchedCaseType = matchedCaseType
        InputLocal = inputLocal
        UnwrappedLocal = unwrappedLocal
        OutLocal = outLocal
        ValueLocal = valueLocal
    }

    internal prop Kind UnionUnwrapKind
    internal prop UnionType TypeSymbol
    internal prop IsNullableValueWrapper bool
    internal prop IsReferenceUnion bool
    internal prop DeclaringContainerType TypeSymbol
    internal prop DeclaringInterfaceType TypeSymbol?
    internal prop AccessProperty PropertyInfo?
    internal prop AccessMethod MethodInfo
    internal prop OutValueType TypeSymbol?
    internal prop MatchedCaseType TypeSymbol?
    internal prop InputLocal LocalVariableSymbol?
    internal prop UnwrappedLocal LocalVariableSymbol?
    internal prop OutLocal LocalVariableSymbol?
    internal prop ValueLocal LocalVariableSymbol?
}

/// Outcome of resolving an implicit conversion to an imported C# 15 union type (#6366).
internal enum UnionConversionStatus {
    None,
    Unique,
    Ambiguous
}

/// Describes one case of a closed or non-generic imported C# 15 union type (#6366).
internal class UnionCaseInfo {
    internal init(
        creation UnionTypeMetadata.ReflectionUnionCreationMember?,
        parameterType TypeSymbol,
        underlyingCaseType TypeSymbol,
        canBeNull bool,
        metadataCreation UnionTypeMetadata.MetadataUnionCreationMember? = nil
    ) {
        Creation = creation
        MetadataCreation = metadataCreation
        ParameterType = parameterType
        UnderlyingCaseType = underlyingCaseType
        CanBeNull = canBeNull
    }

    internal prop Creation UnionTypeMetadata.ReflectionUnionCreationMember?
    internal prop MetadataCreation UnionTypeMetadata.MetadataUnionCreationMember?
    internal prop ParameterType TypeSymbol
    internal prop UnderlyingCaseType TypeSymbol
    internal prop CanBeNull bool
    internal prop IsInParameter bool -> Creation?.IsInParameter ?? MetadataCreation?.IsInParameter ?? false
}

/// Centralizes conversion, pattern-unwrapping, and case-type queries for imported C# 15 unions (#6366).
internal shared class UnionTypeOperations {
    /// Resolves an imported C# 15 union type from a potentially nullable or platform-wrapped type symbol.
    /// Type parameters are never treated as union types per the C# 15 specification.
    /// Handle-backed metadata unions (`ReferenceResolver.WithReferences` or synthetic PEs) are decoded directly
    /// via (cref:UnionTypeMetadata.TryGetUnionInfo(MetadataTypeSymbol?, out UnionTypeMetadata.MetadataUnionInfo))
    /// without requiring host-AppDomain reflection.
    internal func TryGetUnionType(
        type TypeSymbol?,
        out unionType TypeSymbol,
        out isNullableValueWrapper bool,
        out isNullableOrPlatform bool,
        out info UnionTypeMetadata.ReflectionUnionInfo,
        references ReferenceResolver? = nil
    ) bool {
        unionType = TypeSymbol.Error
        isNullableValueWrapper = false
        isNullableOrPlatform = false
        info = default(UnionTypeMetadata.ReflectionUnionInfo)
        if type == nil || type == TypeSymbol.Error {
            return false
        }
        var current = type
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        while visited.Add(current) {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                isNullableOrPlatform = true
                current = platformUnderlying
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                isNullableOrPlatform = true
                if current.IsValueTypeNullable {
                    isNullableValueWrapper = true
                }
                current = nullableUnderlying
                continue
            }
            if ConversionMetadataHelpers.TryGetValueNullableUnderlying(current, out var metaNullableUnderlying) {
                isNullableOrPlatform = true
                isNullableValueWrapper = true
                current = metaNullableUnderlying
                continue
            }
            break
        }
        if current is TypeParameterSymbol || current is InterfaceSymbol || current is EnumSymbol {
            return false
        }
        if current is StructSymbol structSym && structSym.Declaration != nil {
            return false
        }
        if TryGetMetadataUnionInfo(current, out var metaInfo, out _) {
            if !metaInfo.IsUnion {
                return false
            }
            if TryGetUnionReflectionType(current, references, out var metaClrType) {
                let _ = UnionTypeMetadata.TryGetUnionInfo(metaClrType, out info)
            }
            unionType = current
            return true
        }
        if !TryGetUnionReflectionType(current, references, out var clrType) {
            return false
        }
        if !UnionTypeMetadata.TryGetUnionInfo(clrType, out info) {
            return false
        }
        unionType = current
        return true
    }

    /// Computes all substituted case types for an imported union using ADR-0186/ADR-0193 nullability readers.
    internal func GetUnionCases(
        unionType TypeSymbol,
        info UnionTypeMetadata.ReflectionUnionInfo?,
        references ReferenceResolver? = nil
    ) ImmutableArray[UnionCaseInfo] {
        if info != nil && info.IsUnion {
            let builder = ImmutableArray.CreateBuilder[UnionCaseInfo](info.CreationMembers.Length)
            for creation in info.CreationMembers {
                let paramType = GetSubstitutedParameterPointeeType(
                    unionType,
                    info,
                    creation.DeclaringType,
                    creation.Member,
                    creation.Parameter,
                    references
                )
                let canBeNull = CanCaseTypeBeNull(paramType)
                let underlying = StripNullabilityWrappers(paramType)
                builder.Add(UnionCaseInfo(creation, paramType, underlying, canBeNull))
            }
            return builder.MoveToImmutable()
        }
        if TryGetMetadataUnionInfo(unionType, out var metaInfo, out var unionTypeArgs) && metaInfo.IsUnion {
            let set = metaInfo.UnionDefinition.Module.Set
            let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(set, unionType)
            let definingDef = metaInfo.MemberProviderDefinition ?? metaInfo.UnionDefinition
            let definingType TypeSymbol = if unionTypeArgs.IsDefaultOrEmpty {
                cast[TypeSymbol](definingDef)
            } else {
                cast[TypeSymbol](ConstructedMetadataTypeSymbol(definingDef, unionTypeArgs))
            }
            let builder = ImmutableArray.CreateBuilder[UnionCaseInfo](metaInfo.CreationMembers.Length)
            for creation in metaInfo.CreationMembers {
                let ownerArgs = ResolveMetadataCreationOwnerTypeArguments(
                    set,
                    definingDef,
                    definingType,
                    unionTypeArgs,
                    creation,
                    context
                )
                let (_, appliedParams) = MetadataNullability.ApplyMethodSignature(creation.Method, ownerArgs, context)
                if appliedParams.Length != 1 {
                    continue
                }
                let rawParam = ConversionMetadataHelpers.StripModifiers(appliedParams[0].Type) ?? appliedParams[0].Type
                let paramType = if rawParam is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    appliedParams[0].Type
                }
                let canBeNull = CanCaseTypeBeNull(paramType)
                let underlying = StripNullabilityWrappers(paramType)
                builder.Add(UnionCaseInfo(creation: nil, paramType, underlying, canBeNull, metadataCreation: creation))
            }
            return builder.MoveToImmutable()
        }
        return ImmutableArray[UnionCaseInfo].Empty
    }

    private func ResolveMetadataCreationOwnerTypeArguments(
        set ReferenceImageSet,
        definingDef MetadataTypeSymbol,
        definingType TypeSymbol,
        unionTypeArgs ImmutableArray[TypeSymbol],
        creation UnionTypeMetadata.MetadataUnionCreationMember,
        context CompilationImportContext
    ) ImmutableArray[TypeSymbol] {
        let ownerDef = creation.Method.Owner
        if ownerDef.GenericParameters.Length == 0 {
            return ImmutableArray[TypeSymbol].Empty
        }
        if MetadataTypeSymbolQueries.AreSameDefinition(ownerDef, definingDef) {
            return unionTypeArgs
        }
        let candidates = ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(definingType, ownerDef)
        if candidates.Count == 1 {
            return candidates[0]
        }
        if candidates.Count > 1 && creation.Method.Signature.Parameters.Length == 1 {
            let rawParam = creation.Method.Signature.Parameters[0].Type
            let openCandidates = if unionTypeArgs.IsDefaultOrEmpty {
                candidates
            } else {
                ConversionMetadataHelpers.EnumerateMetadataSupertypeArguments(definingDef, ownerDef)
            }
            for openArgs in openCandidates {
                let ownerMap = MetadataTypeMap.ForType(ownerDef, openArgs)
                let substituted = MetadataTypeSubstitution.Substitute(set, rawParam, ownerMap, context)
                let stripped = ConversionMetadataHelpers.StripModifiers(substituted) ?? substituted
                let pointee = if stripped is ByRefTypeSymbol byRef {
                    ConversionMetadataHelpers.StripModifiers(byRef.PointeeType) ?? byRef.PointeeType
                } else {
                    stripped
                }
                let key = MetadataTypeKeys.Of(pointee.StripReferenceNullability(deep: true))
                if string.Equals(key, creation.ParameterTypeKey, StringComparison.Ordinal) {
                    if unionTypeArgs.IsDefaultOrEmpty {
                        return openArgs
                    }
                    let unionMap = MetadataTypeMap.ForType(definingDef, unionTypeArgs)
                    let closed = ImmutableArray.CreateBuilder[TypeSymbol](openArgs.Length)
                    for openArg in openArgs {
                        closed.Add(MetadataTypeSubstitution.Substitute(set, openArg, unionMap, context))
                    }
                    return closed.MoveToImmutable()
                }
            }
            return candidates[0]
        }
        return ImmutableArray[TypeSymbol].Empty
    }

    /// Checks whether any case type or the discriminant itself requires `nil` coverage in an exhaustive switch.
    internal func RequiresNilCoverage(
        discriminantType TypeSymbol,
        isNullableOrPlatform bool,
        cases ImmutableArray[UnionCaseInfo]
    ) bool {
        if isNullableOrPlatform {
            return true
        }
        if discriminantType.IsStatedNullable ||
            discriminantType.ReferenceNullability == ReferenceNullabilityKind.Platform {
            return true
        }
        for unionCase in cases {
            if unionCase.CanBeNull {
                return true
            }
        }
        return false
    }

    /// Resolves a unique implicit union conversion from `sourceType` (and optional expression) to `targetType`.
    internal func TryResolveUnionConversion(
        sourceType TypeSymbol?,
        targetType TypeSymbol?,
        sourceExpression BoundExpression?,
        out selectedCase UnionCaseInfo?,
        out status UnionConversionStatus,
        out targetUnionType TypeSymbol,
        out info UnionTypeMetadata.ReflectionUnionInfo?,
        out wrapTargetNullableValue bool,
        references ReferenceResolver? = nil
    ) bool {
        selectedCase = nil
        status = UnionConversionStatus.None
        targetUnionType = TypeSymbol.Error
        info = nil
        wrapTargetNullableValue = false
        if sourceType == nil ||
            targetType == nil ||
            sourceType == TypeSymbol.Error ||
            targetType == TypeSymbol.Error ||
            sourceType == TypeSymbol.Void ||
            sourceType == TypeSymbol.Never {
            return false
        }
        if !TryGetUnionType(
            targetType,
            out targetUnionType,
            out var isNullableValueWrapper,
            out _,
            out var unionInfo,
            references
        ) {
            return false
        }
        // Do not apply union conversion if source is already the same union type.
        if AreSameUnionCarrier(sourceType, targetUnionType) {
            return false
        }
        // Per C# 15 spec, nullable struct union target U? wraps U after creating U.
        let isUnionValueType = if unionInfo != nil && unionInfo.IsUnion {
            unionInfo.IsValueType
        } else if TryGetMetadataUnionInfo(targetUnionType, out var metaUnionInfo, out _) {
            metaUnionInfo.IsValueType
        } else {
            false
        }
        wrapTargetNullableValue = isNullableValueWrapper && isUnionValueType
        info = if unionInfo != nil && unionInfo.IsUnion {
            unionInfo
        } else {
            nil
        }
        let cases = GetUnionCases(targetUnionType, info, references)
        let candidates = List[(Case UnionCaseInfo, IsIdentity bool)]()
        for unionCase in cases {
            let conv = Conversion.ClassifyNonStructural(sourceType, unionCase.ParameterType)
            if conv.IsImplicit {
                candidates.Add((unionCase, conv.IsIdentity))
                continue
            }
            if sourceExpression != nil && ExpressionBinder.TryAdaptConstantInteger(
                sourceExpression,
                unionCase.ParameterType,
                out _,
                out _
            ) {
                candidates.Add((unionCase, false))
            }
        }
        if candidates.Count == 0 {
            status = UnionConversionStatus.None
            return false
        }
        if candidates.Count == 1 {
            selectedCase = candidates[0].Case
            status = UnionConversionStatus.Unique
            return true
        }
        var bestIndex = -1
        for var i = 0; i < candidates.Count; i++ {
            var strictlyBetterThanAll = true
            for var j = 0; j < candidates.Count; j++ {
                if i == j {
                    continue
                }
                if CompareUnionCaseConversion(candidates[i], candidates[j]) >= 0 {
                    strictlyBetterThanAll = false
                    break
                }
            }
            if strictlyBetterThanAll {
                bestIndex = i
                break
            }
        }
        if bestIndex >= 0 {
            selectedCase = candidates[bestIndex].Case
            status = UnionConversionStatus.Unique
            return true
        }
        status = UnionConversionStatus.Ambiguous
        return false
    }

    /// Reports whether a unique implicit union conversion exists from `sourceType` to `targetType`.
    internal func HasImplicitUnionConversion(sourceType TypeSymbol?, targetType TypeSymbol?) bool ->
    TryResolveUnionConversion(
        sourceType,
        targetType,
        sourceExpression: nil,
        out _,
        out var status,
        out _,
        out _,
        out _
    ) &&
        status == UnionConversionStatus.Unique

    /// Reports whether a unique implicit union conversion exists for raw CLR overload resolution.
    internal func HasImplicitClrUnionConversion(source Type?, target Type?) bool {
        if source == nil || target == nil {
            return false
        }
        var effectiveTarget = target
        if effectiveTarget.IsByRef {
            effectiveTarget = effectiveTarget.GetElementType()!!
        }
        if NullableLifting.GetValueTypeNullableUnderlyingClr(effectiveTarget) is {} underlying {
            effectiveTarget = underlying
        }
        if !UnionTypeMetadata.TryGetUnionInfo(effectiveTarget, out var unionInfo) {
            return false
        }
        var effectiveSource = source
        if effectiveSource.IsByRef {
            effectiveSource = effectiveSource.GetElementType()!!
        }
        if ClrTypeUtilities.AreSame(effectiveSource, effectiveTarget) {
            return false
        }
        let targetArgs = if effectiveTarget.IsGenericType && !effectiveTarget.IsGenericTypeDefinition {
            effectiveTarget.GetGenericArguments()
        } else {
            Type.EmptyTypes
        }
        let candidates = List[(ParamType Type, Kind ClrOverloadResolution.ImplicitConversionKind, IsIn bool)]()
        for creation in unionInfo.CreationMembers {
            let closedDeclaring = SubstituteRawClrType(creation.DeclaringType, targetArgs)
            let declaringArgs = if closedDeclaring.IsGenericType && !closedDeclaring.IsGenericTypeDefinition {
                closedDeclaring.GetGenericArguments()
            } else {
                Type.EmptyTypes
            }
            let openParamType = if creation.Parameter.ParameterType.IsByRef {
                creation.Parameter.ParameterType.GetElementType()!!
            } else {
                creation.Parameter.ParameterType
            }
            let closedParamType = SubstituteRawClrType(openParamType, declaringArgs)
            // Use standard-only classification so mutually recursive unions cannot re-enter this callback (#6366).
            let kind = ClrOverloadResolution.ClassifyStandardImplicit(closedParamType, effectiveSource)
            if kind != ClrOverloadResolution.ImplicitConversionKind.None {
                candidates.Add((closedParamType, kind, creation.IsInParameter))
            }
        }
        if candidates.Count == 0 {
            return false
        }
        if candidates.Count == 1 {
            return true
        }
        for var i = 0; i < candidates.Count; i++ {
            var strictlyBetterThanAll = true
            for var j = 0; j < candidates.Count; j++ {
                if i == j {
                    continue
                }
                if CompareRawClrUnionCandidates(candidates[i], candidates[j]) >= 0 {
                    strictlyBetterThanAll = false
                    break
                }
            }
            if strictlyBetterThanAll {
                return true
            }
        }
        return false
    }

    /// Lowers a resolved implicit union conversion into a union constructor or `IUnionMembers.Create` call.
    internal func BindUnionConversion(
        conversions ConversionClassifier,
        diagnosticLocation TextLocation,
        expression BoundExpression,
        targetType TypeSymbol,
        selectedCase UnionCaseInfo,
        targetUnionType TypeSymbol,
        info UnionTypeMetadata.ReflectionUnionInfo,
        wrapTargetNullableValue bool,
        references ReferenceResolver? = nil
    ) BoundExpression {
        let convertedArg = conversions.BindConversion(
            diagnosticLocation,
            expression,
            selectedCase.ParameterType,
            allowExplicit: false
        )
        if convertedArg is BoundErrorExpression {
            return convertedArg
        }
        let finalArg = if selectedCase.IsInParameter {
            conversions.CreateImplicitInReference(convertedArg, selectedCase.ParameterType)
        } else {
            convertedArg
        }
        let refKinds = if selectedCase.IsInParameter {
            ImmutableArray.Create(RefKind.In)
        } else {
            default(ImmutableArray[RefKind])
        }
        let creation = selectedCase.Creation ??
            throw InvalidOperationException(
                "Imported union '${targetUnionType.Name}' has no reflection creation member."
            )
        var created BoundExpression
        if creation.Member is ConstructorInfo openCtor {
            let unionClr = GetUnionReflectionTypeOrNull(targetUnionType, references) ??
                throw InvalidOperationException("Imported union '${targetUnionType.Name}' has no CLR type.")
            let resolvedCtor = ResolveClosedConstructor(unionClr, openCtor)
            created = BoundClrConstructorCallExpression(
                nil,
                unionClr,
                resolvedCtor,
                ImmutableArray.Create(finalArg),
                targetUnionType,
                refKinds
            )
        } else if creation.Member is MethodInfo openFactory {
            let containerSymbol = ResolveMemberDeclaringContainerSymbol(
                targetUnionType,
                info,
                creation.DeclaringType,
                references
            )
            let closedDeclaringClr = containerSymbol.Type ?? creation.DeclaringType
            let resolvedMethod = ResolveClosedMethod(closedDeclaringClr, openFactory)
            let isConstructedGenericContainer = containerSymbol.OpenDefinition != nil &&
                !containerSymbol.TypeArguments.IsDefaultOrEmpty
            let importedClass = ImportedClassSymbol(
                closedDeclaringClr,
                declaration: nil,
                symbolicReceiver: if isConstructedGenericContainer {
                    containerSymbol
                } else {
                    nil
                }
            )
            let functionSymbol = ImportedFunctionSymbol(
                resolvedMethod.Name,
                importedClass,
                resolvedMethod,
                declaration: nil,
                returnTypeOverride: targetUnionType
            )
            created = BoundImportedCallExpression(
                nil,
                functionSymbol,
                ImmutableArray.Create(finalArg),
                refKinds,
                typeArgumentSymbols: default(ImmutableArray[TypeSymbol?]),
                staticContainerType: if isConstructedGenericContainer {
                    containerSymbol
                } else {
                    nil
                }
            )
        } else {
            throw InvalidOperationException("Unexpected union creation member kind.")
        }
        if wrapTargetNullableValue || !object.ReferenceEquals(targetUnionType, targetType) {
            return BoundConversionExpression(nil, targetType, created)
        }
        return created
    }

    /// Creates a null-check unwrap plan for `nil` patterns against an imported union scrutinee.
    internal func TryCreateNullCheckPlan(
        discriminantType TypeSymbol,
        references ReferenceResolver? = nil
    ) UnionPatternUnwrapPlan? {
        if !TryGetUnionType(
            discriminantType,
            out var unionType,
            out var isNullableValueWrapper,
            out _,
            out var info,
            references
        ) ||
            info == nil ||
            !info.IsUnion {
            return nil
        }
        let useHasValue = info.HasValueGetter != nil
        let openMethod = info.HasValueGetter ?? info.ValueGetter
        if openMethod == nil {
            return nil
        }
        let memberDeclaringInUnion = (
            if useHasValue {
                info.HasValueGetterDeclaringType
            } else {
                info.ValueGetterDeclaringType
            }
        ) ??
            info.UnionDefinition
        let containerSymbol = ResolveMemberDeclaringContainerSymbol(unionType, info, memberDeclaringInUnion, references)
        let isInterfaceDecl = if useHasValue {
            info.HasValueGetterDeclaringInterface != nil
        } else {
            info.ValueGetterDeclaringInterface != nil
        }
        let declaringIfaceSymbol = if isInterfaceDecl {
            cast[TypeSymbol?](containerSymbol)
        } else {
            default(TypeSymbol?)
        }
        let openProperty = if useHasValue {
            info.HasValueProperty
        } else {
            info.ValueProperty
        }
        let targetClr = containerSymbol.Type ??
            GetUnionReflectionTypeOrNull(unionType, references) ??
            info.UnionDefinition
        let resolvedMethod = ResolveClosedMethod(targetClr, openMethod)
        let inputLocal = LocalVariableSymbol("<union-null-input>", isReadOnly: true, discriminantType)
        let unwrappedLocal = if isNullableValueWrapper {
            LocalVariableSymbol("<union-null-unwrapped>", isReadOnly: true, unionType)
        } else {
            default(LocalVariableSymbol?)
        }
        return UnionPatternUnwrapPlan(
            UnionUnwrapKind.NullCheck,
            unionType,
            isNullableValueWrapper,
            isReferenceUnion: !info.IsValueType,
            containerSymbol,
            declaringIfaceSymbol,
            openProperty,
            resolvedMethod,
            outValueType: nil,
            matchedCaseType: nil,
            inputLocal,
            unwrappedLocal,
            outLocal: nil,
            valueLocal: nil
        )
    }

    /// Creates an unwrap plan for a type pattern over an imported union scrutinee.
    /// Sets `isUnionSelfMatch` when the pattern targets the union type itself.
    internal func TryCreateTypePatternPlan(
        discriminantType TypeSymbol,
        targetType TypeSymbol,
        out isUnionSelfMatch bool,
        references ReferenceResolver? = nil
    ) UnionPatternUnwrapPlan? {
        isUnionSelfMatch = false
        if targetType == TypeSymbol.Error {
            return nil
        }
        if !TryGetUnionType(
            discriminantType,
            out var unionType,
            out var isNullableValueWrapper,
            out _,
            out var info,
            references
        ) {
            return nil
        }
        if AreSameUnionCarrier(targetType, unionType) {
            isUnionSelfMatch = true
            return nil
        }
        if info == nil || !info.IsUnion {
            return nil
        }
        return BuildUnwrapPlanForTargetType(
            discriminantType,
            unionType,
            isNullableValueWrapper,
            info,
            targetType,
            references
        )
    }

    /// Creates an unwrap plan for a constant or relational pattern targeting `matchedCaseType`.
    internal func TryCreateValuePatternPlan(
        discriminantType TypeSymbol,
        matchedCaseType TypeSymbol,
        references ReferenceResolver? = nil
    ) UnionPatternUnwrapPlan? {
        if !TryGetUnionType(
            discriminantType,
            out var unionType,
            out var isNullableValueWrapper,
            out _,
            out var info,
            references
        ) ||
            info == nil ||
            !info.IsUnion {
            return nil
        }
        return BuildUnwrapPlanForTargetType(
            discriminantType,
            unionType,
            isNullableValueWrapper,
            info,
            matchedCaseType,
            references
        )
    }

    /// Clones a previously resolved (cref:UnionPatternUnwrapPlan) with fresh scratch locals for async spilling.
    internal func CloneWithFreshLocals(plan UnionPatternUnwrapPlan) UnionPatternUnwrapPlan {
        let inputLocal = if plan.InputLocal is {} srcInput {
            LocalVariableSymbol(srcInput.Name, isReadOnly: srcInput.IsReadOnly, srcInput.Type)
        } else {
            default(LocalVariableSymbol?)
        }
        let unwrappedLocal = if plan.UnwrappedLocal is {} srcUnwrapped {
            LocalVariableSymbol(srcUnwrapped.Name, isReadOnly: srcUnwrapped.IsReadOnly, srcUnwrapped.Type)
        } else {
            default(LocalVariableSymbol?)
        }
        let outLocal = if plan.OutLocal is {} srcOut {
            LocalVariableSymbol(srcOut.Name, isReadOnly: srcOut.IsReadOnly, srcOut.Type)
        } else {
            default(LocalVariableSymbol?)
        }
        let valueLocal = if plan.ValueLocal is {} srcValue {
            LocalVariableSymbol(srcValue.Name, isReadOnly: srcValue.IsReadOnly, srcValue.Type)
        } else {
            default(LocalVariableSymbol?)
        }
        return UnionPatternUnwrapPlan(
            plan.Kind,
            plan.UnionType,
            plan.IsNullableValueWrapper,
            plan.IsReferenceUnion,
            plan.DeclaringContainerType,
            plan.DeclaringInterfaceType,
            plan.AccessProperty,
            plan.AccessMethod,
            plan.OutValueType,
            plan.MatchedCaseType,
            inputLocal,
            unwrappedLocal,
            outLocal,
            valueLocal
        )
    }

    /// Finds a compatible union case type for a non-nil constant pattern expression.
    internal func TryResolveCaseTypeForConstant(
        discriminantType TypeSymbol,
        expression BoundExpression,
        out matchedCaseType TypeSymbol,
        out adaptedExpression BoundExpression
    ) bool {
        matchedCaseType = TypeSymbol.Error
        adaptedExpression = expression
        if !TryGetUnionType(discriminantType, out var unionType, out _, out _, out var info) {
            return false
        }
        let cases = GetUnionCases(unionType, info)
        let matches = List[(CaseType TypeSymbol, Expr BoundExpression, IsExact bool)]()
        let seenCaseTypes = List[TypeSymbol]()
        for unionCase in cases {
            let caseType = unionCase.UnderlyingCaseType
            if seenCaseTypes.Any(
                (existing TypeSymbol) -> TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(existing, caseType)
            ) {
                continue
            }
            seenCaseTypes.Add(caseType)
            if expression.Type == caseType {
                matches.Add((caseType, expression, true))
                continue
            }
            if ExpressionBinder.IsIntegerType(caseType) &&
                expression.Type != caseType &&
                ExpressionBinder.TryAdaptConstantInteger(expression, caseType, out var adaptedVal, out var intType) {
                matches.Add(
                    (caseType, BoundLiteralExpression.Adapt(expression.Syntax, adaptedVal, intType, expression), false)
                )
                continue
            }
            let conv = Conversion.ClassifyNonStructural(expression.Type, caseType)
            if conv.IsImplicit {
                matches.Add((caseType, expression, conv.IsIdentity))
            }
        }
        if matches.Count == 0 {
            return false
        }
        // Prefer exact match, then single best match.
        var exactIndex = -1
        var exactCount = 0
        for var i = 0; i < matches.Count; i++ {
            if matches[i].IsExact {
                exactIndex = i
                exactCount++
            }
        }
        if exactCount == 1 {
            matchedCaseType = matches[exactIndex].CaseType
            adaptedExpression = matches[exactIndex].Expr
            return true
        }
        if matches.Count == 1 {
            matchedCaseType = matches[0].CaseType
            adaptedExpression = matches[0].Expr
            return true
        }
        // Multiple compatible cases (for example `object` and `int32`): pick most specific target type.
        for var i = 0; i < matches.Count; i++ {
            var betterThanAll = true
            for var j = 0; j < matches.Count; j++ {
                if i == j {
                    continue
                }
                if !IsMoreSpecificTarget(matches[i].CaseType, matches[j].CaseType) {
                    betterThanAll = false
                    break
                }
            }
            if betterThanAll {
                matchedCaseType = matches[i].CaseType
                adaptedExpression = matches[i].Expr
                return true
            }
        }
        // Deterministic fallback: when all matching cases share the expression's runtime type via boxing/upcast.
        matchedCaseType = expression.Type
        adaptedExpression = expression
        return true
    }

    /// Finds a compatible union case type for a relational pattern (`<`, `<=`, `>`, `>=`, `==`, `!=`).
    internal func TryResolveCaseTypeForRelational(
        discriminantType TypeSymbol,
        rhsExpression BoundExpression,
        operatorKind SyntaxKind,
        out matchedCaseType TypeSymbol
    ) bool {
        matchedCaseType = TypeSymbol.Error
        if !TryGetUnionType(discriminantType, out var unionType, out _, out _, out var info) {
            return false
        }
        let cases = GetUnionCases(unionType, info)
        let matches = List[(CaseType TypeSymbol, IsExact bool)]()
        let seenCaseTypes = List[TypeSymbol]()
        for unionCase in cases {
            let caseType = unionCase.UnderlyingCaseType
            if seenCaseTypes.Any(
                (existing TypeSymbol) -> TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(existing, caseType)
            ) {
                continue
            }
            seenCaseTypes.Add(caseType)
            if operatorKind != SyntaxKind.EqualsEqualsToken &&
                operatorKind != SyntaxKind.BangEqualsToken &&
                BoundBinaryOperator.Bind(operatorKind, caseType, caseType) == nil {
                continue
            }
            if rhsExpression.Type == caseType {
                matches.Add((caseType, true))
                continue
            }
            if ExpressionBinder.IsIntegerType(caseType) && ExpressionBinder.TryAdaptConstantInteger(
                rhsExpression,
                caseType,
                out _,
                out _
            ) {
                matches.Add((caseType, false))
                continue
            }
            let conv = Conversion.ClassifyNonStructural(rhsExpression.Type, caseType)
            if conv.IsImplicit {
                matches.Add((caseType, conv.IsIdentity))
            }
        }
        if matches.Count == 0 {
            return false
        }
        var exactIndex = -1
        var exactCount = 0
        for var i = 0; i < matches.Count; i++ {
            if matches[i].IsExact {
                exactIndex = i
                exactCount++
            }
        }
        if exactCount == 1 {
            matchedCaseType = matches[exactIndex].CaseType
            return true
        }
        if matches.Count == 1 {
            matchedCaseType = matches[0].CaseType
            return true
        }
        for var i = 0; i < matches.Count; i++ {
            var betterThanAll = true
            for var j = 0; j < matches.Count; j++ {
                if i == j {
                    continue
                }
                if !IsMoreSpecificTarget(matches[i].CaseType, matches[j].CaseType) {
                    betterThanAll = false
                    break
                }
            }
            if betterThanAll {
                matchedCaseType = matches[i].CaseType
                return true
            }
        }
        return false
    }

    /// Selects `TryGetValue(out S)` when an identity, reference, or boxing conversion from `targetType` to `S` exists;
    /// otherwise falls back to the union's `Value` property.
    private func BuildUnwrapPlanForTargetType(
        discriminantType TypeSymbol,
        unionType TypeSymbol,
        isNullableValueWrapper bool,
        info UnionTypeMetadata.ReflectionUnionInfo,
        targetType TypeSymbol,
        references ReferenceResolver? = nil
    ) UnionPatternUnwrapPlan? {
        let strippedTarget = StripNullabilityWrappers(targetType)
        var bestTryGet UnionTypeMetadata.ReflectionUnionTryGetMethod? = nil
        var bestOutType TypeSymbol? = nil
        var bestRank = int32.MaxValue
        for candidate in info.TryGetValueMethods {
            let outType = GetSubstitutedParameterPointeeType(
                unionType,
                info,
                candidate.DeclaringType,
                candidate.Method,
                candidate.OutParameter,
                references
            )
            // Preserve Nullable<T> value types so TryGetValue(out int?) never aliases an int32 local (#6366).
            let strippedOut = outType.StripToBareShape()
            let rank = ClassifyTryGetValueTargetConversion(strippedTarget, strippedOut)
            if rank < bestRank {
                bestRank = rank
                bestTryGet = candidate
                bestOutType = strippedOut
            }
        }
        let inputLocal = LocalVariableSymbol("<union-input>", isReadOnly: true, discriminantType)
        let unwrappedLocal = if isNullableValueWrapper {
            LocalVariableSymbol("<union-unwrapped>", isReadOnly: true, unionType)
        } else {
            default(LocalVariableSymbol?)
        }
        if bestTryGet != nil && bestOutType != nil {
            let containerSymbol = ResolveMemberDeclaringContainerSymbol(
                unionType,
                info,
                bestTryGet.DeclaringType,
                references
            )
            let declaringIfaceSymbol = if bestTryGet.DeclaringInterface != nil {
                cast[TypeSymbol?](containerSymbol)
            } else {
                default(TypeSymbol?)
            }
            let targetClr = containerSymbol.Type ??
                GetUnionReflectionTypeOrNull(unionType, references) ??
                info.UnionDefinition
            let resolvedMethod = ResolveClosedMethod(targetClr, bestTryGet.Method)
            let outLocal = LocalVariableSymbol("<union-tryget-out>", isReadOnly: false, bestOutType)
            let narrowedLocal = if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                bestOutType,
                strippedTarget
            ) {
                LocalVariableSymbol("<union-tryget-narrowed>", isReadOnly: false, strippedTarget)
            } else {
                default(LocalVariableSymbol?)
            }
            return UnionPatternUnwrapPlan(
                UnionUnwrapKind.TryGetValue,
                unionType,
                isNullableValueWrapper,
                isReferenceUnion: !info.IsValueType,
                containerSymbol,
                declaringIfaceSymbol,
                accessProperty: nil,
                resolvedMethod,
                bestOutType,
                strippedTarget,
                inputLocal,
                unwrappedLocal,
                outLocal,
                narrowedLocal
            )
        }
        if info.ValueGetter is not{} openValueGetter {
            return nil
        }
        let valueDeclaring = info.ValueGetterDeclaringType ?? info.UnionDefinition
        let valueContainer = ResolveMemberDeclaringContainerSymbol(unionType, info, valueDeclaring, references)
        let valueIfaceSymbol = if info.ValueGetterDeclaringInterface != nil {
            cast[TypeSymbol?](valueContainer)
        } else {
            default(TypeSymbol?)
        }
        let targetClr = valueContainer.Type ??
            GetUnionReflectionTypeOrNull(unionType, references) ??
            info.UnionDefinition
        let resolvedValueGetter = ResolveClosedMethod(targetClr, openValueGetter)
        let valueLocal = LocalVariableSymbol("<union-value>", isReadOnly: true, TypeSymbol.Object)
        let outLocal = LocalVariableSymbol("<union-unboxed>", isReadOnly: false, strippedTarget)
        return UnionPatternUnwrapPlan(
            UnionUnwrapKind.ValueProperty,
            unionType,
            isNullableValueWrapper,
            isReferenceUnion: !info.IsValueType,
            valueContainer,
            valueIfaceSymbol,
            info.ValueProperty,
            resolvedValueGetter,
            outValueType: nil,
            strippedTarget,
            inputLocal,
            unwrappedLocal,
            outLocal,
            valueLocal
        )
    }

    // Per C# 15 spec: identity (0) < implicit reference (1) < boxing (2); all other conversions are ineligible.
    private func ClassifyTryGetValueTargetConversion(target TypeSymbol, outType TypeSymbol) int32 {
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(target, outType) {
            return 0
        }
        let conv = Conversion.ClassifyNonStructural(target, outType)
        if !conv.IsImplicit {
            return int32.MaxValue
        }
        if conv.IsIdentity {
            return 0
        }
        // Only reference or boxing conversions qualify; exclude numeric widenings and nullable wraps.
        let targetIsValue = IsValueTypeForConversion(target)
        let outIsValue = IsValueTypeForConversion(outType)
        if !targetIsValue && !outIsValue {
            return 1
        }
        if targetIsValue && !outIsValue {
            return 2
        }
        return int32.MaxValue
    }

    internal func IsValueTypeCase(type TypeSymbol) bool -> IsValueTypeForConversion(type)

    /// Reports whether `EmitConstantPatternCore` can compare two values of `type` directly without boxing through `Object.Equals` (#6366).
    internal func SupportsDirectConstantComparison(type TypeSymbol) bool {
        let stripped = ConversionMetadataHelpers.StripModifiers(type) ?? type
        if stripped.IsStatedNullable {
            return false
        }
        if stripped == TypeSymbol.String || stripped == TypeSymbol.Decimal {
            return true
        }
        if stripped is MetadataTypeSymbol metaType &&
            (
                metaType.Module.Set.IsWellKnown(metaType.Module, metaType.Handle, SpecialType.String) ||
                    metaType.Module.Set.IsWellKnown(metaType.Module, metaType.Handle, SpecialType.Decimal)
            ) {
            return true
        }
        if stripped == TypeSymbol.Bool ||
            stripped == TypeSymbol.Char ||
            stripped == TypeSymbol.Int8 ||
            stripped == TypeSymbol.UInt8 ||
            stripped == TypeSymbol.Int16 ||
            stripped == TypeSymbol.UInt16 ||
            stripped == TypeSymbol.Int32 ||
            stripped == TypeSymbol.UInt32 ||
            stripped == TypeSymbol.Int64 ||
            stripped == TypeSymbol.UInt64 ||
            stripped == TypeSymbol.NInt ||
            stripped == TypeSymbol.NUInt ||
            stripped == TypeSymbol.Float32 ||
            stripped == TypeSymbol.Float64 ||
            stripped is EnumSymbol {
            return true
        }
        return ConversionMetadataHelpers.IsPrimitiveOrEnumWithoutUnwrappingStatedNullable(stripped)
    }

    internal func IsSameUnionCarrier(candidate TypeSymbol, unionType TypeSymbol) bool -> AreSameUnionCarrier(
        candidate,
        unionType
    )

    private func IsValueTypeForConversion(type TypeSymbol) bool {
        let stripped = ConversionMetadataHelpers.StripModifiers(type) ?? type
        if stripped is StructSymbol s {
            return !s.IsClass
        }
        if stripped is EnumSymbol || stripped is TupleTypeSymbol {
            return true
        }
        if stripped.IsStatedNullable {
            return stripped.IsValueTypeNullable
        }
        return ConversionMetadataHelpers.IsValueType(stripped)
    }

    private func GetSubstitutedParameterPointeeType(
        unionType TypeSymbol,
        info UnionTypeMetadata.ReflectionUnionInfo,
        memberDeclaringInUnion Type,
        openMember MethodBase,
        parameter ParameterInfo,
        references ReferenceResolver? = nil
    ) TypeSymbol {
        let definingImported = GetDefiningImportedTypeSymbol(unionType, info, references)
        let closedDeclaringHint = SubstituteUnionClrArgs(unionType, memberDeclaringInUnion, references)
        if definingImported != nil && MemberLookup.TryGetSymbolicDeclaringContext(
            definingImported,
            closedDeclaringHint,
            out var resolvedOpenDef,
            out var declaringTypeArgs
        ) &&
            resolvedOpenDef != nil &&
            !declaringTypeArgs.IsDefaultOrEmpty {
            return MemberLookup.GetClrOpenParameterPointeeTypeSymbol(parameter, resolvedOpenDef, declaringTypeArgs)
        }
        var targetParameter = parameter
        if closedDeclaringHint.IsGenericType && !closedDeclaringHint.IsGenericTypeDefinition {
            if openMember is ConstructorInfo openCtor {
                let closedCtor = ResolveClosedConstructor(closedDeclaringHint, openCtor)
                let closedParams = closedCtor.GetParameters()
                if closedParams.Length == 1 {
                    targetParameter = closedParams[0]
                }
            } else if openMember is MethodInfo openMethod {
                let closedMethod = ResolveClosedMethod(closedDeclaringHint, openMethod)
                let closedParams = closedMethod.GetParameters()
                if closedParams.Length == 1 {
                    targetParameter = closedParams[0]
                }
            }
        }
        let paramType = ClrNullability.GetParameterTypeSymbol(targetParameter)
        return if paramType is ByRefTypeSymbol byRef {
            byRef.PointeeType
        } else {
            paramType
        }
    }

    private func CanCaseTypeBeNull(paramType TypeSymbol) bool {
        let stripped = paramType.StripNullabilityAnnotation()
        return stripped.IsStatedNullable || stripped.ReferenceNullability == ReferenceNullabilityKind.Platform
    }

    private func StripNullabilityWrappers(type TypeSymbol) TypeSymbol -> type.UnwrapAnyNullabilityAndAnnotation()

    private func AreSameUnionCarrier(candidate TypeSymbol, unionType TypeSymbol) bool {
        let strippedCandidate = StripNullabilityWrappers(candidate)
        let strippedUnion = StripNullabilityWrappers(unionType)
        if object.ReferenceEquals(strippedCandidate, strippedUnion) {
            return true
        }
        if strippedCandidate is ImportedTypeSymbol impCand &&
            strippedUnion is ImportedTypeSymbol impUnion &&
            impCand.OpenDefinition != nil &&
            impUnion.OpenDefinition != nil &&
            !impCand.TypeArguments.IsDefaultOrEmpty &&
            !impUnion.TypeArguments.IsDefaultOrEmpty {
            if !ClrTypeUtilities.AreSame(impCand.OpenDefinition, impUnion.OpenDefinition) ||
                impCand.TypeArguments.Length != impUnion.TypeArguments.Length {
                return false
            }
            for var i = 0; i < impCand.TypeArguments.Length; i++ {
                if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                    impCand.TypeArguments[i],
                    impUnion.TypeArguments[i]
                ) {
                    return false
                }
            }
            return true
        }
        return TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(strippedCandidate, strippedUnion)
    }

    private func CompareUnionCaseConversion(
        left(Case UnionCaseInfo, IsIdentity bool),
        right(Case UnionCaseInfo, IsIdentity bool)
    ) int32 {
        // Exact identity beats non-identity.
        if left.IsIdentity != right.IsIdentity {
            return if left.IsIdentity {
                -1
            } else {
                1
            }
        }
        let leftParam = left.Case.ParameterType
        let rightParam = right.Case.ParameterType
        if IsMoreSpecificTarget(leftParam, rightParam) {
            return -1
        }
        if IsMoreSpecificTarget(rightParam, leftParam) {
            return 1
        }
        let signTie = CompareSignednessTieBreak(leftParam, rightParam)
        if signTie != 0 {
            return signTie
        }
        // Prefer by-value over `in` when `in` is omitted at the conversion site (matches ClrOverloadResolution).
        if left.Case.IsInParameter != right.Case.IsInParameter {
            return if !left.Case.IsInParameter {
                -1
            } else {
                1
            }
        }
        return 0
    }

    private func IsMoreSpecificTarget(left TypeSymbol, right TypeSymbol) bool {
        let leftToRight = Conversion.ClassifyNonStructural(left, right).IsImplicit
        let rightToLeft = Conversion.ClassifyNonStructural(right, left).IsImplicit
        return leftToRight && !rightToLeft
    }

    private func CompareSignednessTieBreak(left TypeSymbol, right TypeSymbol) int32 {
        let leftSigned = IsSignedIntegralTarget(left)
        let rightSigned = IsSignedIntegralTarget(right)
        let leftUnsigned = IsUnsignedIntegralTarget(left)
        let rightUnsigned = IsUnsignedIntegralTarget(right)
        if leftSigned && rightUnsigned {
            return -1
        }
        if leftUnsigned && rightSigned {
            return 1
        }
        return 0
    }

    private func IsSignedIntegralTarget(type TypeSymbol) bool -> type == TypeSymbol.Int8 ||
        type == TypeSymbol.Int16 ||
        type == TypeSymbol.Int32 ||
        type == TypeSymbol.Int64

    private func IsUnsignedIntegralTarget(type TypeSymbol) bool -> type == TypeSymbol.UInt8 ||
        type == TypeSymbol.UInt16 ||
        type == TypeSymbol.UInt32 ||
        type == TypeSymbol.UInt64

    private func CompareRawClrUnionCandidates(
        left(ParamType Type, Kind ClrOverloadResolution.ImplicitConversionKind, IsIn bool),
        right(ParamType Type, Kind ClrOverloadResolution.ImplicitConversionKind, IsIn bool)
    ) int32 {
        if left.Kind != right.Kind {
            return (cast[int32](left.Kind)).CompareTo(cast[int32](right.Kind))
        }
        let l2r = ClrOverloadResolution.ClassifyStandardImplicit(right.ParamType, left.ParamType)
        let r2l = ClrOverloadResolution.ClassifyStandardImplicit(left.ParamType, right.ParamType)
        let lToR = l2r != ClrOverloadResolution.ImplicitConversionKind.None
        let rToL = r2l != ClrOverloadResolution.ImplicitConversionKind.None
        if lToR && !rToL {
            return -1
        }
        if rToL && !lToR {
            return 1
        }
        let signTie = CompareRawClrSignednessTieBreak(left.ParamType, right.ParamType)
        if signTie != 0 {
            return signTie
        }
        if left.IsIn != right.IsIn {
            return if !left.IsIn {
                -1
            } else {
                1
            }
        }
        return 0
    }

    private func CompareRawClrSignednessTieBreak(left Type, right Type) int32 {
        let leftSigned = IsRawClrSignedIntegral(left)
        let rightSigned = IsRawClrSignedIntegral(right)
        let leftUnsigned = IsRawClrUnsignedIntegral(left)
        let rightUnsigned = IsRawClrUnsignedIntegral(right)
        if leftSigned && rightUnsigned {
            return -1
        }
        if leftUnsigned && rightSigned {
            return 1
        }
        return 0
    }

    private func IsRawClrSignedIntegral(type Type) bool -> switch type.FullName {
        case "System.SByte", "System.Int16", "System.Int32", "System.Int64": true
        default: false
    }

    private func IsRawClrUnsignedIntegral(type Type) bool -> switch type.FullName {
        case "System.Byte", "System.UInt16", "System.UInt32", "System.UInt64": true
        default: false
    }

    private func SubstituteRawClrType(type Type, typeArgs []Type) Type {
        if typeArgs.Length == 0 {
            return type
        }
        if type.IsGenericParameter && type.DeclaringMethod == nil {
            let pos = type.GenericParameterPosition
            return if pos >= 0 && pos < typeArgs.Length {
                typeArgs[pos]
            } else {
                type
            }
        }
        if type.IsArray {
            let elem = SubstituteRawClrType(type.GetElementType()!!, typeArgs)
            return if type.IsSZArray {
                elem.MakeArrayType()
            } else {
                elem.MakeArrayType(type.GetArrayRank())
            }
        }
        if type.IsGenericType {
            let def = if type.IsGenericTypeDefinition {
                type
            } else {
                type.GetGenericTypeDefinition()
            }
            let rawArgs = type.GetGenericArguments()
            let mapped = [rawArgs.Length]Type
            for var i = 0; i < rawArgs.Length; i++ {
                mapped[i] = SubstituteRawClrType(rawArgs[i], typeArgs)
            }
            try {
                return def.MakeGenericType(mapped)
            } catch (Exception) {
                return type
            }
        }
        return type
    }

    private func TryGetMetadataUnionInfo(
        type TypeSymbol?,
        out metaInfo UnionTypeMetadata.MetadataUnionInfo,
        out typeArguments ImmutableArray[TypeSymbol]
    ) bool {
        typeArguments = ImmutableArray[TypeSymbol].Empty
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        var def MetadataTypeSymbol? = nil
        if bare is MetadataTypeSymbol metaType {
            def = metaType
        } else if bare is ConstructedMetadataTypeSymbol constructed {
            def = constructed.Definition
            typeArguments = constructed.TypeArguments
        }
        if def != nil && UnionTypeMetadata.TryGetUnionInfo(def, out metaInfo) {
            return true
        }
        metaInfo = default(UnionTypeMetadata.MetadataUnionInfo)
        return false
    }

    private func TryGetUnionReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out clrType Type?
    ) bool -> MetadataTypeSymbolQueries.TryGetReflectionType(type, references, out clrType, allowSymbolicErasure: true)

    private func TryGetUnionReflectionType(
        type TypeSymbol?,
        @System.Diagnostics.CodeAnalysis.NotNullWhen(true) out clrType Type?
    ) bool -> TryGetUnionReflectionType(type, references: nil, out clrType)

    private func GetUnionReflectionTypeOrNull(type TypeSymbol?, references ReferenceResolver? = nil) Type? ->
    if TryGetUnionReflectionType(type, references, out var clrType) {
        clrType
    } else {
        nil
    }

    private func GetDefiningImportedTypeSymbol(
        unionType TypeSymbol,
        info UnionTypeMetadata.ReflectionUnionInfo,
        references ReferenceResolver? = nil
    ) ImportedTypeSymbol? {
        if info.UsesMemberProvider && info.MemberProviderDefinition is {} providerDef {
            return BuildConstructedMemberOwnerSymbol(unionType, providerDef, references)
        }
        if unionType is ImportedTypeSymbol imp {
            return imp
        }
        if TryGetUnionReflectionType(unionType, references, out var clrType) {
            if MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(unionType) is ConstructedMetadataTypeSymbol con &&
                clrType.IsGenericType &&
                !clrType.IsGenericTypeDefinition {
                return ImportedTypeSymbol.GetConstructed(clrType, clrType.GetGenericTypeDefinition(), con.TypeArguments)
            }
            return ImportedTypeSymbol.GetWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
        }
        return nil
    }

    private func SubstituteUnionClrArgs(
        unionType TypeSymbol,
        typeInUnionContext Type,
        references ReferenceResolver? = nil
    ) Type {
        let unionClr = GetUnionReflectionTypeOrNull(unionType, references)
        if unionClr == nil || !unionClr.IsGenericType || unionClr.IsGenericTypeDefinition {
            return typeInUnionContext
        }
        return SubstituteRawClrType(typeInUnionContext, unionClr.GetGenericArguments())
    }

    private func ResolveMemberDeclaringContainerSymbol(
        unionType TypeSymbol,
        info UnionTypeMetadata.ReflectionUnionInfo,
        memberDeclaringInUnion Type,
        references ReferenceResolver? = nil
    ) ImportedTypeSymbol {
        let closedDeclaring = SubstituteUnionClrArgs(unionType, memberDeclaringInUnion, references)
        let definingImported = GetDefiningImportedTypeSymbol(unionType, info, references)
        if definingImported != nil && MemberLookup.TryGetSymbolicDeclaringContext(
            definingImported,
            closedDeclaring,
            out var resolvedOpenDef,
            out var declaringTypeArgs
        ) &&
            resolvedOpenDef != nil &&
            !declaringTypeArgs.IsDefaultOrEmpty {
            return ImportedTypeSymbol.GetConstructed(closedDeclaring, resolvedOpenDef, declaringTypeArgs)
        }
        return ImportedTypeSymbol.GetWithoutNullability(closedDeclaring, NullabilityFreeReason.TypeStructure)
    }

    private func BuildConstructedMemberOwnerSymbol(
        unionType TypeSymbol,
        openMemberOwner Type,
        references ReferenceResolver? = nil
    ) ImportedTypeSymbol {
        let unionClr = GetUnionReflectionTypeOrNull(unionType, references)
        var closedClr = openMemberOwner
        if openMemberOwner.IsGenericTypeDefinition &&
            unionClr != nil &&
            unionClr.IsGenericType &&
            !unionClr.IsGenericTypeDefinition {
            let clrArgs = unionClr.GetGenericArguments()
            if clrArgs.Length == openMemberOwner.GetGenericArguments().Length {
                try {
                    closedClr = openMemberOwner.MakeGenericType(clrArgs)
                } catch (Exception) {
                    closedClr = openMemberOwner
                }
            }
        }
        if unionType is ImportedTypeSymbol imported &&
            !imported.TypeArguments.IsDefaultOrEmpty &&
            openMemberOwner.IsGenericTypeDefinition {
            return ImportedTypeSymbol.GetConstructed(closedClr, openMemberOwner, imported.TypeArguments)
        }
        if MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(unionType) is ConstructedMetadataTypeSymbol con &&
            !con.TypeArguments.IsDefaultOrEmpty &&
            openMemberOwner.IsGenericTypeDefinition {
            return ImportedTypeSymbol.GetConstructed(closedClr, openMemberOwner, con.TypeArguments)
        }
        return ImportedTypeSymbol.GetWithoutNullability(closedClr, NullabilityFreeReason.TypeStructure)
    }

    private func ResolveClosedConstructor(closedType Type, openCtor ConstructorInfo) ConstructorInfo {
        if !closedType.IsGenericType || closedType.IsGenericTypeDefinition {
            return openCtor
        }
        try {
            let flags = BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly
            for candidate in closedType.GetConstructors(flags) {
                if candidate.MetadataToken == openCtor.MetadataToken {
                    return candidate
                }
            }
        } catch (Exception) {
            return openCtor
        }
        return openCtor
    }

    private func ResolveClosedMethod(closedType Type, openMethod MethodInfo) MethodInfo {
        if !closedType.IsGenericType || closedType.IsGenericTypeDefinition {
            return openMethod
        }
        try {
            let flags = BindingFlags.Public |
            BindingFlags.Instance |
            BindingFlags.Static |
            BindingFlags.DeclaredOnly
            for candidate in closedType.GetMethods(flags) {
                if candidate.MetadataToken == openMethod.MetadataToken {
                    return candidate
                }
            }
        } catch (Exception) {
            return openMethod
        }
        return openMethod
    }
}
