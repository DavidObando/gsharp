// <copyright file="ExhaustivenessAnalyzer.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection

/// Performs conservative exhaustiveness checks for enum, sealed-hierarchy, and imported C# 15 closed-class discriminants.
shared class ExhaustivenessAnalyzer {
    private enum ClosedUnifyStatus {
        Matched,
        Impossible,
        Unspeakable
    }

    private enum ClosedTypeArgKind {
        NamedClr,
        NamedSymbol,
        Array,
        TypeParam,
        CandidateParam,
        Other
    }

    private class ClosedTypeArg {
        internal init(
            kind ClosedTypeArgKind,
            clrDefinition Type?,
            symbolDefinition TypeSymbol?,
            typeParameter TypeParameterSymbol?,
            candidateParamOrdinal int32,
            arrayRank int32,
            element ClosedTypeArg?,
            arguments ImmutableArray[ClosedTypeArg],
            sourceSymbol TypeSymbol? = nil
        ) {
            Kind = kind
            ClrDefinition = clrDefinition
            SymbolDefinition = symbolDefinition
            TypeParameter = typeParameter
            CandidateParamOrdinal = candidateParamOrdinal
            ArrayRank = arrayRank
            Element = element
            Arguments = arguments
            SourceSymbol = sourceSymbol
        }

        internal prop Kind ClosedTypeArgKind
        internal prop ClrDefinition Type?
        internal prop SymbolDefinition TypeSymbol?
        internal prop TypeParameter TypeParameterSymbol?
        internal prop CandidateParamOrdinal int32
        internal prop ArrayRank int32
        internal prop Element ClosedTypeArg?
        internal prop Arguments ImmutableArray[ClosedTypeArg]
        internal prop SourceSymbol TypeSymbol?

        internal func ContainsUncertainType() bool {
            if Kind == ClosedTypeArgKind.TypeParam || Kind == ClosedTypeArgKind.Other {
                return true
            }
            if Element is {} elem && elem.ContainsUncertainType() {
                return true
            }
            for arg in Arguments {
                if arg.ContainsUncertainType() {
                    return true
                }
            }
            return false
        }

        internal func EqualsArg(other ClosedTypeArg) bool {
            if Kind != other.Kind {
                return false
            }
            switch Kind {
                case ClosedTypeArgKind.NamedClr {
                    if !ClrTypeUtilities.AreSame(ClrDefinition, other.ClrDefinition) ||
                        Arguments.Length != other.Arguments.Length {
                        return false
                    }
                    for var i = 0; i < Arguments.Length; i++ {
                        if !Arguments[i].EqualsArg(other.Arguments[i]) {
                            return false
                        }
                    }
                    return true
                }
                case ClosedTypeArgKind.NamedSymbol {
                    if !object.ReferenceEquals(SymbolDefinition, other.SymbolDefinition) ||
                        Arguments.Length != other.Arguments.Length {
                        return false
                    }
                    for var i = 0; i < Arguments.Length; i++ {
                        if !Arguments[i].EqualsArg(other.Arguments[i]) {
                            return false
                        }
                    }
                    return true
                }
                case ClosedTypeArgKind.Array {
                    return ArrayRank == other.ArrayRank &&
                        Element is {} leftElem &&
                        other.Element is {} rightElem &&
                        leftElem.EqualsArg(rightElem)
                }
                case ClosedTypeArgKind.TypeParam {
                    return object.ReferenceEquals(TypeParameter, other.TypeParameter)
                }
                case ClosedTypeArgKind.CandidateParam {
                    return CandidateParamOrdinal == other.CandidateParamOrdinal
                }
                default {
                    return object.ReferenceEquals(SymbolDefinition, other.SymbolDefinition)
                }
            }
        }
    }

    private data struct ClosedTypeInstance(Definition Type, Arguments ImmutableArray[ClosedTypeArg]) : IEquatable[
        ClosedTypeInstance
    ] { }

    /// Determines whether the specified discriminant type participates in exhaustiveness checking.
    /// @param type The switch discriminant type.
    /// @returns True for enum types, sealed interfaces, sealed-hierarchy classes, and imported closed classes; otherwise false.
    func IsExhaustiveDiscriminant(type TypeSymbol) bool {
        if type is EnumSymbol ||
            ConversionMetadataHelpers.IsEnumType(type) ||
            type is InterfaceSymbol &&
            type.IsSealed == true ||
            type is StructSymbol &&
            type.IsSealedHierarchy == true {
            return true
        }
        let unwrapped = UnwrapClosedDiscriminant(type)
        if unwrapped is StructSymbol && unwrapped.IsSealedHierarchy == true {
            return true
        }
        if unwrapped is InterfaceSymbol && unwrapped.IsSealed == true {
            return true
        }
        if BindingAuxHandleQueries.TryGetMetadataClosedBase(unwrapped, out _, out _) ||
            TryGetImportedClosedBase(unwrapped, out _) {
            return true
        }
        return UnionTypeOperations.TryGetUnionType(type, out _, out _, out _, out _)
    }

    /// Reports a diagnostic when a switch expression over a closed discriminant misses variants.
    /// @param location The switch location.
    /// @param discriminantType The switch discriminant type.
    /// @param arms The bound switch-expression arms.
    /// @param structs All user-defined aggregate types in scope.
    /// @param diagnostics The diagnostic sink.
    func AnalyzeSwitchExpression(
        location TextLocation,
        discriminantType TypeSymbol,
        arms ImmutableArray[BoundSwitchExpressionArm],
        structs ImmutableArray[StructSymbol],
        diagnostics DiagnosticBag
    ) -> AnalyzeSwitchExpression(location, discriminantType, arms, structs, diagnostics, consumerAssemblyName: nil)

    /// Reports a diagnostic when a switch expression over a closed discriminant misses variants.
    internal func AnalyzeSwitchExpression(
        location TextLocation,
        discriminantType TypeSymbol,
        arms ImmutableArray[BoundSwitchExpressionArm],
        structs ImmutableArray[StructSymbol],
        diagnostics DiagnosticBag,
        consumerAssemblyName string?,
        canAccessProtected((Type) -> bool)? = nil,
        canAccessProtectedMetadata((MetadataTypeSymbol) -> bool)? = nil
    ) {
        if TryGetMissingVariants(
            discriminantType,
            arms
                .Where((a BoundSwitchExpressionArm) -> a.Guard == nil)
                .Select((a BoundSwitchExpressionArm) -> a.Pattern),
            structs,
            consumerAssemblyName,
            canAccessProtected,
            out var discriminantDescription,
            out var missingNames,
            canAccessProtectedMetadata
        ) &&
            discriminantDescription != nil {
            diagnostics.ReportSwitchExpressionNotExhaustive(location, discriminantDescription, missingNames)
        }
    }

    /// Reports a diagnostic when a switch statement over a closed discriminant misses variants.
    /// @param location The switch location.
    /// @param discriminantType The switch discriminant type.
    /// @param arms The bound switch-statement arms.
    /// @param structs All user-defined aggregate types in scope.
    /// @param diagnostics The diagnostic sink.
    /// @returns Whether the switch covers every value of a closed discriminant type.
    func AnalyzeSwitchStatement(
        location TextLocation,
        discriminantType TypeSymbol,
        arms ImmutableArray[BoundPatternSwitchArm],
        structs ImmutableArray[StructSymbol],
        diagnostics DiagnosticBag
    ) bool -> AnalyzeSwitchStatement(location, discriminantType, arms, structs, diagnostics, consumerAssemblyName: nil)

    /// Reports a diagnostic when a switch statement over a closed discriminant misses variants.
    internal func AnalyzeSwitchStatement(
        location TextLocation,
        discriminantType TypeSymbol,
        arms ImmutableArray[BoundPatternSwitchArm],
        structs ImmutableArray[StructSymbol],
        diagnostics DiagnosticBag,
        consumerAssemblyName string?,
        canAccessProtected((Type) -> bool)? = nil,
        canAccessProtectedMetadata((MetadataTypeSymbol) -> bool)? = nil
    ) bool {
        if !IsExhaustiveDiscriminant(discriminantType) {
            return false
        }
        if TryGetMissingVariants(
            discriminantType,
            arms.Where((a BoundPatternSwitchArm) -> a.Guard == nil).Select((a BoundPatternSwitchArm) -> a.Pattern),
            structs,
            consumerAssemblyName,
            canAccessProtected,
            out var discriminantDescription,
            out var missingNames,
            canAccessProtectedMetadata
        ) &&
            discriminantDescription != nil {
            diagnostics.ReportSwitchStatementNotExhaustive(location, discriminantDescription, missingNames)
            return false
        }
        return true
    }

    internal func CoversAllVariants(
        discriminantType TypeSymbol,
        unguardedPatterns IEnumerable[BoundPattern?],
        structs ImmutableArray[StructSymbol],
        consumerAssemblyName string? = nil,
        canAccessProtected((Type) -> bool)? = nil,
        canAccessProtectedMetadata((MetadataTypeSymbol) -> bool)? = nil
    ) bool {
        if !IsExhaustiveDiscriminant(discriminantType) {
            return false
        }
        return !(
            TryGetMissingVariants(
                discriminantType,
                unguardedPatterns,
                structs,
                consumerAssemblyName,
                canAccessProtected,
                out var discriminantDescription,
                out _,
                canAccessProtectedMetadata
            ) &&
                discriminantDescription != nil
        )
    }

    private func TryGetMissingVariants(
        discriminantType TypeSymbol,
        patterns IEnumerable[BoundPattern?],
        structs ImmutableArray[StructSymbol],
        consumerAssemblyName string?,
        canAccessProtected((Type) -> bool)?,
        out discriminantDescription string?,
        out missingNames ImmutableArray[string],
        canAccessProtectedMetadata((MetadataTypeSymbol) -> bool)? = nil
    ) bool {
        discriminantDescription = nil
        missingNames = ImmutableArray[string].Empty
        if discriminantType == TypeSymbol.Error {
            return false
        }
        let patternArray = patterns.ToArray()
        if patternArray.Any((pattern BoundPattern?) -> pattern == nil) {
            return false
        }
        let nonNullPatterns = patternArray.OfType[BoundPattern]().ToArray()
        // Issue #1643 / #5016: an `or` disjunction (`Red or Green`) covers
        // whatever its leaves cover, and any irrefutable pattern combination
        // (`1 or _`, `_ and _`, `not not _`) covers all inputs.
        if nonNullPatterns.Any((pattern BoundPattern) -> BoundSwitchExpressionArm.MatchesAllInputs(pattern)) {
            return false
        }
        if TryGetEnumVariants(discriminantType, out var enumVariants) {
            discriminantDescription = "enum '${discriminantType.Name}'"
            let coveredValues = HashSet[object]()
            for pattern in nonNullPatterns {
                for leaf in FlattenDisjunction(pattern) {
                    if leaf is BoundConstantPattern constant && constant.Value is BoundLiteralExpression literal {
                        if literal.Value is {} value {
                            coveredValues.Add(value)
                        }
                    }
                }
            }
            let missing = ImmutableArray.CreateBuilder[string]()
            for member in enumVariants {
                if !coveredValues.Contains(member.Value) {
                    missing.Add(member.Name)
                }
            }
            missingNames = missing.ToImmutable()
            return missingNames.Length > 0
        }
        let effectiveDiscriminant = UnwrapClosedDiscriminant(discriminantType)
        if effectiveDiscriminant is InterfaceSymbol{IsSealed: true} sealedInterface {
            discriminantDescription = "sealed interface '${sealedInterface.Name}'"
            let missing = List[string]()
            let missingSeen = HashSet[string](StringComparer.Ordinal)
            if RequiresPlatformNilCoverage(discriminantType) && !nonNullPatterns.Any(MatchesNilPattern) {
                AddMissingClosedName("nil", missing, missingSeen)
            }
            let coveredPatterns = CollectCoveredClosedPatterns(nonNullPatterns)
            let originalArg = BuildClosedTypeArgFromSymbol(UnwrapClosedPatternType(discriminantType))
            let coversOriginal = coveredPatterns.Any(
                (pattern ClosedTypeArg) -> IsClosedArgAssignableTo(originalArg, pattern, depth: 0)
            )
            if !coversOriginal {
                let implementors = structs
                    .Where(
                        (s StructSymbol) -> string.Equals(
                            s.PackageName ?? string.Empty,
                            sealedInterface.PackageName ?? string.Empty,
                            StringComparison.Ordinal
                        ) &&
                            s.Interfaces.Any((i InterfaceSymbol) -> SameInterface(i, sealedInterface))
                    )
                    .ToImmutableArray()
                let coveredTypes = HashSet[StructSymbol]()
                for pattern in nonNullPatterns {
                    for leaf in FlattenDisjunction(pattern) {
                        if leaf is BoundTypePattern typePattern &&
                            (
                                typePattern.PropertyPattern == nil ||
                                    typePattern.PropertyPattern.Fields.IsDefaultOrEmpty
                            ) &&
                            typePattern.TargetType is StructSymbol structSymbol &&
                            structSymbol.Interfaces.Any((i InterfaceSymbol) -> SameInterface(i, sealedInterface)) {
                            coveredTypes.Add(structSymbol)
                        }
                    }
                }
                for implementor in implementors {
                    if !coveredTypes.Contains(implementor) {
                        AddMissingClosedName(implementor.Name, missing, missingSeen)
                    }
                }
            }
            missingNames = missing.ToImmutableArray()
            return missingNames.Length > 0
        }
        if effectiveDiscriminant is StructSymbol{IsSealedHierarchy: true} sealedBaseClass {
            // ADR-0078: sealed class hierarchies form a closed set. Subclasses
            // must live in the same package; the switch arms must cover every
            // direct or indirect subclass.
            discriminantDescription = "sealed class '${sealedBaseClass.Name}'"
            let missing = List[string]()
            let missingSeen = HashSet[string](StringComparer.Ordinal)
            if RequiresPlatformNilCoverage(discriminantType) && !nonNullPatterns.Any(MatchesNilPattern) {
                AddMissingClosedName("nil", missing, missingSeen)
            }
            let coveredPatterns = CollectCoveredClosedPatterns(nonNullPatterns)
            let originalArg = BuildClosedTypeArgFromSymbol(UnwrapClosedPatternType(discriminantType))
            let coversOriginal = coveredPatterns.Any(
                (pattern ClosedTypeArg) -> IsClosedArgAssignableTo(originalArg, pattern, depth: 0)
            )
            if !coversOriginal {
                let subclasses = structs
                    .Where(
                        (s StructSymbol) -> s.IsClass &&
                            string.Equals(
                                s.PackageName ?? string.Empty,
                                sealedBaseClass.PackageName ?? string.Empty,
                                StringComparison.Ordinal
                            ) &&
                            IsSubclassOf(s, sealedBaseClass)
                    )
                    .ToImmutableArray()
                let coveredSubclasses = HashSet[StructSymbol]()
                let baseArg = BuildClosedTypeArgFromSymbol(sealedBaseClass)
                var coversBase = false
                for pattern in nonNullPatterns {
                    for leaf in FlattenDisjunction(pattern) {
                        if leaf is BoundTypePattern typePattern &&
                            (
                                typePattern.PropertyPattern == nil ||
                                    typePattern.PropertyPattern.Fields.IsDefaultOrEmpty
                            ) {
                            let target = UnwrapClosedPatternType(typePattern.TargetType)
                            if target is StructSymbol structSymbol {
                                if baseArg.EqualsArg(BuildClosedTypeArgFromSymbol(structSymbol)) {
                                    coversBase = true
                                } else if IsSubclassOf(structSymbol, sealedBaseClass) {
                                    coveredSubclasses.Add(structSymbol)
                                }
                            }
                        }
                    }
                }
                if !coversBase {
                    // For newly admitted wrapped discriminants (type parameters or platform types)
                    // over a concrete (non-abstract) sealed class, root instances are constructible
                    // and must be covered alongside subclasses.
                    if !sealedBaseClass.IsAbstract && !(discriminantType is StructSymbol{IsSealedHierarchy: true}) {
                        AddMissingClosedName(sealedBaseClass.Name, missing, missingSeen)
                    }
                    for sub in subclasses {
                        if !coveredSubclasses.Contains(sub) {
                            AddMissingClosedName(sub.Name, missing, missingSeen)
                        }
                    }
                }
            }
            missingNames = missing.ToImmutableArray()
            return missingNames.Length > 0
        }
        if BindingAuxHandleQueries.TryGetMetadataClosedBase(
            effectiveDiscriminant,
            out var metaClosedDef,
            out var metaClosedArgs
        ) {
            discriminantDescription = "closed class '${BindingAuxHandleQueries.FormatMetadataClosedTypeName(metaClosedDef, metaClosedArgs)}'"
            let coveredTypes = CollectCoveredMetadataClosedTypes(nonNullPatterns)
            let missing = List[string]()
            let missingSeen = HashSet[string](StringComparer.Ordinal)
            let requiresNil = RequiresPlatformNilCoverage(discriminantType)
            if requiresNil && !nonNullPatterns.Any(MatchesNilPattern) {
                AddMissingClosedName("nil", missing, missingSeen)
            }
            let originalUnwrapped = UnwrapClosedPatternType(discriminantType)
            let coversOriginal = coveredTypes.Any(
                (covered TypeSymbol) -> ConversionMetadataHelpers.IsMetadataAssignableTo(originalUnwrapped, covered)
            )
            if !coversOriginal {
                let visited = HashSet[MetadataTypeSymbol]()
                BindingAuxHandleQueries.CollectMissingMetadataClosedSubtypes(
                    metaClosedDef,
                    metaClosedArgs,
                    coveredTypes,
                    consumerAssemblyName,
                    canAccessProtected,
                    canAccessProtectedMetadata,
                    visited,
                    missing,
                    missingSeen
                )
            }
            missingNames = missing.ToImmutableArray()
            return missingNames.Length > 0
        }
        if TryGetImportedClosedBase(effectiveDiscriminant, out var closedRoot) {
            discriminantDescription = "closed class '${FormatClosedTypeName(closedRoot)}'"
            let coveredPatterns = CollectCoveredClosedPatterns(nonNullPatterns)
            let missing = List[string]()
            let missingSeen = HashSet[string](StringComparer.Ordinal)
            let requiresNil = RequiresPlatformNilCoverage(discriminantType)
            if requiresNil && !nonNullPatterns.Any(MatchesNilPattern) {
                AddMissingClosedName("nil", missing, missingSeen)
            }
            // Check unconditional coverage against the original discriminant before expanding type-parameter bounds.
            let originalArg = BuildClosedTypeArgFromSymbol(UnwrapClosedPatternType(discriminantType))
            let coversOriginal = coveredPatterns.Any(
                (pattern ClosedTypeArg) -> IsClosedArgAssignableTo(originalArg, pattern, depth: 0)
            )
            if !coversOriginal {
                let visited = HashSet[Type]()
                CollectMissingClosedSubtypes(
                    closedRoot,
                    coveredPatterns,
                    consumerAssemblyName,
                    canAccessProtected,
                    visited,
                    missing,
                    missingSeen
                )
            }
            missingNames = missing.ToImmutableArray()
            return missingNames.Length > 0
        }
        if UnionTypeOperations.TryGetUnionType(
            discriminantType,
            out var unionType,
            out var isNullableValueWrapper,
            out var isNullableOrPlatform,
            out var unionInfo
        ) {
            discriminantDescription = "union '${discriminantType.Name}'"
            let cases = UnionTypeOperations.GetUnionCases(unionType, unionInfo)
            let missing = List[string]()
            let missingSeen = HashSet[string](StringComparer.Ordinal)
            let selfPatterns = CollectCoveredUnionPatterns(nonNullPatterns, expectUnwrapped: false)
            let casePatterns = CollectCoveredUnionPatterns(nonNullPatterns, expectUnwrapped: true)
            let unionArg = BuildClosedTypeArgFromSymbol(unionType)
            let coversUnionSelf = selfPatterns.Any(
                (pattern ClosedTypeArg) -> IsClosedArgAssignableTo(unionArg, pattern, depth: 0)
            )
            // A self-type pattern (`case _ is U:`) covers every instance of a non-nullable union carrier
            // (struct or class), including instances whose payload is nil. Only a nullable/platform carrier needs `nil`.
            let selfPatternCoversNil = coversUnionSelf && !isNullableOrPlatform
            let requiresNil = UnionTypeOperations.RequiresNilCoverage(discriminantType, isNullableOrPlatform, cases)
            if requiresNil && !selfPatternCoversNil && !nonNullPatterns.Any(MatchesNilPattern) {
                AddMissingClosedName("nil", missing, missingSeen)
            }
            if !coversUnionSelf {
                for unionCase in cases {
                    let caseType = unionCase.UnderlyingCaseType
                    let caseArg = BuildClosedTypeArgFromSymbol(caseType)
                    if casePatterns.Any(
                        (pattern ClosedTypeArg) -> IsClosedArgAssignableTo(caseArg, pattern, depth: 0)
                    ) {
                        continue
                    }
                    if caseType == TypeSymbol.Bool && CoversBothBoolConstants(nonNullPatterns) {
                        continue
                    }
                    AddMissingClosedName(FormatUnionCaseName(caseType), missing, missingSeen)
                }
            }
            missingNames = missing.ToImmutableArray()
            return missingNames.Length > 0
        }
        return false
    }

    private func CollectCoveredUnionPatterns(patterns []BoundPattern, expectUnwrapped bool) List[ClosedTypeArg] {
        let covered = List[ClosedTypeArg]()
        for pattern in patterns {
            for leaf in FlattenDisjunction(pattern) {
                if leaf is BoundTypePattern typePattern &&
                    (typePattern.PropertyPattern == nil || typePattern.PropertyPattern.Fields.IsDefaultOrEmpty) {
                    let isUnwrapped = typePattern.UnionUnwrap != nil
                    if isUnwrapped != expectUnwrapped {
                        continue
                    }
                    let target = UnwrapClosedPatternType(typePattern.TargetType)
                    if target != TypeSymbol.Error {
                        covered.Add(BuildClosedTypeArgFromSymbol(target))
                    }
                }
            }
        }
        return covered
    }

    private func CoversBothBoolConstants(patterns []BoundPattern) bool {
        var hasTrue = false
        var hasFalse = false
        for pattern in patterns {
            for leaf in FlattenDisjunction(pattern) {
                if leaf is BoundConstantPattern cp && cp.Value is BoundLiteralExpression lit && lit.Value is bool b {
                    if b {
                        hasTrue = true
                    } else {
                        hasFalse = true
                    }
                }
            }
        }
        return hasTrue && hasFalse
    }

    private func FormatUnionCaseName(caseType TypeSymbol) string {
        if caseType is ImportedTypeSymbol imported &&
            imported.OpenDefinition != nil &&
            !imported.TypeArguments.IsDefaultOrEmpty {
            let baseName = FormatClosedDefinitionName(imported.OpenDefinition)
            let args = string.Join(", ", imported.TypeArguments.Select(FormatUnionCaseName))
            return baseName + "[" + args + "]"
        }
        return caseType.Name
    }

    private func RequiresPlatformNilCoverage(type TypeSymbol) bool {
        var current = type
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        while visited.Add(current) {
            if current.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return true
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current is TypeParameterSymbol tp {
                for (param, crossedNullable) in Binder.EnumerateForwardedParameterChainWithNullability(tp) {
                    if crossedNullable {
                        continue
                    }
                    if param.EffectiveClassConstraint is {} classBound && RequiresPlatformNilCoverage(classBound) {
                        return true
                    }
                }
                return false
            }
            break
        }
        return false
    }

    private func MatchesNilPattern(pattern BoundPattern) bool {
        for leaf in FlattenDisjunction(pattern) {
            if leaf is BoundConstantPattern constant && IsNilConstantExpression(constant.Value) {
                return true
            }
        }
        return false
    }

    private func IsNilConstantExpression(expression BoundExpression) bool {
        var current = expression
        while current is BoundConversionExpression conv {
            current = conv.Expression
        }
        return current is BoundLiteralExpression lit && (lit.Value == nil || lit.Type == TypeSymbol.Null)
    }

    private func UnwrapClosedDiscriminant(type TypeSymbol) TypeSymbol {
        var current = type
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        while visited.Add(current) {
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current is TypeParameterSymbol tp {
                var resolvedBound TypeSymbol? = nil
                for (param, crossedNullable) in Binder.EnumerateForwardedParameterChainWithNullability(tp) {
                    if crossedNullable {
                        continue
                    }
                    if param.EffectiveClassConstraint is {} classBound && !classBound.IsStatedNullable {
                        resolvedBound = classBound
                        break
                    }
                    if param.InterfaceConstraint is InterfaceSymbol{IsSealed: true} sealedIface &&
                        !param.HasNullableInterfaceConstraint {
                        resolvedBound = sealedIface
                        break
                    }
                }
                if resolvedBound is {} bound {
                    current = bound
                    continue
                }
            }
            break
        }
        return current
    }

    private func TryGetImportedClosedBase(type TypeSymbol, out instance ClosedTypeInstance) bool {
        instance = default(ClosedTypeInstance)
        if type.IsStatedNullable || type is InterfaceSymbol || type is EnumSymbol {
            return false
        }
        // Imported G# data classes and C# records are represented as CLR-backed StructSymbols with no Declaration.
        if type is StructSymbol structSym {
            if structSym.Declaration != nil ||
                !MetadataTypeSymbolQueries.TryGetLegacyClrType(structSym, out var structClr) {
                return false
            }
            let openDef = if structClr.IsGenericType && !structClr.IsGenericTypeDefinition {
                structClr.GetGenericTypeDefinition()
            } else {
                structClr
            }
            if !ClosedTypeMetadata.IsClosedType(openDef) {
                return false
            }
            if !structSym.TypeArguments.IsDefaultOrEmpty || !structSym.EnclosingTypeArguments.IsDefaultOrEmpty {
                let effectiveArgs = Conversion.GetEffectiveStructTypeArguments(structSym)
                let args = ImmutableArray.CreateBuilder[ClosedTypeArg](effectiveArgs.Length)
                for arg in effectiveArgs {
                    args.Add(BuildClosedTypeArgFromSymbol(arg))
                }
                instance = ClosedTypeInstance(openDef, args.MoveToImmutable())
                return true
            }
            let clrArgs = ImmutableArray.CreateBuilder[ClosedTypeArg]()
            if structClr.IsGenericType && !structClr.IsGenericTypeDefinition {
                for arg in structClr.GetGenericArguments() {
                    clrArgs.Add(BuildClosedTypeArgFromClr(arg, isCandidateTemplate: false))
                }
            }
            instance = ClosedTypeInstance(openDef, clrArgs.ToImmutable())
            return true
        }
        if type is ImportedTypeSymbol imported &&
            imported.OpenDefinition is {} openDef &&
            !imported.TypeArguments.IsDefaultOrEmpty {
            if !ClosedTypeMetadata.IsClosedType(openDef) {
                return false
            }
            let args = ImmutableArray.CreateBuilder[ClosedTypeArg](imported.TypeArguments.Length)
            for arg in imported.TypeArguments {
                args.Add(BuildClosedTypeArgFromSymbol(arg))
            }
            instance = ClosedTypeInstance(openDef, args.MoveToImmutable())
            return true
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clrType) ||
            !ClosedTypeMetadata.IsClosedType(clrType) {
            return false
        }
        let definition = if clrType.IsGenericType && !clrType.IsGenericTypeDefinition {
            clrType.GetGenericTypeDefinition()
        } else {
            clrType
        }
        let args = ImmutableArray.CreateBuilder[ClosedTypeArg]()
        if clrType.IsGenericType && !clrType.IsGenericTypeDefinition {
            for arg in clrType.GetGenericArguments() {
                args.Add(BuildClosedTypeArgFromClr(arg, isCandidateTemplate: false))
            }
        }
        instance = ClosedTypeInstance(definition, args.ToImmutable())
        return true
    }

    private func CollectCoveredMetadataClosedTypes(patterns []BoundPattern) List[TypeSymbol] {
        let covered = List[TypeSymbol]()
        for pattern in patterns {
            for leaf in FlattenDisjunction(pattern) {
                if leaf is BoundTypePattern typePattern &&
                    (typePattern.PropertyPattern == nil || typePattern.PropertyPattern.Fields.IsDefaultOrEmpty) {
                    let target = UnwrapClosedPatternType(typePattern.TargetType)
                    if target != TypeSymbol.Error {
                        covered.Add(target)
                    }
                }
            }
        }
        return covered
    }

    private func CollectCoveredClosedPatterns(patterns []BoundPattern) List[ClosedTypeArg] {
        let covered = List[ClosedTypeArg]()
        for pattern in patterns {
            for leaf in FlattenDisjunction(pattern) {
                if leaf is BoundTypePattern typePattern &&
                    (typePattern.PropertyPattern == nil || typePattern.PropertyPattern.Fields.IsDefaultOrEmpty) {
                    let target = UnwrapClosedPatternType(typePattern.TargetType)
                    if target != TypeSymbol.Error {
                        covered.Add(BuildClosedTypeArgFromSymbol(target))
                    }
                }
            }
        }
        return covered
    }

    private func UnwrapClosedPatternType(type TypeSymbol) TypeSymbol {
        var current = type
        while true {
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            break
        }
        return current
    }

    private func CollectMissingClosedSubtypes(
        current ClosedTypeInstance,
        coveredPatterns List[ClosedTypeArg],
        consumerAssemblyName string?,
        canAccessProtected((Type) -> bool)?,
        visited HashSet[Type],
        missing List[string],
        missingSeen HashSet[string]
    ) {
        if IsClosedInstanceCovered(current, coveredPatterns) {
            return
        }
        if !ClosedTypeMetadata.TryGetDirectDerivedTypes(
            current.Definition,
            out var directDerived,
            out var isComplete
        ) ||
            !isComplete ||
            directDerived.Length == 0 ||
            !visited.Add(current.Definition) {
            AddMissingClosedName(FormatClosedTypeName(current), missing, missingSeen)
            return
        }
        var possibleCount = 0
        for derivedDef in directDerived {
            let status = TryInstantiateDerivedForBase(derivedDef, current, out var derivedInstance)
            if status == ClosedUnifyStatus.Impossible {
                continue
            }
            possibleCount++
            if status == ClosedUnifyStatus.Unspeakable {
                AddMissingClosedName(FormatClosedDefinitionName(derivedDef), missing, missingSeen)
                continue
            }
            if !IsTypeAccessible(derivedDef, consumerAssemblyName, canAccessProtected) {
                AddMissingClosedName(FormatClosedTypeName(derivedInstance), missing, missingSeen)
                continue
            }
            CollectMissingClosedSubtypes(
                derivedInstance,
                coveredPatterns,
                consumerAssemblyName,
                canAccessProtected,
                visited,
                missing,
                missingSeen
            )
        }
        visited.Remove(current.Definition)
        if possibleCount == 0 {
            AddMissingClosedName(FormatClosedTypeName(current), missing, missingSeen)
        }
    }

    private func AddMissingClosedName(name string, missing List[string], seen HashSet[string]) {
        if seen.Add(name) {
            missing.Add(name)
        }
    }

    private func IsClosedInstanceCovered(instance ClosedTypeInstance, coveredPatterns List[ClosedTypeArg]) bool {
        if coveredPatterns.Count == 0 {
            return false
        }
        let selfArg = ClosedTypeArg(
            ClosedTypeArgKind.NamedClr,
            instance.Definition,
            nil,
            nil,
            -1,
            0,
            nil,
            instance.Arguments
        )
        for pattern in coveredPatterns {
            if IsClosedArgAssignableTo(selfArg, pattern, depth: 0) {
                return true
            }
        }
        // Walk base classes with substituted type arguments so covering a base class covers its subtypes.
        var currentDef = instance.Definition
        var currentArgs = instance.Arguments
        let seenBases = HashSet[Type]()
        while seenBases.Add(currentDef) {
            var baseClr Type? = nil
            try {
                baseClr = currentDef.BaseType
            } catch {
                break
            }
            if baseClr == nil {
                break
            }
            let baseArg = SubstituteCandidateTemplate(
                BuildClosedTypeArgFromClr(baseClr, isCandidateTemplate: true),
                currentArgs
            )
            for pattern in coveredPatterns {
                if IsClosedArgAssignableTo(baseArg, pattern, depth: 0) {
                    return true
                }
            }
            if baseArg.Kind != ClosedTypeArgKind.NamedClr || baseArg.ClrDefinition is not{} nextBaseDef {
                break
            }
            currentDef = nextBaseDef
            currentArgs = baseArg.Arguments
        }
        // Walk implemented interfaces with substituted type arguments using variance-aware assignability.
        for iface in ClrTypeUtilities.SafeGetInterfaces(instance.Definition) {
            let ifaceArg = SubstituteCandidateTemplate(
                BuildClosedTypeArgFromClr(iface, isCandidateTemplate: true),
                instance.Arguments
            )
            for pattern in coveredPatterns {
                if IsClosedArgAssignableTo(ifaceArg, pattern, depth: 0) {
                    return true
                }
            }
        }
        return false
    }

    private func IsClosedArgAssignableTo(source ClosedTypeArg, target ClosedTypeArg, depth int32) bool {
        CompilerEventSource.Log.Count("exhaustiveness.assignability-checks")
        if depth > 16 {
            return false
        }
        if source.EqualsArg(target) {
            return true
        }
        if target.Kind == ClosedTypeArgKind.NamedClr && target.ClrDefinition?.FullName == "System.Object" {
            return IsKnownReferenceClosedArg(source)
        }
        if source.Kind == ClosedTypeArgKind.Array {
            if target.Kind == ClosedTypeArgKind.Array &&
                source.ArrayRank == target.ArrayRank &&
                source.Element is {} srcElem &&
                target.Element is {} tgtElem {
                return IsKnownReferenceClosedArg(srcElem) && IsClosedArgAssignableTo(srcElem, tgtElem, depth + 1)
            }
            if target.Kind == ClosedTypeArgKind.NamedClr && target.ClrDefinition is {} tgtArrDef {
                if IsArrayBaseOrNonGenericInterface(tgtArrDef) {
                    return true
                }
                if source.ArrayRank == 1 &&
                    source.Element is {} szElem &&
                    Conversion.IsArrayElementInterface(tgtArrDef) &&
                    target.Arguments.Length == 1 {
                    let tgtElem = target.Arguments[0]
                    return szElem.EqualsArg(tgtElem) ||
                        (IsKnownReferenceClosedArg(szElem) && IsClosedArgAssignableTo(szElem, tgtElem, depth + 1))
                }
            }
            return false
        }
        if source.Kind == ClosedTypeArgKind.NamedClr &&
            target.Kind == ClosedTypeArgKind.NamedClr &&
            source.ClrDefinition is {} srcDef &&
            target.ClrDefinition is {} tgtDef {
            if MatchesSameClrDefWithVariance(source, target, depth) {
                return true
            }
            if !IsKnownReferenceClosedArg(source) {
                return false
            }
            // Walk source's base classes linearly once, matching each ancestor directly without re-walking its chain.
            var walkDef = srcDef
            var walkArgs = source.Arguments
            let visited = HashSet[Type]()
            while visited.Add(walkDef) {
                var baseClr Type? = nil
                try {
                    baseClr = walkDef.BaseType
                } catch {
                    break
                }
                if baseClr == nil {
                    break
                }
                let baseArg = SubstituteCandidateTemplate(
                    BuildClosedTypeArgFromClr(baseClr, isCandidateTemplate: true),
                    walkArgs
                )
                if baseArg.EqualsArg(target) || MatchesSameClrDefWithVariance(baseArg, target, depth + 1) {
                    return true
                }
                if baseArg.Kind != ClosedTypeArgKind.NamedClr || baseArg.ClrDefinition is not{} nextDef {
                    break
                }
                walkDef = nextDef
                walkArgs = baseArg.Arguments
            }
            // SafeGetInterfaces already returns the complete transitive interface closure of srcDef.
            for iface in ClrTypeUtilities.SafeGetInterfaces(srcDef) {
                let ifaceArg = SubstituteCandidateTemplate(
                    BuildClosedTypeArgFromClr(iface, isCandidateTemplate: true),
                    source.Arguments
                )
                if ifaceArg.EqualsArg(target) || MatchesSameClrDefWithVariance(ifaceArg, target, depth + 1) {
                    return true
                }
            }
        }
        if source.Kind == ClosedTypeArgKind.TypeParam && source.TypeParameter is {} tp {
            for (param, crossedNullable) in Binder.EnumerateForwardedParameterChainWithNullability(tp) {
                if crossedNullable {
                    continue
                }
                if target.Kind == ClosedTypeArgKind.TypeParam && object.ReferenceEquals(param, target.TypeParameter) {
                    return true
                }
                if param.EffectiveClassConstraint is {} classBound &&
                    !classBound.IsStatedNullable &&
                    IsClosedArgAssignableTo(BuildClosedTypeArgFromSymbol(classBound), target, depth + 1) {
                    return true
                }
                if param.ClrInterfaceConstraint is {} clrIface &&
                    IsClosedArgAssignableTo(BuildClosedTypeArgFromSymbol(clrIface), target, depth + 1) {
                    return true
                }
                if param.InterfaceConstraint is {} userIface &&
                    IsClosedArgAssignableTo(BuildClosedTypeArgFromSymbol(userIface), target, depth + 1) {
                    return true
                }
            }
        }
        if source.Kind == ClosedTypeArgKind.NamedSymbol && source.SourceSymbol is {} srcSym {
            if !IsKnownReferenceClosedArg(source) {
                return false
            }
            if target.SourceSymbol is {} tgtSym && Conversion.IsRepresentationPreservingImplicit(srcSym, tgtSym) {
                return true
            }
            // Walk source class/interface hierarchies (including transitive base interfaces) into imported CLR bases.
            if srcSym is StructSymbol{IsClass: true} srcClass {
                for currentClass in srcClass.GetHierarchy() {
                    if currentClass.ImportedBaseType is {} importedBase &&
                        IsClosedArgAssignableTo(BuildClosedTypeArgFromSymbol(importedBase), target, depth + 1) {
                        return true
                    }
                    for clrIface in currentClass.ImplementedClrInterfaces {
                        if IsClosedArgAssignableTo(BuildClosedTypeArgFromSymbol(clrIface), target, depth + 1) {
                            return true
                        }
                    }
                    for userIface in currentClass.Interfaces {
                        for baseIface in userIface.SelfAndAllBaseInterfaces() {
                            for clrIface in baseIface.BaseClrInterfaces {
                                if IsClosedArgAssignableTo(BuildClosedTypeArgFromSymbol(clrIface), target, depth + 1) {
                                    return true
                                }
                            }
                        }
                    }
                }
            } else if srcSym is InterfaceSymbol srcIface {
                for baseIface in srcIface.SelfAndAllBaseInterfaces() {
                    for clrIface in baseIface.BaseClrInterfaces {
                        if IsClosedArgAssignableTo(BuildClosedTypeArgFromSymbol(clrIface), target, depth + 1) {
                            return true
                        }
                    }
                }
            }
        }
        return false
    }

    private func MatchesSameClrDefWithVariance(source ClosedTypeArg, target ClosedTypeArg, depth int32) bool {
        if source.Kind != ClosedTypeArgKind.NamedClr ||
            target.Kind != ClosedTypeArgKind.NamedClr ||
            source.ClrDefinition is not{} srcDef ||
            target.ClrDefinition is not{} tgtDef {
            return false
        }
        if !ClrTypeUtilities.AreSame(srcDef, tgtDef) ||
            !srcDef.IsGenericTypeDefinition ||
            source.Arguments.Length != target.Arguments.Length {
            return false
        }
        let genParams = srcDef.GetGenericArguments()
        if genParams.Length != source.Arguments.Length {
            return false
        }
        for var i = 0; i < genParams.Length; i++ {
            let variance = genParams[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
            if variance == GenericParameterAttributes.Covariant {
                if !IsReferenceVarianceCompatible(source.Arguments[i], target.Arguments[i], depth + 1) {
                    return false
                }
            } else if variance == GenericParameterAttributes.Contravariant {
                if !IsReferenceVarianceCompatible(target.Arguments[i], source.Arguments[i], depth + 1) {
                    return false
                }
            } else if !source.Arguments[i].EqualsArg(target.Arguments[i]) {
                return false
            }
        }
        return true
    }

    private func IsArrayBaseOrNonGenericInterface(definition Type) bool -> definition.FullName is "System.Array" or
        "System.ICloneable" or
        "System.Collections.IList" or
        "System.Collections.ICollection" or
        "System.Collections.IEnumerable" or
        "System.Collections.IStructuralComparable" or
        "System.Collections.IStructuralEquatable"

    private func IsReferenceVarianceCompatible(source ClosedTypeArg, target ClosedTypeArg, depth int32) bool {
        if source.EqualsArg(target) {
            return true
        }
        if !IsKnownReferenceClosedArg(source) {
            return false
        }
        return IsClosedArgAssignableTo(source, target, depth)
    }

    private func IsKnownReferenceClosedArg(arg ClosedTypeArg) bool {
        switch arg.Kind {
            case ClosedTypeArgKind.Array {
                return true
            }
            case ClosedTypeArgKind.NamedClr {
                if arg.ClrDefinition is not{} def {
                    return false
                }
                try {
                    return !def.IsValueTypeSafe()
                } catch {
                    return false
                }
            }
            case ClosedTypeArgKind.NamedSymbol {
                return arg.SymbolDefinition is StructSymbol{IsClass: true} ||
                    arg.SymbolDefinition is InterfaceSymbol ||
                    arg.SymbolDefinition is DelegateTypeSymbol
            }
            case ClosedTypeArgKind.TypeParam {
                if arg.TypeParameter is not{} tp {
                    return false
                }
                return NullabilityImportRule.ClassifyArgument(tp) == TypeArgumentKind.Reference
            }
            default {
                return false
            }
        }
    }

    private func TryInstantiateDerivedForBase(
        derivedDef Type,
        baseInstance ClosedTypeInstance,
        out derivedInstance ClosedTypeInstance
    ) ClosedUnifyStatus {
        derivedInstance = default(ClosedTypeInstance)
        let derivedArity = if derivedDef.IsGenericTypeDefinition {
            derivedDef.GetGenericArguments().Length
        } else {
            0
        }
        if baseInstance.Arguments.IsDefaultOrEmpty {
            if derivedArity == 0 {
                derivedInstance = ClosedTypeInstance(derivedDef, ImmutableArray[ClosedTypeArg].Empty)
                return ClosedUnifyStatus.Matched
            }
            return ClosedUnifyStatus.Unspeakable
        }
        var baseSpec Type? = nil
        try {
            baseSpec = derivedDef.BaseType
        } catch {
            return ClosedUnifyStatus.Unspeakable
        }
        if baseSpec == nil || !baseSpec.IsGenericType {
            return ClosedUnifyStatus.Impossible
        }
        let specArgs = baseSpec.GetGenericArguments()
        if specArgs.Length != baseInstance.Arguments.Length {
            return ClosedUnifyStatus.Impossible
        }
        let bindings = [derivedArity]ClosedTypeArg?
        var combined = ClosedUnifyStatus.Matched
        for var i = 0; i < specArgs.Length; i++ {
            let pattern = BuildClosedTypeArgFromClr(specArgs[i], isCandidateTemplate: true)
            let outcome = UnifyClosedArg(pattern, baseInstance.Arguments[i], bindings)
            if outcome == ClosedUnifyStatus.Impossible {
                return ClosedUnifyStatus.Impossible
            }
            if outcome == ClosedUnifyStatus.Unspeakable {
                combined = ClosedUnifyStatus.Unspeakable
            }
        }
        if combined != ClosedUnifyStatus.Matched {
            return combined
        }
        let resultArgs = ImmutableArray.CreateBuilder[ClosedTypeArg](derivedArity)
        for var i = 0; i < derivedArity; i++ {
            if bindings[i] is not{} bound {
                return ClosedUnifyStatus.Unspeakable
            }
            resultArgs.Add(bound)
        }
        derivedInstance = ClosedTypeInstance(derivedDef, resultArgs.MoveToImmutable())
        return ClosedUnifyStatus.Matched
    }

    private func UnifyClosedArg(
        pattern ClosedTypeArg,
        actual ClosedTypeArg,
        bindings []ClosedTypeArg?
    ) ClosedUnifyStatus {
        if pattern.Kind == ClosedTypeArgKind.CandidateParam {
            let ordinal = pattern.CandidateParamOrdinal
            if ordinal < 0 || ordinal >= bindings.Length {
                return ClosedUnifyStatus.Unspeakable
            }
            if bindings[ordinal] is not{} existing {
                bindings[ordinal] = actual
                return ClosedUnifyStatus.Matched
            }
            if existing.EqualsArg(actual) {
                return ClosedUnifyStatus.Matched
            }
            if existing.ContainsUncertainType() || actual.ContainsUncertainType() {
                return ClosedUnifyStatus.Unspeakable
            }
            return ClosedUnifyStatus.Impossible
        }
        if actual.Kind == ClosedTypeArgKind.TypeParam || actual.Kind == ClosedTypeArgKind.Other {
            return ClosedUnifyStatus.Unspeakable
        }
        if pattern.Kind == ClosedTypeArgKind.Array {
            if actual.Kind != ClosedTypeArgKind.Array ||
                pattern.ArrayRank != actual.ArrayRank ||
                pattern.Element is not{} patternElem ||
                actual.Element is not{} actualElem {
                return ClosedUnifyStatus.Impossible
            }
            return UnifyClosedArg(patternElem, actualElem, bindings)
        }
        if pattern.Kind == ClosedTypeArgKind.NamedClr {
            if actual.Kind != ClosedTypeArgKind.NamedClr ||
                !ClrTypeUtilities.AreSame(pattern.ClrDefinition, actual.ClrDefinition) ||
                pattern.Arguments.Length != actual.Arguments.Length {
                return ClosedUnifyStatus.Impossible
            }
            var status = ClosedUnifyStatus.Matched
            for var i = 0; i < pattern.Arguments.Length; i++ {
                let child = UnifyClosedArg(pattern.Arguments[i], actual.Arguments[i], bindings)
                if child == ClosedUnifyStatus.Impossible {
                    return ClosedUnifyStatus.Impossible
                }
                if child == ClosedUnifyStatus.Unspeakable {
                    status = ClosedUnifyStatus.Unspeakable
                }
            }
            return status
        }
        return if pattern.EqualsArg(actual) {
            ClosedUnifyStatus.Matched
        } else {
            ClosedUnifyStatus.Impossible
        }
    }

    private func SubstituteCandidateTemplate(
        template ClosedTypeArg,
        arguments ImmutableArray[ClosedTypeArg]
    ) ClosedTypeArg {
        switch template.Kind {
            case ClosedTypeArgKind.CandidateParam {
                if template.CandidateParamOrdinal >= 0 && template.CandidateParamOrdinal < arguments.Length {
                    return arguments[template.CandidateParamOrdinal]
                }
                return template
            }
            case ClosedTypeArgKind.Array {
                let elem = if template.Element is {} templateElem {
                    SubstituteCandidateTemplate(templateElem, arguments)
                } else {
                    default(ClosedTypeArg?)
                }
                return ClosedTypeArg(
                    ClosedTypeArgKind.Array,
                    nil,
                    nil,
                    nil,
                    -1,
                    template.ArrayRank,
                    elem,
                    ImmutableArray[ClosedTypeArg].Empty
                )
            }
            case ClosedTypeArgKind.NamedClr {
                if template.Arguments.IsDefaultOrEmpty {
                    return template
                }
                let builder = ImmutableArray.CreateBuilder[ClosedTypeArg](template.Arguments.Length)
                for arg in template.Arguments {
                    builder.Add(SubstituteCandidateTemplate(arg, arguments))
                }
                return ClosedTypeArg(
                    ClosedTypeArgKind.NamedClr,
                    template.ClrDefinition,
                    nil,
                    nil,
                    -1,
                    0,
                    nil,
                    builder.MoveToImmutable()
                )
            }
            default {
                return template
            }
        }
    }

    private func BuildClosedTypeArgFromSymbol(symbol TypeSymbol) ClosedTypeArg {
        var current = symbol
        while true {
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                if NullabilityImportRule.ClassifyArgument(nullableUnderlying) != TypeArgumentKind.Value {
                    current = nullableUnderlying
                    continue
                }
                return ClosedTypeArg(
                    ClosedTypeArgKind.NamedClr,
                    typeof(Nullable[int32]).GetGenericTypeDefinition(),
                    nil,
                    nil,
                    -1,
                    0,
                    nil,
                    ImmutableArray.Create(BuildClosedTypeArgFromSymbol(nullableUnderlying))
                )
            }
            break
        }
        if current is TypeParameterSymbol tp {
            return ClosedTypeArg(
                ClosedTypeArgKind.TypeParam,
                nil,
                nil,
                tp,
                -1,
                0,
                nil,
                ImmutableArray[ClosedTypeArg].Empty
            )
        }
        if current is ArrayTypeSymbol fixedArray {
            return ClosedTypeArg(
                ClosedTypeArgKind.Array,
                nil,
                nil,
                nil,
                -1,
                1,
                BuildClosedTypeArgFromSymbol(fixedArray.ElementType),
                ImmutableArray[ClosedTypeArg].Empty
            )
        }
        if current is SliceTypeSymbol slice {
            return ClosedTypeArg(
                ClosedTypeArgKind.Array,
                nil,
                nil,
                nil,
                -1,
                1,
                BuildClosedTypeArgFromSymbol(slice.ElementType),
                ImmutableArray[ClosedTypeArg].Empty
            )
        }
        if current is RectangularArrayTypeSymbol rect {
            return ClosedTypeArg(
                ClosedTypeArgKind.Array,
                nil,
                nil,
                nil,
                -1,
                rect.Rank,
                BuildClosedTypeArgFromSymbol(rect.ElementType),
                ImmutableArray[ClosedTypeArg].Empty
            )
        }
        if current is TupleTypeSymbol tupleSym && !tupleSym.ElementTypes.IsDefaultOrEmpty {
            return BuildClosedTupleArg(tupleSym.ElementTypes, 0)
        }
        if current is ImportedTypeSymbol imported &&
            imported.OpenDefinition is {} openDef &&
            !imported.TypeArguments.IsDefaultOrEmpty {
            let args = ImmutableArray.CreateBuilder[ClosedTypeArg](imported.TypeArguments.Length)
            for arg in imported.TypeArguments {
                args.Add(BuildClosedTypeArgFromSymbol(arg))
            }
            return ClosedTypeArg(ClosedTypeArgKind.NamedClr, openDef, nil, nil, -1, 0, nil, args.MoveToImmutable())
        }
        if current is StructSymbol structSym &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(structSym, out var structClr) {
            if structClr.IsGenericType &&
                (!structSym.TypeArguments.IsDefaultOrEmpty || !structSym.EnclosingTypeArguments.IsDefaultOrEmpty) {
                let openDef = structClr.GetGenericTypeDefinition()
                let effectiveArgs = Conversion.GetEffectiveStructTypeArguments(structSym)
                let args = ImmutableArray.CreateBuilder[ClosedTypeArg](effectiveArgs.Length)
                for arg in effectiveArgs {
                    args.Add(BuildClosedTypeArgFromSymbol(arg))
                }
                return ClosedTypeArg(
                    ClosedTypeArgKind.NamedClr,
                    openDef,
                    nil,
                    nil,
                    -1,
                    0,
                    nil,
                    args.MoveToImmutable(),
                    sourceSymbol: current
                )
            }
            return BuildClosedTypeArgFromClr(structClr, isCandidateTemplate: false)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clrType) && IsExactClrProjection(current) {
            return BuildClosedTypeArgFromClr(clrType, isCandidateTemplate: false)
        }
        if current is StructSymbol structSym {
            let def = structSym.Definition ?? structSym
            let effectiveArgs = Conversion.GetEffectiveStructTypeArguments(structSym)
            let args = ImmutableArray.CreateBuilder[ClosedTypeArg](effectiveArgs.Length)
            for arg in effectiveArgs {
                args.Add(BuildClosedTypeArgFromSymbol(arg))
            }
            return ClosedTypeArg(
                ClosedTypeArgKind.NamedSymbol,
                nil,
                def,
                nil,
                -1,
                0,
                nil,
                args.MoveToImmutable(),
                sourceSymbol: current
            )
        }
        if current is InterfaceSymbol ifaceSym {
            let def = ifaceSym.Definition ?? ifaceSym
            let effectiveArgs = Conversion.GetEffectiveInterfaceTypeArguments(ifaceSym)
            let args = ImmutableArray.CreateBuilder[ClosedTypeArg](effectiveArgs.Length)
            for arg in effectiveArgs {
                args.Add(BuildClosedTypeArgFromSymbol(arg))
            }
            return ClosedTypeArg(
                ClosedTypeArgKind.NamedSymbol,
                nil,
                def,
                nil,
                -1,
                0,
                nil,
                args.MoveToImmutable(),
                sourceSymbol: current
            )
        }
        return ClosedTypeArg(
            ClosedTypeArgKind.Other,
            nil,
            current,
            nil,
            -1,
            0,
            nil,
            ImmutableArray[ClosedTypeArg].Empty
        )
    }

    /// Reports whether `symbol.ClrType` faithfully preserves all symbolic components without erasing type
    /// parameters or source-defined types to `System.Object`.
    private func IsExactClrProjection(symbol TypeSymbol) bool {
        if TypeSymbol.ContainsTypeParameter(symbol) {
            return false
        }
        var current = symbol
        while true {
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            break
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return if NullabilityImportRule.ClassifyArgument(nullableUnderlying) == TypeArgumentKind.Value {
                NullableTypeSymbol.GetEffectiveClrType(current) != nil && IsExactClrProjection(nullableUnderlying)
            } else {
                IsExactClrProjection(nullableUnderlying)
            }
        }
        if current is FunctionTypeSymbol fn {
            for param in fn.ParameterTypes {
                if !IsExactClrProjection(param) {
                    return false
                }
            }
            return IsExactClrProjection(fn.ReturnType)
        }
        if current is FunctionPointerTypeSymbol fp {
            for param in fp.ParameterTypes {
                if !IsExactClrProjection(param) {
                    return false
                }
            }
            return IsExactClrProjection(fp.ReturnType)
        }
        if current is SequenceTypeSymbol seq {
            return IsExactClrProjection(seq.ElementType)
        }
        if current is AsyncSequenceTypeSymbol aseq {
            return IsExactClrProjection(aseq.ElementType)
        }
        if current is ChannelTypeSymbol ch {
            return IsExactClrProjection(ch.ElementType)
        }
        if current is MapTypeSymbol mapType {
            return IsExactClrProjection(mapType.KeyType) && IsExactClrProjection(mapType.ValueType)
        }
        if current is ArrayTypeSymbol arr {
            return IsExactClrProjection(arr.ElementType)
        }
        if current is SliceTypeSymbol slice {
            return IsExactClrProjection(slice.ElementType)
        }
        if current is RectangularArrayTypeSymbol rect {
            return IsExactClrProjection(rect.ElementType)
        }
        if current is TupleTypeSymbol tupleSym {
            for elem in tupleSym.ElementTypes {
                if !IsExactClrProjection(elem) {
                    return false
                }
            }
            return true
        }
        if current is ImportedTypeSymbol imported {
            return !imported.HasSubstitutableTypeArgument
        }
        if current is StructSymbol ||
            current is InterfaceSymbol ||
            current is EnumSymbol ||
            current is DelegateTypeSymbol {
            return MetadataTypeSymbolQueries.HasLegacyClrType(current)
        }
        return MetadataTypeSymbolQueries.HasLegacyClrType(current)
    }

    private func BuildClosedTypeArgFromClr(type Type, isCandidateTemplate bool) ClosedTypeArg {
        if type.IsGenericParameter {
            if isCandidateTemplate {
                return ClosedTypeArg(
                    ClosedTypeArgKind.CandidateParam,
                    nil,
                    nil,
                    nil,
                    type.GenericParameterPosition,
                    0,
                    nil,
                    ImmutableArray[ClosedTypeArg].Empty
                )
            }
            return ClosedTypeArg(
                ClosedTypeArgKind.NamedClr,
                type,
                nil,
                nil,
                -1,
                0,
                nil,
                ImmutableArray[ClosedTypeArg].Empty
            )
        }
        if type.IsArray {
            let elem = if type.GetElementType() is {} elemClr {
                BuildClosedTypeArgFromClr(elemClr, isCandidateTemplate)
            } else {
                default(ClosedTypeArg?)
            }
            return ClosedTypeArg(
                ClosedTypeArgKind.Array,
                nil,
                nil,
                nil,
                -1,
                type.GetArrayRank(),
                elem,
                ImmutableArray[ClosedTypeArg].Empty
            )
        }
        if type.IsGenericType && !type.IsGenericTypeDefinition {
            let openDef = type.GetGenericTypeDefinition()
            let clrArgs = type.GetGenericArguments()
            let args = ImmutableArray.CreateBuilder[ClosedTypeArg](clrArgs.Length)
            for arg in clrArgs {
                args.Add(BuildClosedTypeArgFromClr(arg, isCandidateTemplate))
            }
            return ClosedTypeArg(ClosedTypeArgKind.NamedClr, openDef, nil, nil, -1, 0, nil, args.MoveToImmutable())
        }
        return ClosedTypeArg(
            ClosedTypeArgKind.NamedClr,
            type,
            nil,
            nil,
            -1,
            0,
            nil,
            ImmutableArray[ClosedTypeArg].Empty
        )
    }

    private func BuildClosedTupleArg(elements ImmutableArray[TypeSymbol], offset int32) ClosedTypeArg {
        let remaining = elements.Length - offset
        let directCount = if remaining > 7 {
            7
        } else {
            remaining
        }
        let openDef = switch remaining {
            case 1: typeof(ValueTuple[int32]).GetGenericTypeDefinition()
            case 2: typeof(ValueTuple[int32, int32]).GetGenericTypeDefinition()
            case 3: typeof(ValueTuple[int32, int32, int32]).GetGenericTypeDefinition()
            case 4: typeof(ValueTuple[int32, int32, int32, int32]).GetGenericTypeDefinition()
            case 5: typeof(ValueTuple[int32, int32, int32, int32, int32]).GetGenericTypeDefinition()
            case 6: typeof(ValueTuple[int32, int32, int32, int32, int32, int32]).GetGenericTypeDefinition()
            case 7: typeof(ValueTuple[int32, int32, int32, int32, int32, int32, int32]).GetGenericTypeDefinition()
            default: typeof(
                ValueTuple[int32, int32, int32, int32, int32, int32, int32, ValueTuple[int32]]
            ).GetGenericTypeDefinition()
        }
        let args = ImmutableArray.CreateBuilder[ClosedTypeArg](
            if remaining > 7 {
                8
            } else {
                directCount
            }
        )
        for var i = 0; i < directCount; i++ {
            args.Add(BuildClosedTypeArgFromSymbol(elements[offset + i]))
        }
        if remaining > 7 {
            args.Add(BuildClosedTupleArg(elements, offset + 7))
        }
        return ClosedTypeArg(ClosedTypeArgKind.NamedClr, openDef, nil, nil, -1, 0, nil, args.MoveToImmutable())
    }

    private func IsTypeAccessible(type Type, consumerAssemblyName string?, canAccessProtected((Type) -> bool)?) bool {
        var current Type? = type
        while current != nil {
            if current.IsNested {
                let declaring = current.DeclaringType
                if current.IsNestedPublic {
                    current = declaring
                    continue
                }
                if current.IsNestedAssembly {
                    if !ImportedAssemblySemantics.GrantsInternalAccessTo(current.Assembly, consumerAssemblyName) {
                        return false
                    }
                    current = declaring
                    continue
                }
                if current.IsNestedFamily {
                    if declaring == nil || canAccessProtected == nil || !canAccessProtected(declaring) {
                        return false
                    }
                    current = declaring
                    continue
                }
                if current.IsNestedFamORAssem {
                    let hasInternal = ImportedAssemblySemantics.GrantsInternalAccessTo(
                        current.Assembly,
                        consumerAssemblyName
                    )
                    let hasFamily = declaring != nil && canAccessProtected != nil && canAccessProtected(declaring)
                    if !hasInternal && !hasFamily {
                        return false
                    }
                    current = declaring
                    continue
                }
                if current.IsNestedFamANDAssem {
                    let hasInternal = ImportedAssemblySemantics.GrantsInternalAccessTo(
                        current.Assembly,
                        consumerAssemblyName
                    )
                    let hasFamily = declaring != nil && canAccessProtected != nil && canAccessProtected(declaring)
                    if !hasInternal || !hasFamily {
                        return false
                    }
                    current = declaring
                    continue
                }
                return false
            }
            if current.IsPublic {
                return true
            }
            return ImportedAssemblySemantics.GrantsInternalAccessTo(current.Assembly, consumerAssemblyName)
        }
        return true
    }

    private func FormatClosedTypeName(instance ClosedTypeInstance) string {
        let baseName = FormatClosedDefinitionName(instance.Definition)
        if instance.Arguments.IsDefaultOrEmpty {
            return baseName
        }
        return baseName + "[" + string.Join(", ", instance.Arguments.Select(FormatClosedArgName)) + "]"
    }

    private func FormatClosedDefinitionName(type Type) string {
        let raw = type.Name
        let tick = raw.IndexOf('`')
        return if tick >= 0 {
            raw.Substring(0, tick)
        } else {
            raw
        }
    }

    private func FormatClosedArgName(arg ClosedTypeArg) string {
        switch arg.Kind {
            case ClosedTypeArgKind.TypeParam {
                return arg.TypeParameter?.Name ?? "?"
            }
            case ClosedTypeArgKind.Array {
                let prefix = if arg.ArrayRank <= 1 {
                    "[]"
                } else {
                    "[" + String(',', arg.ArrayRank - 1) + "]"
                }
                return prefix +
                    (
                        if arg.Element is {} elem {
                            FormatClosedArgName(elem)
                        } else {
                            "?"
                        }
                    )
            }
            case ClosedTypeArgKind.NamedClr {
                let name = if arg.ClrDefinition is {} clrDef {
                    FormatClosedDefinitionName(clrDef)
                } else {
                    "?"
                }
                if arg.Arguments.IsDefaultOrEmpty {
                    return name
                }
                return name + "[" + string.Join(", ", arg.Arguments.Select(FormatClosedArgName)) + "]"
            }
            case ClosedTypeArgKind.NamedSymbol {
                let name = arg.SymbolDefinition?.Name ?? "?"
                if arg.Arguments.IsDefaultOrEmpty {
                    return name
                }
                return name + "[" + string.Join(", ", arg.Arguments.Select(FormatClosedArgName)) + "]"
            }
            default {
                return arg.SymbolDefinition?.Name ?? "?"
            }
        }
    }

    private func TryGetEnumVariants(type TypeSymbol, out variants ImmutableArray[(Name string, Value object)]) bool {
        if type is EnumSymbol enumSymbol {
            variants = enumSymbol
                .Members
                .Select((member EnumMemberSymbol) -> (member.Name, object(member.Value)))
                .ToImmutableArray()
            return true
        }
        return BindingAuxHandleQueries.TryGetImportedEnumVariants(type, out variants)
    }

    /// Issue #1643: recursively flattens an `or` disjunction ((cref:BoundBinaryPattern)
    /// with (cref:BoundBinaryPattern.IsConjunction) false) into its leaf patterns, so
    /// each disjunct is matched individually against the covered-variant set. Any nesting
    /// (`A or B or C`, `(A or B) or C`) is handled. An `and` conjunction narrows
    /// rather than covers, so it is never flattened and is returned as a single opaque leaf.
    private func FlattenDisjunction(pattern BoundPattern) sequence[BoundPattern] {
        if pattern is BoundBinaryPattern{IsConjunction: false} disjunction {
            for leaf in FlattenDisjunction(disjunction.Left) {
                yield leaf
            }
            for leaf in FlattenDisjunction(disjunction.Right) {
                yield leaf
            }
        } else {
            yield pattern
        }
    }

    private func IsSubclassOf(candidate StructSymbol, baseClass StructSymbol) bool {
        let chain = candidate.GetHierarchy()
        for var level = 1; level < chain.Count; level++ {
            let current = chain[level]
            if current == baseClass ||
                current.Definition == baseClass ||
                current == baseClass.Definition ||
                current.Definition == baseClass.Definition {
                return true
            }
        }
        return false
    }

    private func SameInterface(left InterfaceSymbol, right InterfaceSymbol) bool -> left == right ||
        left.Definition == right ||
        left == right.Definition ||
        left.Definition == right.Definition
}
