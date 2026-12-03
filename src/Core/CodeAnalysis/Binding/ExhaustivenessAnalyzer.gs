// <copyright file="ExhaustivenessAnalyzer.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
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
            arguments ImmutableArray[ClosedTypeArg]
        ) {
            Kind = kind
            ClrDefinition = clrDefinition
            SymbolDefinition = symbolDefinition
            TypeParameter = typeParameter
            CandidateParamOrdinal = candidateParamOrdinal
            ArrayRank = arrayRank
            Element = element
            Arguments = arguments
        }

        internal prop Kind ClosedTypeArgKind
        internal prop ClrDefinition Type?
        internal prop SymbolDefinition TypeSymbol?
        internal prop TypeParameter TypeParameterSymbol?
        internal prop CandidateParamOrdinal int32
        internal prop ArrayRank int32
        internal prop Element ClosedTypeArg?
        internal prop Arguments ImmutableArray[ClosedTypeArg]

        internal func ContainsTypeParameter() bool {
            if Kind == ClosedTypeArgKind.TypeParam {
                return true
            }
            if Element is {} elem && elem.ContainsTypeParameter() {
                return true
            }
            for arg in Arguments {
                if arg.ContainsTypeParameter() {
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
            (type.ClrType is {} clrType && clrType.IsEnumSafe()) ||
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
        return TryGetImportedClosedBase(unwrapped, out _)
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
        consumerAssemblyName string?
    ) {
        if TryGetMissingVariants(
            discriminantType,
            arms.Where((a BoundSwitchExpressionArm) -> a.Guard == nil).Select(
                (a BoundSwitchExpressionArm) -> a.Pattern
            ),
            structs,
            consumerAssemblyName,
            out var discriminantDescription,
            out var missingNames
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
        consumerAssemblyName string?
    ) bool {
        if !IsExhaustiveDiscriminant(discriminantType) {
            return false
        }
        if TryGetMissingVariants(
            discriminantType,
            arms.Where((a BoundPatternSwitchArm) -> a.Guard == nil).Select((a BoundPatternSwitchArm) -> a.Pattern),
            structs,
            consumerAssemblyName,
            out var discriminantDescription,
            out var missingNames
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
        consumerAssemblyName string? = nil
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
                out var discriminantDescription,
                out _
            ) &&
                discriminantDescription != nil
        )
    }

    private func TryGetMissingVariants(
        discriminantType TypeSymbol,
        patterns IEnumerable[BoundPattern?],
        structs ImmutableArray[StructSymbol],
        consumerAssemblyName string?,
        out discriminantDescription string?,
        out missingNames ImmutableArray[string]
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
            let implementors = structs.Where(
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
                        typePattern.TargetType is StructSymbol structSymbol &&
                        structSymbol.Interfaces.Any((i InterfaceSymbol) -> SameInterface(i, sealedInterface)) {
                        coveredTypes.Add(structSymbol)
                    }
                }
            }
            missingNames = implementors
                .Where((implementor StructSymbol) -> !coveredTypes.Contains(implementor))
                .Select((implementor StructSymbol) -> implementor.Name)
                .ToImmutableArray()
            return missingNames.Length > 0
        }
        if effectiveDiscriminant is StructSymbol{IsSealedHierarchy: true} sealedBaseClass {
            // ADR-0078: sealed class hierarchies form a closed set. Subclasses
            // must live in the same package; the switch arms must cover every
            // direct or indirect subclass.
            discriminantDescription = "sealed class '${sealedBaseClass.Name}'"
            let subclasses = structs.Where(
                (s StructSymbol) -> s.IsClass && string.Equals(
                    s.PackageName ?? string.Empty,
                    sealedBaseClass.PackageName ?? string.Empty,
                    StringComparison.Ordinal
                ) &&
                    IsSubclassOf(s, sealedBaseClass)
            )
                .ToImmutableArray()
            let coveredSubclasses = HashSet[StructSymbol]()
            for pattern in nonNullPatterns {
                for leaf in FlattenDisjunction(pattern) {
                    if leaf is BoundTypePattern typePattern &&
                        typePattern.TargetType is StructSymbol structSymbol &&
                        IsSubclassOf(structSymbol, sealedBaseClass) {
                        coveredSubclasses.Add(structSymbol)
                    }
                }
            }
            missingNames = subclasses
                .Where((s StructSymbol) -> !coveredSubclasses.Contains(s))
                .Select((s StructSymbol) -> s.Name)
                .ToImmutableArray()
            return missingNames.Length > 0
        }
        if TryGetImportedClosedBase(effectiveDiscriminant, out var closedRoot) {
            discriminantDescription = "closed class '${FormatClosedTypeName(closedRoot)}'"
            let coveredPatterns = CollectCoveredClosedPatterns(nonNullPatterns)
            let missing = List[string]()
            let missingSeen = HashSet[string](StringComparer.Ordinal)
            let visited = HashSet[Type]()
            CollectMissingClosedSubtypes(
                closedRoot,
                coveredPatterns,
                consumerAssemblyName,
                visited,
                missing,
                missingSeen
            )
            missingNames = missing.ToImmutableArray()
            return missingNames.Length > 0
        }
        return false
    }

    private func UnwrapClosedDiscriminant(type TypeSymbol) TypeSymbol {
        var current = type
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        while visited.Add(current) {
            if current is NullabilityAnnotatedTypeSymbol annotated {
                current = annotated.BaseType
                continue
            }
            if current is PlatformTypeSymbol platform {
                current = platform.UnderlyingType
                continue
            }
            if current is TypeParameterSymbol tp &&
                tp.EffectiveClassConstraint is {} classBound &&
                !(classBound is NullableTypeSymbol) {
                current = classBound
                continue
            }
            break
        }
        return current
    }

    private func TryGetImportedClosedBase(type TypeSymbol, out instance ClosedTypeInstance) bool {
        instance = default(ClosedTypeInstance)
        if type is NullableTypeSymbol || type is StructSymbol || type is InterfaceSymbol || type is EnumSymbol {
            return false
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
        if type.ClrType is not{} clrType || !ClosedTypeMetadata.IsClosedType(clrType) {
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

    private func CollectCoveredClosedPatterns(patterns[]BoundPattern) List[ClosedTypeArg] {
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
            if current is NullabilityAnnotatedTypeSymbol annotated {
                current = annotated.BaseType
                continue
            }
            if current is PlatformTypeSymbol platform {
                current = platform.UnderlyingType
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
        visited HashSet[Type],
        missing List[string],
        missingSeen HashSet[string]
    ) {
        if IsClosedInstanceCovered(current, coveredPatterns) {
            return
        }
        if !ClosedTypeMetadata.TryGetDirectDerivedTypes(current.Definition, out var directDerived) ||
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
            if !IsTypeAccessible(derivedDef, consumerAssemblyName) {
                AddMissingClosedName(FormatClosedTypeName(derivedInstance), missing, missingSeen)
                continue
            }
            CollectMissingClosedSubtypes(
                derivedInstance,
                coveredPatterns,
                consumerAssemblyName,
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
            if pattern.Kind == ClosedTypeArgKind.NamedClr && pattern.ClrDefinition?.FullName == "System.Object" {
                return true
            }
            if selfArg.EqualsArg(pattern) {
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
                if baseArg.EqualsArg(pattern) {
                    return true
                }
            }
            if baseArg.Kind != ClosedTypeArgKind.NamedClr || baseArg.ClrDefinition is not{} nextBaseDef {
                break
            }
            currentDef = nextBaseDef
            currentArgs = baseArg.Arguments
        }
        // Walk implemented interfaces with substituted type arguments.
        for iface in ClrTypeUtilities.SafeGetInterfaces(instance.Definition) {
            let ifaceArg = SubstituteCandidateTemplate(
                BuildClosedTypeArgFromClr(iface, isCandidateTemplate: true),
                instance.Arguments
            )
            for pattern in coveredPatterns {
                if ifaceArg.EqualsArg(pattern) {
                    return true
                }
            }
        }
        return false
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
        bindings[]ClosedTypeArg?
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
            if existing.ContainsTypeParameter() || actual.ContainsTypeParameter() {
                return ClosedUnifyStatus.Unspeakable
            }
            return ClosedUnifyStatus.Impossible
        }
        if actual.Kind == ClosedTypeArgKind.TypeParam {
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
            if actual.Kind != ClosedTypeArgKind.NamedClr || !ClrTypeUtilities.AreSame(
                pattern.ClrDefinition,
                actual.ClrDefinition
            ) ||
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
            if current is NullabilityAnnotatedTypeSymbol annotated {
                current = annotated.BaseType
                continue
            }
            if current is PlatformTypeSymbol platform {
                current = platform.UnderlyingType
                continue
            }
            if current is NullableTypeSymbol nullable {
                if NullabilityImportRule.ClassifyArgument(nullable.UnderlyingType) != TypeArgumentKind.Value {
                    current = nullable.UnderlyingType
                    continue
                }
                if nullable.ClrType is {} nullableClr {
                    return BuildClosedTypeArgFromClr(nullableClr, isCandidateTemplate: false)
                }
                break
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
        if current is ImportedTypeSymbol imported &&
            imported.OpenDefinition is {} openDef &&
            !imported.TypeArguments.IsDefaultOrEmpty {
            let args = ImmutableArray.CreateBuilder[ClosedTypeArg](imported.TypeArguments.Length)
            for arg in imported.TypeArguments {
                args.Add(BuildClosedTypeArgFromSymbol(arg))
            }
            return ClosedTypeArg(ClosedTypeArgKind.NamedClr, openDef, nil, nil, -1, 0, nil, args.MoveToImmutable())
        }
        if current.ClrType is {} clrType {
            return BuildClosedTypeArgFromClr(clrType, isCandidateTemplate: false)
        }
        if current is StructSymbol structSym {
            let def = structSym.Definition ?? structSym
            let args = ImmutableArray.CreateBuilder[ClosedTypeArg]()
            if !structSym.TypeArguments.IsDefaultOrEmpty {
                for arg in structSym.TypeArguments {
                    args.Add(BuildClosedTypeArgFromSymbol(arg))
                }
            }
            return ClosedTypeArg(ClosedTypeArgKind.NamedSymbol, nil, def, nil, -1, 0, nil, args.ToImmutable())
        }
        if current is InterfaceSymbol ifaceSym {
            let def = ifaceSym.Definition ?? ifaceSym
            let args = ImmutableArray.CreateBuilder[ClosedTypeArg]()
            if !ifaceSym.TypeArguments.IsDefaultOrEmpty {
                for arg in ifaceSym.TypeArguments {
                    args.Add(BuildClosedTypeArgFromSymbol(arg))
                }
            }
            return ClosedTypeArg(ClosedTypeArgKind.NamedSymbol, nil, def, nil, -1, 0, nil, args.ToImmutable())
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

    private func IsTypeAccessible(type Type, consumerAssemblyName string?) bool {
        var current Type? = type
        while current != nil {
            if current.IsNested {
                if current.IsNestedPublic {
                    current = current.DeclaringType
                    continue
                }
                if current.IsNestedAssembly || current.IsNestedFamORAssem {
                    if !ImportedAssemblySemantics.GrantsInternalAccessTo(current.Assembly, consumerAssemblyName) {
                        return false
                    }
                    current = current.DeclaringType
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
        if type?.ClrType is not Type clrType || !clrType.IsEnumSafe() {
            variants = ImmutableArray[(Name string, Value object)].Empty
            return false
        }
        variants = GetClrEnumVariants(clrType).ToImmutableArray()
        return true
    }

    private func GetClrEnumVariants(type Type) sequence[(Name string, Value object)] {
        for field in ClrTypeUtilities.SafeGetFields(type, BindingFlags.Public | BindingFlags.Static) {
            if !field.IsLiteral {
                continue
            }
            let value object? = field.GetRawConstantValue()
            if value != nil {
                yield (field.Name, value)
            }
        }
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
