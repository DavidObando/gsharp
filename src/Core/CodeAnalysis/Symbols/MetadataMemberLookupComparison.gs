// <copyright file="MetadataMemberLookupComparison.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Compares handle-backed member-lookup foundations (Q6, Q12, Q22, Q26) against reflection (ADR-0209 section 10).
/// @remarks Runs under `GSHARP_METADATA_MODEL=compare` without incrementing `references.extension-holders`.
internal shared class MetadataMemberLookupComparison {
    private let AllDeclared BindingFlags = BindingFlags.DeclaredOnly |
        BindingFlags.Instance |
        BindingFlags.Static |
        BindingFlags.Public |
        BindingFlags.NonPublic

    private const NonFriendProbe string = "__NonFriend5144__"
    private const MissingMemberProbe string = "__MissingMember5144__"

    /// Compares Q6, Q12, Q22, and Q26 across all searched modules of [`set`](paramref).
    internal func Compare(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        CompareModuleInternalsVisibleTo(resolver, set, result, skipHostFallback)
        ComparePerTypeQueries(resolver, set, result, skipHostFallback)
        CompareExtensionHolders(resolver, set, result, skipHostFallback)
    }

    // ---- Q12: assembly-level InternalsVisibleTo parity

    private func CompareModuleInternalsVisibleTo(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        let assembliesByName = Dictionary[string, Assembly](StringComparer.OrdinalIgnoreCase)
        for asm in resolver.Assemblies {
            if asm.GetName().Name is {} asmName {
                assembliesByName.TryAdd(asmName, asm)
            }
        }
        for var m = 0; m < set.SearchedCount; m++ {
            let module = set.Modules[m]
            if !MetadataModelComparison.Includes(resolver, module, skipHostFallback) {
                continue
            }
            if !assembliesByName.TryGetValue(module.Identity.Name, out var assembly) {
                continue
            }
            let probes = List[string?]()
            let seen = HashSet[string](StringComparer.Ordinal)
            probes.Add(nil)
            AddProbe(probes, seen, NonFriendProbe)
            AddProbe(probes, seen, module.Identity.Name)
            if resolver.CurrentAssemblyName is {} currentName {
                AddProbe(probes, seen, currentName)
            }
            for friendName in module.FriendAssemblies {
                AddProbe(probes, seen, friendName)
                AddProbe(probes, seen, friendName + ", PublicKey=0024000004800000")
            }
            CollectReflectionFriends(assembly, probes, seen)
            for consumer in probes {
                let expected = ImportedAssemblySemantics.GrantsInternalAccessTo(assembly, consumer)
                let actual = MetadataAccessibility.GrantsInternalAccessTo(module, consumer)
                if expected != actual {
                    result.Add(
                        ModelDisagreement(
                            "Q12.internals-visible-to",
                            module.Identity.Name + " -> " + (consumer ?? "<null>"),
                            expected.ToString(),
                            actual.ToString()
                        )
                    )
                }
            }
            let expectedExt = HasAssemblyExtensionAttribute(assembly)
            let actualExt = module.HasExtensionAttribute
            if expectedExt != actualExt {
                result.Add(
                    ModelDisagreement(
                        "Q26.assembly-extension",
                        module.Identity.Name,
                        expectedExt.ToString(),
                        actualExt.ToString()
                    )
                )
            }
        }
    }

    private func AddProbe(probes List[string?], seen HashSet[string], name string?) {
        if name != nil && seen.Add(name) {
            probes.Add(name)
        }
    }

    private func CollectReflectionFriends(assembly Assembly, probes List[string?], seen HashSet[string]) {
        try {
            for attr in assembly.GetCustomAttributesData() {
                if attr.AttributeType.FullName == "System.Runtime.CompilerServices.InternalsVisibleToAttribute" &&
                    attr.ConstructorArguments.Count > 0 &&
                    attr.ConstructorArguments[0].Value is string rawName {
                    AddProbe(probes, seen, rawName)
                    AddProbe(probes, seen, MetadataAccessibility.NormalizeAssemblyName(rawName))
                }
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) ||
            ex is ArgumentException ||
            ex is InvalidOperationException {
            /* Unreadable friend attributes add no assemblies to the reflection comparison. */
        }
    }

    private func HasAssemblyExtensionAttribute(assembly Assembly) bool {
        try {
            for attr in assembly.GetCustomAttributesData() {
                if attr.AttributeType.FullName == "System.Runtime.CompilerServices.ExtensionAttribute" {
                    return true
                }
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            /* An unreadable attribute cannot confirm the assembly is marked for extensions. */
        }
        return false
    }

    // ---- Q6, Q12, Q22: per-type comparisons

    private func ComparePerTypeQueries(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        for var m = 0; m < set.SearchedCount; m++ {
            let module = set.Modules[m]
            if !MetadataModelComparison.Includes(resolver, module, skipHostFallback) {
                continue
            }
            let selfConsumer = module.Identity.Name
            for fullName in module.DefinedNames {
                module.TryGetDefinition(fullName, out var handle)
                let symbol = module.GetTypeSymbol(handle)
                let type = resolver.FindTypeForComparison(module.Identity.Name, fullName)
                if type == nil {
                    continue
                }
                let subject = module.Identity.Name + "!" + fullName
                if !MetadataModelComparison.IsRuntimeComProjection(type) {
                    CompareTypeAccessibility(result, subject, type, symbol, selfConsumer)
                }
                CompareDelegateQuery(result, subject, type, symbol)
                CompareMemberIndexAndAccessibility(result, subject, module, type, symbol, selfConsumer)
            }
        }
    }

    private func CompareTypeAccessibility(
        result List[ModelDisagreement],
        subject string,
        type Type,
        symbol MetadataTypeSymbol,
        selfConsumer string
    ) {
        let expected = FormatTypeAccessibility(type, selfConsumer)
        let actual = FormatTypeAccessibility(symbol, selfConsumer)
        if expected != actual {
            result.Add(ModelDisagreement("Q12.type-accessibility", subject, expected, actual))
        }
        if type.IsNested {
            let expectedNested = string.Join(
                "/",
                ClrMemberVisibility.IsNestedTypeVisible(type, false, false),
                ClrMemberVisibility.IsNestedTypeVisible(type, false, true),
                ClrMemberVisibility.IsNestedTypeVisible(type, true, false),
                ClrMemberVisibility.IsNestedTypeVisible(type, true, true)
            )
            let actualNested = string.Join(
                "/",
                MetadataAccessibility.IsNestedTypeVisible(symbol, false, false),
                MetadataAccessibility.IsNestedTypeVisible(symbol, false, true),
                MetadataAccessibility.IsNestedTypeVisible(symbol, true, false),
                MetadataAccessibility.IsNestedTypeVisible(symbol, true, true)
            )
            if expectedNested != actualNested {
                result.Add(ModelDisagreement("Q12.nested-visibility", subject, expectedNested, actualNested))
            }
        }
    }

    private func FormatTypeAccessibility(type Type, selfConsumer string) string -> string.Join(
        "/",
        IsReflectionTypeAccessibleTo(type, nil, false),
        IsReflectionTypeAccessibleTo(type, nil, true),
        IsReflectionTypeAccessibleTo(type, selfConsumer, false),
        IsReflectionTypeAccessibleTo(type, selfConsumer, true)
    )

    private func FormatTypeAccessibility(symbol MetadataTypeSymbol, selfConsumer string) string -> string.Join(
        "/",
        MetadataAccessibility.IsTypeAccessibleTo(symbol, nil, false),
        MetadataAccessibility.IsTypeAccessibleTo(symbol, nil, true),
        MetadataAccessibility.IsTypeAccessibleTo(symbol, selfConsumer, false),
        MetadataAccessibility.IsTypeAccessibleTo(symbol, selfConsumer, true)
    )

    private func IsReflectionTypeAccessibleTo(type Type, consumerAssemblyName string?, hasFamilyAccess bool) bool {
        let includeInternal = ImportedAssemblySemantics.GrantsInternalAccessTo(type.Assembly, consumerAssemblyName)
        var current Type? = type
        while current != nil {
            if current.IsPublic {
                return true
            }
            if current.IsNotPublic {
                return includeInternal
            }
            let allowFamily = object.ReferenceEquals(current, type) && hasFamilyAccess
            if !ClrMemberVisibility.IsNestedTypeVisible(current, includeInternal, allowFamily) {
                return false
            }
            current = current.DeclaringType
        }
        return false
    }

    private func CompareDelegateQuery(
        result List[ModelDisagreement],
        subject string,
        type Type,
        symbol MetadataTypeSymbol
    ) {
        if !symbol.IsBaseChainComplete {
            return
        }
        let isConcreteDelegate = ClrTypeUtilities.IsDelegateType(type) &&
            type.FullName != "System.Delegate" &&
            type.FullName != "System.MulticastDelegate"
        let expected = if isConcreteDelegate &&
            ClrLoadContext.TryGetDelegateSignature(type, out var expectedParams, out var expectedReturn) {
            FormatDelegateSignature(
                MetadataTypeKeys.Of(expectedReturn),
                expectedParams.Select((p Type) -> MetadataTypeKeys.Of(p))
            )
        } else {
            "none"
        }
        let actual = if MetadataMemberLookup.TryGetDelegateSignature(
            symbol,
            out var actualParams,
            out var actualReturn
        ) {
            FormatDelegateSignature(
                MetadataTypeKeys.Of(actualReturn),
                actualParams.Select((p TypeSymbol) -> MetadataTypeKeys.Of(p))
            )
        } else {
            "none"
        }
        if expected != actual {
            result.Add(ModelDisagreement("Q22.delegate-invoke", subject, expected, actual))
        }
    }

    private func FormatDelegateSignature(returnType string, parameters IEnumerable[string]) string -> returnType +
        "(" +
        string.Join(";", parameters) +
        ")"

    private func CompareMemberIndexAndAccessibility(
        result List[ModelDisagreement],
        subject string,
        module MetadataModule,
        type Type,
        symbol MetadataTypeSymbol,
        selfConsumer string
    ) {
        try {
            let reflectionMethods = List[MethodBase]()
            reflectionMethods.AddRange(type.GetMethods(AllDeclared))
            reflectionMethods.AddRange(type.GetConstructors(AllDeclared))
            let orderedMethods = reflectionMethods.OrderBy((m MethodBase) -> m.MetadataToken).ToList()
            let orderedFields = type.GetFields(AllDeclared).OrderBy((f FieldInfo) -> f.MetadataToken).ToList()
            let orderedProperties = type
                .GetProperties(AllDeclared)
                .OrderBy((p PropertyInfo) -> p.MetadataToken)
                .ToList()
            let orderedEvents = type.GetEvents(AllDeclared).OrderBy((e EventInfo) -> e.MetadataToken).ToList()

            // Q6: verify Constructors, StaticConstructors, Indexers, Operators, and name-indexed buckets.
            let expectedCtors = RowList(
                orderedMethods.Where((m MethodBase) -> m is ConstructorInfo && m.Name == ".ctor")
            )
            let actualCtors = RowList(symbol.Constructors)
            if expectedCtors != actualCtors {
                result.Add(ModelDisagreement("Q6.constructors", subject, expectedCtors, actualCtors))
            }
            let expectedCctors = RowList(
                orderedMethods.Where((m MethodBase) -> m is ConstructorInfo && m.Name == ".cctor")
            )
            let actualCctors = RowList(symbol.StaticConstructors)
            if expectedCctors != actualCctors {
                result.Add(ModelDisagreement("Q6.static-constructors", subject, expectedCctors, actualCctors))
            }
            let expectedOps = RowList(
                orderedMethods.Where(
                    (m MethodBase) -> (m.Attributes & MethodAttributes.SpecialName) != 0 &&
                        m.Name.StartsWith("op_", StringComparison.Ordinal)
                )
            )
            let actualOps = RowList(symbol.Operators)
            if expectedOps != actualOps {
                result.Add(ModelDisagreement("Q6.operators", subject, expectedOps, actualOps))
            }
            let expectedIndexers = RowList(
                orderedProperties.Where(
                    (p PropertyInfo) -> MetadataMembers.DeclaredParameterCount(
                        module.Reader,
                        MetadataTokens.PropertyDefinitionHandle(Row(p.MetadataToken))
                    ) > 0
                )
            )
            let actualIndexers = RowList(symbol.Indexers)
            if expectedIndexers != actualIndexers {
                result.Add(ModelDisagreement("Q6.indexers", subject, expectedIndexers, actualIndexers))
            }

            let methodGroups = GroupByName(orderedMethods)
            let fieldGroups = GroupByName(orderedFields)
            let propertyGroups = GroupByName(orderedProperties)
            let eventGroups = GroupByName(orderedEvents)

            let seenNames = HashSet[string](StringComparer.Ordinal)
            let allNames = List[string]()
            CollectNames(orderedMethods, seenNames, allNames)
            CollectNames(orderedFields, seenNames, allNames)
            CollectNames(orderedProperties, seenNames, allNames)
            CollectNames(orderedEvents, seenNames, allNames)

            for name in allNames {
                let expectedM = RowList(LookupGroup(methodGroups, name))
                let actualM = RowList(symbol.GetMethods(name))
                let expectedF = RowList(LookupGroup(fieldGroups, name))
                let actualF = RowList(symbol.GetFields(name))
                let expectedP = RowList(LookupGroup(propertyGroups, name))
                let actualP = RowList(symbol.GetProperties(name))
                let expectedE = RowList(LookupGroup(eventGroups, name))
                let actualE = RowList(symbol.GetEvents(name))
                let expectedAll = string.Join("|", expectedM, expectedF, expectedP, expectedE)
                let actualAll = string.Join("|", actualM, actualF, actualP, actualE)
                if expectedAll != actualAll {
                    result.Add(ModelDisagreement("Q6.name-index", subject + "." + name, expectedAll, actualAll))
                }
                let expectedCombinedCount = LookupGroup(methodGroups, name).Count +
                    LookupGroup(fieldGroups, name).Count +
                    LookupGroup(propertyGroups, name).Count +
                    LookupGroup(eventGroups, name).Count
                let actualCombined = symbol.GetMembers(name)
                if expectedCombinedCount != actualCombined.Length || !symbol.HasMemberNamed(name) {
                    result.Add(
                        ModelDisagreement(
                            "Q6.members-by-name",
                            subject + "." + name,
                            "${expectedCombinedCount}/True",
                            "${actualCombined.Length}/${symbol.HasMemberNamed(name)}"
                        )
                    )
                }
            }
            var missingProbe = MissingMemberProbe
            while seenNames.Contains(missingProbe) {
                missingProbe = missingProbe + "_"
            }
            if symbol.HasMemberNamed(missingProbe) {
                result.Add(ModelDisagreement("Q6.has-member-negative", subject, "False", "True"))
            }

            // Q12: verify member accessibility for methods, fields, properties, and events.
            let symbolMethods = symbol.Methods
            let methodCount = Math.Min(orderedMethods.Count, symbolMethods.Length)
            for var i = 0; i < methodCount; i++ {
                let expectedAcc = FormatMethodAccessibility(orderedMethods[i])
                let actualAcc = FormatMethodAccessibility(symbolMethods[i], symbol, selfConsumer)
                if expectedAcc != actualAcc {
                    result.Add(
                        ModelDisagreement(
                            "Q12.method-accessibility",
                            subject + "." + symbolMethods[i].Name + "#" + Row(symbolMethods[i].Handle).ToString(),
                            expectedAcc,
                            actualAcc
                        )
                    )
                }
            }
            let symbolFields = symbol.Fields
            let fieldCount = Math.Min(orderedFields.Count, symbolFields.Length)
            for var i = 0; i < fieldCount; i++ {
                let expectedAcc = FormatFieldAccessibility(orderedFields[i])
                let actualAcc = FormatFieldAccessibility(symbolFields[i], symbol, selfConsumer)
                if expectedAcc != actualAcc {
                    result.Add(
                        ModelDisagreement(
                            "Q12.field-accessibility",
                            subject + "." + symbolFields[i].Name + "#" + Row(symbolFields[i].Handle).ToString(),
                            expectedAcc,
                            actualAcc
                        )
                    )
                }
            }
            let symbolProperties = symbol.Properties
            let propCount = Math.Min(orderedProperties.Count, symbolProperties.Length)
            for var i = 0; i < propCount; i++ {
                let expectedAcc = FormatPropertyAccessibility(orderedProperties[i])
                let actualAcc = FormatPropertyAccessibility(symbolProperties[i])
                if expectedAcc != actualAcc {
                    result.Add(
                        ModelDisagreement(
                            "Q12.property-accessibility",
                            subject + "." + symbolProperties[i].Name + "#" + Row(symbolProperties[i].Handle).ToString(),
                            expectedAcc,
                            actualAcc
                        )
                    )
                }
            }
            let symbolEvents = symbol.Events
            let eventCount = Math.Min(orderedEvents.Count, symbolEvents.Length)
            for var i = 0; i < eventCount; i++ {
                let expectedAcc = FormatEventAccessibility(orderedEvents[i])
                let actualAcc = FormatEventAccessibility(symbolEvents[i])
                if expectedAcc != actualAcc {
                    result.Add(
                        ModelDisagreement(
                            "Q12.event-accessibility",
                            subject + "." + symbolEvents[i].Name + "#" + Row(symbolEvents[i].Handle).ToString(),
                            expectedAcc,
                            actualAcc
                        )
                    )
                }
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
    }

    private func FormatMethodAccessibility(method MethodBase) string -> string.Join(
        "/",
        ClrMemberVisibility.IsVisible(method, false),
        ClrMemberVisibility.IsVisibleFromDerived(method, false),
        ClrMemberVisibility.IsVisible(method, true),
        ClrMemberVisibility.IsVisibleFromDerived(method, true)
    )

    private func FormatMethodAccessibility(
        method MetadataMethodSymbol,
        owner MetadataTypeSymbol,
        selfConsumer string
    ) string -> string
        .Join(
            "/",
            MetadataAccessibility.IsMemberAccessibleTo(method.Flags, owner, nil, false),
            MetadataAccessibility.IsMemberAccessibleTo(method.Flags, owner, nil, true),
            MetadataAccessibility.IsMemberAccessibleTo(method.Flags, owner, selfConsumer, false),
            MetadataAccessibility.IsMemberAccessibleTo(method.Flags, owner, selfConsumer, true)
        )

    private func FormatFieldAccessibility(field FieldInfo) string -> string.Join(
        "/",
        ClrMemberVisibility.IsVisible(field, false),
        ClrMemberVisibility.IsVisibleFromDerived(field, false),
        ClrMemberVisibility.IsVisible(field, true),
        ClrMemberVisibility.IsVisibleFromDerived(field, true)
    )

    private func FormatFieldAccessibility(
        field MetadataFieldSymbol,
        owner MetadataTypeSymbol,
        selfConsumer string
    ) string -> string
        .Join(
            "/",
            MetadataAccessibility.IsMemberAccessibleTo(field.Flags, owner, nil, false),
            MetadataAccessibility.IsMemberAccessibleTo(field.Flags, owner, nil, true),
            MetadataAccessibility.IsMemberAccessibleTo(field.Flags, owner, selfConsumer, false),
            MetadataAccessibility.IsMemberAccessibleTo(field.Flags, owner, selfConsumer, true)
        )

    private func FormatPropertyAccessibility(property PropertyInfo) string -> string.Join(
        "/",
        ClrMemberVisibility.IsVisible(property, false),
        ClrMemberVisibility.IsVisible(property, true),
        AccessorRow(ClrMemberVisibility.GetVisibleGetter(property, false)),
        AccessorRow(ClrMemberVisibility.GetVisibleSetter(property, false)),
        AccessorRow(ClrMemberVisibility.GetVisibleGetter(property, true)),
        AccessorRow(ClrMemberVisibility.GetVisibleSetter(property, true)),
        AccessorRow(ClrMemberVisibility.GetDerivedVisibleGetter(property, false)),
        AccessorRow(ClrMemberVisibility.GetDerivedVisibleSetter(property, false)),
        AccessorRow(ClrMemberVisibility.GetDerivedVisibleGetter(property, true)),
        AccessorRow(ClrMemberVisibility.GetDerivedVisibleSetter(property, true))
    )

    private func FormatPropertyAccessibility(property MetadataPropertySymbol) string -> string.Join(
        "/",
        MetadataAccessibility.IsVisible(property, false),
        MetadataAccessibility.IsVisible(property, true),
        AccessorRow(MetadataAccessibility.GetVisibleGetter(property, false)),
        AccessorRow(MetadataAccessibility.GetVisibleSetter(property, false)),
        AccessorRow(MetadataAccessibility.GetVisibleGetter(property, true)),
        AccessorRow(MetadataAccessibility.GetVisibleSetter(property, true)),
        AccessorRow(MetadataAccessibility.GetDerivedVisibleGetter(property, false)),
        AccessorRow(MetadataAccessibility.GetDerivedVisibleSetter(property, false)),
        AccessorRow(MetadataAccessibility.GetDerivedVisibleGetter(property, true)),
        AccessorRow(MetadataAccessibility.GetDerivedVisibleSetter(property, true))
    )

    private func FormatEventAccessibility(event_ EventInfo) string -> string.Join(
        "/",
        ClrMemberVisibility.IsVisible(event_, false),
        ClrMemberVisibility.IsVisible(event_, true),
        ClrMemberVisibility.IsVisibleFromDerived(event_, false),
        ClrMemberVisibility.IsVisibleFromDerived(event_, true),
        AccessorRow(ClrMemberVisibility.GetVisibleAddMethod(event_, false)),
        AccessorRow(ClrMemberVisibility.GetVisibleRemoveMethod(event_, false)),
        AccessorRow(ClrMemberVisibility.GetVisibleAddMethod(event_, true)),
        AccessorRow(ClrMemberVisibility.GetVisibleRemoveMethod(event_, true))
    )

    private func FormatEventAccessibility(event_ MetadataEventSymbol) string -> string.Join(
        "/",
        MetadataAccessibility.IsVisible(event_, false),
        MetadataAccessibility.IsVisible(event_, true),
        MetadataAccessibility.IsVisibleFromDerived(event_, false),
        MetadataAccessibility.IsVisibleFromDerived(event_, true),
        AccessorRow(MetadataAccessibility.GetVisibleAddMethod(event_, false)),
        AccessorRow(MetadataAccessibility.GetVisibleRemoveMethod(event_, false)),
        AccessorRow(MetadataAccessibility.GetVisibleAddMethod(event_, true)),
        AccessorRow(MetadataAccessibility.GetVisibleRemoveMethod(event_, true))
    )

    // ---- Q26: whole-assembly extension-holder index parity

    private func CompareExtensionHolders(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        let assembliesByName = Dictionary[string, Assembly](StringComparer.OrdinalIgnoreCase)
        for asm in resolver.Assemblies {
            if asm.GetName().Name is {} asmName {
                assembliesByName.TryAdd(asmName, asm)
            }
        }
        let expectedHolders = List[(string, string, Type)]()
        for var m = 0; m < set.SearchedCount; m++ {
            let module = set.Modules[m]
            if !MetadataModelComparison.Includes(resolver, module, skipHostFallback) {
                continue
            }
            if !assembliesByName.TryGetValue(module.Identity.Name, out var assembly) {
                continue
            }
            var types IEnumerable[Type?]
            try {
                types = assembly.GetTypes()
            } catch (ex ReflectionTypeLoadException) {
                types = ex.Types
            } catch {
                continue
            }
            for type in types {
                if type == nil || type.IsNested || type.Namespace == nil {
                    continue
                }
                try {
                    if !IsReflectionStaticClass(type) || !HasReflectionExtensionAttribute(type) {
                        continue
                    }
                } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                    continue
                }
                expectedHolders.Add((type.Namespace!!, module.Identity.Name + "!" + (type.FullName ?? type.Name), type))
            }
        }

        let actualEntries = List[MetadataExtensionHolderEntry]()
        for entry in set.ExtensionHolders.AllHolders {
            if MetadataModelComparison.Includes(resolver, entry.Holder.Module, skipHostFallback) {
                actualEntries.Add(entry)
            }
        }

        let limit = Math.Max(expectedHolders.Count, actualEntries.Count)
        for var i = 0; i < limit; i++ {
            let expected = if i < expectedHolders.Count {
                expectedHolders[i].Item1 + "::" + expectedHolders[i].Item2
            } else {
                "(none)"
            }
            let actual = if i < actualEntries.Count {
                actualEntries[i].Namespace +
                    "::" +
                    actualEntries[i].Holder.Module.Identity.Name +
                    "!" +
                    actualEntries[i].Holder.FullName
            } else {
                "(none)"
            }
            if expected != actual {
                result.Add(ModelDisagreement("Q26.extension-holders", "ordinal#${i}", expected, actual))
            }
        }

        if expectedHolders.Count != actualEntries.Count {
            return
        }
        for var i = 0; i < expectedHolders.Count; i++ {
            let expectedType = expectedHolders[i].Item3
            let actualEntry = actualEntries[i]
            let subject = expectedHolders[i].Item2
            let expectedProduction = CollectReflectionProductionExtensionMethodRows(resolver, expectedType)
            let actualProduction = string.Join(
                ",",
                actualEntry
                    .MethodIndex
                    .AllMethods
                    .Where((m MetadataMethodSymbol) -> MetadataMemberLookup.HasCompleteReadableSignature(m))
                    .Select((m MetadataMethodSymbol) -> FormatMetadataExtensionMethodRow(m))
            )
            if expectedProduction != actualProduction {
                result.Add(ModelDisagreement("Q26.extension-methods", subject, expectedProduction, actualProduction))
            }
            let expectedRaw = CollectReflectionRawDeclaredExtensionMethodRows(resolver, expectedType)
            let actualRaw = string.Join(
                ",",
                actualEntry
                    .MethodIndex
                    .AllMethods
                    .Select((m MetadataMethodSymbol) -> FormatMetadataExtensionMethodRow(m))
            )
            if expectedRaw != actualRaw {
                result.Add(ModelDisagreement("Q26.extension-methods-raw", subject, expectedRaw, actualRaw))
            }
        }
    }

    private func IsReflectionStaticClass(type Type) bool -> type.IsClass && type.IsAbstract && type.IsSealed

    private func HasReflectionExtensionAttribute(member MemberInfo) bool {
        try {
            for attr in member.GetCustomAttributesData() {
                if string.Equals(
                    attr.AttributeType?.FullName,
                    "System.Runtime.CompilerServices.ExtensionAttribute",
                    StringComparison.Ordinal
                ) {
                    return true
                }
            }
        } catch {
            return false
        }
        return false
    }

    private func FormatReflectionExtensionMethodRow(method MethodInfo) string -> (
        method.DeclaringType?.Assembly.GetName().Name ?? ""
    ) +
        "!" +
        (method.DeclaringType?.FullName ?? "") +
        "." +
        method.Name +
        "#" +
        Row(method.MetadataToken).ToString()

    private func FormatMetadataExtensionMethodRow(method MetadataMethodSymbol) string -> method
        .Owner
        .Module
        .Identity
        .Name +
        "!" +
        method.Owner.FullName +
        "." +
        method.Name +
        "#" +
        Row(method.Handle).ToString()

    // Matches production MemberLookup.BuildImportedExtensionIndex (`SafeGetMethods` with Public | NonPublic | Static).
    private func CollectReflectionProductionExtensionMethodRows(resolver ReferenceResolver, holder Type) string {
        let rows = List[string]()
        let seen = HashSet[(string, int32)]()
        let methods = ClrTypeUtilities.SafeGetMethods(
            holder,
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
        )
        for method in methods {
            if !HasReflectionExtensionAttribute(method) {
                continue
            }
            let key = (method.DeclaringType?.Assembly.GetName().Name ?? "", method.MetadataToken)
            if seen.Add(key) {
                rows.Add(FormatReflectionExtensionMethodRow(method))
            }
        }
        let blockMembers = resolver.GetExtensionBlockMembers(holder)
        for extra in blockMembers.ExtraInstanceMethods {
            let key = (extra.DeclaringType?.Assembly.GetName().Name ?? "", extra.MetadataToken)
            if !seen.Add(key) {
                continue
            }
            rows.Add(FormatReflectionExtensionMethodRow(extra))
        }
        return string.Join(",", rows)
    }

    private func CollectReflectionRawDeclaredExtensionMethodRows(resolver ReferenceResolver, holder Type) string {
        let rows = List[string]()
        let seen = HashSet[int32]()
        try {
            let methods = holder
                .GetMethods(
                    BindingFlags.DeclaredOnly | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static
                )
                .OrderBy((m MethodInfo) -> m.MetadataToken)
            for method in methods {
                if !HasReflectionExtensionAttribute(method) {
                    continue
                }
                seen.Add(method.MetadataToken)
                rows.Add(FormatReflectionExtensionMethodRow(method))
            }
            let blockMembers = resolver.GetExtensionBlockMembers(holder)
            for extra in blockMembers.ExtraInstanceMethods {
                if !seen.Add(extra.MetadataToken) {
                    continue
                }
                rows.Add(FormatReflectionExtensionMethodRow(extra))
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            /* Unreadable method rows do not supply reflection extension candidates. */
        }
        return string.Join(",", rows)
    }

    // ---- helpers

    private func GroupByName[T](items List[T]) Dictionary[string, List[MemberInfo]] {
        let grouped = Dictionary[string, List[MemberInfo]](StringComparer.Ordinal)
        for item in items {
            if item is MemberInfo member {
                if !grouped.TryGetValue(member.Name, out var list) {
                    list = List[MemberInfo]()
                    grouped[member.Name] = list
                }
                list.Add(member)
            }
        }
        return grouped
    }

    private func LookupGroup(grouped Dictionary[string, List[MemberInfo]], name string) List[
        MemberInfo
    ] -> if grouped.TryGetValue(name, out var list) { list } else { List[MemberInfo]() }

    private func CollectNames[T](items List[T], seen HashSet[string], ordered List[string]) {
        for item in items {
            if item is MemberInfo member && seen.Add(member.Name) {
                ordered.Add(member.Name)
            }
        }
    }

    private func RowList(items IEnumerable[MemberInfo]) string -> string.Join(
        ",",
        items.Select((m MemberInfo) -> Row(m.MetadataToken).ToString())
    )

    private func RowList(items ImmutableArray[MetadataMethodSymbol]) string -> string.Join(
        ",",
        items.Select((m MetadataMethodSymbol) -> Row(m.Handle).ToString())
    )

    private func RowList(items ImmutableArray[MetadataFieldSymbol]) string -> string.Join(
        ",",
        items.Select((f MetadataFieldSymbol) -> Row(f.Handle).ToString())
    )

    private func RowList(items ImmutableArray[MetadataPropertySymbol]) string -> string.Join(
        ",",
        items.Select((p MetadataPropertySymbol) -> Row(p.Handle).ToString())
    )

    private func RowList(items ImmutableArray[MetadataEventSymbol]) string -> string.Join(
        ",",
        items.Select((e MetadataEventSymbol) -> Row(e.Handle).ToString())
    )

    private func AccessorRow(method MethodInfo?) string -> if method == nil {
        "0"
    } else {
        Row(method.MetadataToken).ToString()
    }

    private func AccessorRow(method MetadataMethodSymbol?) string -> if method == nil {
        "0"
    } else {
        Row(method.Handle).ToString()
    }

    private func Row(handle EntityHandle) int32 -> if handle.IsNil { 0 } else { MetadataTokens.GetRowNumber(handle) }

    private func Row(token int32) int32 -> token & 0x00FFFFFF
}
