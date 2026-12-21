// <copyright file="TypeMemberModel.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.CompilerServices

/// ADR-0112: the single canonical member-resolution layer for user-defined G#
/// types ((cref:StructSymbol) for class + struct,
/// (cref:InterfaceSymbol), and (cref:EnumSymbol)).
///
/// This type is deliberately pure — it has no `BinderContext` dependency and
/// returns only existing (cref:Symbol) instances (FunctionSymbol /
/// FieldSymbol / PropertySymbol / EventSymbol / EnumMemberSymbol) — so both the
/// binder and the language server can consume it without behavioral drift, and
/// emit / overload resolution / conversion are unaffected by the layer itself.
///
/// CLR / imported member reflection is intentionally out of scope and remains
/// behind `MemberLookup`; this layer covers user-symbol member tables only.
shared class TypeMemberModel {
    // Storage reads retain the canonical property association through exact
    // backing-field identity in the effective owner, never synthesized names.
    internal func PropertyForBackingField(type StructSymbol?, field FieldSymbol) PropertySymbol? {
        if type == nil || field.IsEventBackingField {
            return nil
        }
        var selected PropertySymbol? = nil
        for owner in GetHierarchy(type) {
            let definitionField = owner.GetDefinitionField(field) ?? field
            for property in owner.Properties {
                // A shared auto-property's backing field is shared too (#6126).
                if !property.IsAutoProperty ||
                    property.IsStatic != field.IsStatic ||
                    property.IsIndexer ||
                    (
                        !object.ReferenceEquals(property.BackingField, field) && !object.ReferenceEquals(
                            property.BackingField,
                            definitionField
                        )
                    ) {
                    continue
                }
                if selected != nil && !object.ReferenceEquals(selected, property) {
                    return nil
                }
                selected = property
            }
        }
        return selected
    }

    /// Returns the ordered members used by synthesized and bound data-type
    /// deconstruction. Primary-constructor parameters are positional. Native
    /// body-form data types deconstruct their fields and then their auto
    /// properties (ADR-0199 keeps this for every data type, however declared).
    /// @param type The data class or data struct.
    /// @returns The logical deconstruction members in declaration order.
    func GetDataDeconstructionMembers(type StructSymbol?) ImmutableArray[Symbol] {
        if type == nil || !type.IsData {
            return ImmutableArray[Symbol].Empty
        }
        let members = ImmutableArray.CreateBuilder[Symbol]()
        if type.HasPrimaryConstructor || type.Declaration?.HasPrimaryConstructor == true {
            for parameter in type.PrimaryConstructorParameters {
                var matched PropertySymbol? = nil
                for property in type.Properties {
                    if property.Name == parameter.Name &&
                        property.HasGetter &&
                        !property.IsStatic &&
                        !property.IsIndexer &&
                        !property.HasExplicitInterfaceClause {
                        matched = property
                        break
                    }
                }
                if matched == nil {
                    TryGetInheritedDataPositionalProperty(type, parameter, out matched, out _)
                }
                if matched != nil {
                    members.Add(matched)
                }
            }
            return members.ToImmutable()
        }
        let declaredFields = (type.Definition ?? type).Fields
        for field in type.Fields {
            members.Add(field)
        }
        for property in type.Properties {
            if !property.IsStatic && !property.IsIndexer && property.BackingField != nil && property.OwnsBackingField(
                type
            ) &&
                !members.Contains(property.BackingField!!) && !declaredFields.Contains(property.BackingField!!) {
                members.Add(property)
            }
        }
        return members.ToImmutable()
    }

    /// Looks up the first member named [`name`](paramref) on
    /// [`type`](paramref) honoring [`query`](paramref). The search
    /// order — property → field → event → method, instance entries before static
    /// entries, walking the base chain this-first — matches the historic
    /// language-server enumeration so hover/definition/lookup stay byte-for-byte
    /// equivalent under (cref:MemberQuery.All).
    /// @param type The type to resolve against (user-defined types only).
    /// @param name The member name.
    /// @param query The static/instance/inherited/kind filter.
    /// @returns The first matching member, or `null` when none matches.
    func LookupMember(type TypeSymbol, name string, query MemberQuery) Symbol? {
        if type is StructSymbol structSymbol {
            return LookupStructMember(structSymbol, name, query)
        }
        if type is InterfaceSymbol interfaceSymbol {
            return LookupInterfaceMember(interfaceSymbol, name, query)
        }
        if type is EnumSymbol enumSymbol {
            if query.IncludeStatic && (query.Kinds & MemberKinds.Field) != 0 && enumSymbol.TryGetMember(
                name,
                out var enumMember
            ) {
                return enumMember
            }
            return nil
        }
        return nil
    }

    /// Returns every method named [`name`](paramref) visible on
    /// [`type`](paramref) for the given query (the overload set), walking
    /// inheritance this-first with signature-based dedup so each visible
    /// signature appears once. Instance methods are surfaced when
    /// (cref:MemberQuery.IncludeInstance) is set; static methods when
    /// (cref:MemberQuery.IncludeStatic) is set.
    /// @param type The type to resolve against.
    /// @param name The method name.
    /// @param query The static/instance/inherited filter.
    /// @returns The merged overload set; empty when none found.
    func GetMethods(type TypeSymbol, name string, query MemberQuery) ImmutableArray[FunctionSymbol] {
        if (query.Kinds & MemberKinds.Method) == 0 {
            return ImmutableArray[FunctionSymbol].Empty
        }
        if type is StructSymbol structSymbol {
            var builder ImmutableArray[FunctionSymbol].Builder? = nil
            if !query.IncludeInherited || structSymbol.BaseClass == nil {
                if query.IncludeInstance {
                    AddMethodsDeduped(&builder, structSymbol.GetMethods(name), name)
                }
                if query.IncludeStatic {
                    AddMethodsDeduped(&builder, structSymbol.GetStaticMethods(name), name)
                }
                return builder?.ToImmutable() ?? ImmutableArray[FunctionSymbol].Empty
            }
            for c in GetHierarchy(structSymbol) {
                if query.IncludeInstance {
                    AddMethodsDeduped(&builder, c.GetMethods(name), name)
                }
                if query.IncludeStatic {
                    AddMethodsDeduped(
                        &builder,
                        c.GetStaticMethods(name),
                        name,
                        skipPrivate: !object.ReferenceEquals(c, structSymbol)
                    )
                }
            }
            return builder?.ToImmutable() ?? ImmutableArray[FunctionSymbol].Empty
        }
        if type is InterfaceSymbol interfaceSymbol {
            interfaceSymbol.EnsureMembersResolved()
            var builder ImmutableArray[FunctionSymbol].Builder? = nil
            // Issue #1006: walk this interface and its transitive base
            // interfaces so an `interface B : A` surfaces A's methods. When
            // inherited lookup is disabled, only the interface's own methods
            // are considered.
            for iface in if query.IncludeInherited {
                interfaceSymbol.SelfAndAllBaseInterfaces()
            } else {
                cast[IEnumerable[InterfaceSymbol]]([]InterfaceSymbol{interfaceSymbol})
            } {
                iface.EnsureMembersResolved()
                if query.IncludeInstance {
                    AddMethodsDeduped(&builder, iface.Methods, name)
                }
                if query.IncludeStatic {
                    AddMethodsDeduped(&builder, iface.StaticMethods, name)
                }
            }
            return builder?.ToImmutable() ?? ImmutableArray[FunctionSymbol].Empty
        }
        return ImmutableArray[FunctionSymbol].Empty
    }

    /// Enumerates every member matching [`query`](paramref) on [`type`](paramref) (for completion). Order
    /// is this-first, kind by kind, instance entries before static entries.
    /// @param type The type to enumerate.
    /// @param query The static/instance/inherited/kind filter.
    /// @returns The matching members.
    func EnumerateMembers(type TypeSymbol, query MemberQuery) IEnumerable[Symbol] {
        if type is StructSymbol structSymbol {
            return EnumerateStructMembers(structSymbol, query)
        }
        if type is InterfaceSymbol interfaceSymbol {
            return EnumerateInterfaceMembers(interfaceSymbol, query)
        }
        if type is EnumSymbol enumSymbol {
            return EnumerateEnumMembers(enumSymbol, query)
        }
        return Enumerable.Empty[Symbol]()
    }

    /// Tries to find an instance field named [`name`](paramref) on [`type`](paramref), walking the base
    /// chain.
    /// @param type The type to resolve against.
    /// @param name The field name.
    /// @param field The found field on success.
    /// @returns True if found.
    func TryGetField(type TypeSymbol, name string, @NotNullWhen(true) out field FieldSymbol?) bool {
        field = nil
        if type is StructSymbol structSymbol {
            for c in GetHierarchy(structSymbol) {
                if c.TryGetField(name, out var foundField) {
                    field = foundField
                    return true
                }
            }
        }
        return false
    }

    /// ADR-0112 P0: tries to find a field named [`name`](paramref) on
    /// [`type`](paramref) while also surfacing the (cref:StructSymbol)
    /// that actually declares it — the binder needs the declaring struct to build
    /// a `BoundFieldAccessExpression`. This mirrors
    /// (cref:StructSymbol.TryGetFieldIncludingInherited) for the
    /// declaring-type semantics but honors [`query`](paramref) (instance
    /// before static at each level, this-first base-chain walk, stopping when
    /// (cref:MemberQuery.IncludeInherited) is unset).
    /// @param type The type to resolve against (user-defined struct/class only).
    /// @param name The field name.
    /// @param query The static/instance/inherited filter.
    /// @param field The found field on success.
    /// @param declaringType The struct that actually declares the field on success.
    /// @returns True if found.
    func TryGetFieldIncludingInherited(
        type TypeSymbol,
        name string,
        query MemberQuery,
        @NotNullWhen(true) out field FieldSymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        field = nil
        declaringType = nil
        if (query.Kinds & MemberKinds.Field) != 0 && type is StructSymbol structSymbol {
            for c in GetHierarchy(structSymbol) {
                if query.IncludeInstance && c.TryGetField(name, out var foundInstanceField) {
                    field = foundInstanceField
                    declaringType = c
                    return true
                }
                if query.IncludeStatic && c.TryGetStaticField(name, out var foundStaticField) {
                    if !object.ReferenceEquals(c, structSymbol) &&
                        foundStaticField.Accessibility == Accessibility.Private {
                        break
                    }
                    field = foundStaticField
                    declaringType = c
                    return true
                }
                if !query.IncludeInherited {
                    break
                }
            }
        }
        return false
    }

    /// Tries to find a static field named [`name`](paramref) on [`type`](paramref).
    /// @param type The type to resolve against.
    /// @param name The field name.
    /// @param field The found field on success.
    /// @returns True if found.
    func TryGetStaticField(type TypeSymbol, name string, @NotNullWhen(true) out field FieldSymbol?) bool {
        if type is StructSymbol structSymbol && structSymbol.TryGetStaticField(name, out field) {
            return true
        }
        field = nil
        return false
    }

    /// Tries to find an inherited static field and its effective declaring type.
    /// @param type The source type used to qualify the field.
    /// @param name The field name.
    /// @param field The declared field.
    /// @param declaringType The effective declaring construction.
    /// @returns Whether a field was found.
    func TryGetStaticFieldIncludingInherited(
        type StructSymbol,
        name string,
        @NotNullWhen(true) out field FieldSymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        for c in GetHierarchy(type) {
            if c.TryGetStaticField(name, out field) {
                if !object.ReferenceEquals(c, type) && field.Accessibility == Accessibility.Private {
                    break
                }
                declaringType = ResolveStaticMemberOwner(type, c)
                return true
            }
            if DeclaresAnyStaticMember(c, name) {
                break
            }
        }
        field = nil
        declaringType = nil
        return false
    }

    /// Tries to find an instance property named [`name`](paramref) on [`type`](paramref), walking the base
    /// chain.
    /// @param type The type to resolve against.
    /// @param name The property name.
    /// @param property The found property on success.
    /// @returns True if found.
    func TryGetProperty(
        type TypeSymbol,
        name string,
        @NotNullWhen(true) out property PropertySymbol?
    ) bool -> TryGetProperty(type, name, out property, out _)

    /// Issue #950: like (cref:TryGetProperty(TypeSymbol, string, out PropertySymbol))
    /// but also surfaces the (cref:StructSymbol) that declares the
    /// property, so callers can enforce `protected` accessibility against
    /// the declaring type.
    /// @param type The type to resolve against.
    /// @param name The property name.
    /// @param property The found property on success.
    /// @param declaringType The struct/class that declares the property, or `null`.
    /// @returns True if found.
    func TryGetProperty(
        type TypeSymbol,
        name string,
        @NotNullWhen(true) out property PropertySymbol?,
        out declaringType StructSymbol?
    ) bool {
        let found = TryGetPropertyWithOwner(type, name, out property, out var owner)
        declaringType = owner as StructSymbol
        return found
    }

    /// Finds an instance property and returns its effective struct or interface
    /// owner. Constructed interface owners are preserved so callers can close
    /// member signature types before binding a load.
    /// @param type Type to resolve against.
    /// @param name Property name.
    /// @param property Found property.
    /// @param declaringType Effective declaring struct/class/interface.
    /// @returns Whether a property was found.
    func TryGetPropertyWithOwner(
        type TypeSymbol,
        name string,
        @NotNullWhen(true) out property PropertySymbol?,
        out declaringType TypeSymbol?
    ) bool {
        if type is StructSymbol structSymbol {
            var explicitFallback PropertySymbol? = nil
            var explicitFallbackOwner TypeSymbol? = nil
            for c in GetHierarchy(structSymbol) {
                for p in c.Properties {
                    // ADR-0118 / issue #944: an indexer ('Item') is not reachable
                    // by member name — only through `obj[i]` index access.
                    if p.IsIndexer {
                        continue
                    }
                    if p.Name == name {
                        if p.HasExplicitInterfaceClause {
                            if explicitFallback == nil {
                                explicitFallback = p
                                explicitFallbackOwner = c
                            }
                            continue
                        }
                        property = p
                        declaringType = c
                        return true
                    }
                }
            }
            if TryGetInheritedDataPositionalProperty(
                structSymbol,
                name,
                out var inheritedPositional,
                out var inheritedPositionalOwner
            ) {
                property = inheritedPositional
                declaringType = inheritedPositionalOwner ?? structSymbol
                return true
            }
            if explicitFallback != nil {
                property = explicitFallback
                declaringType = explicitFallbackOwner
                return true
            }
        } else if type is InterfaceSymbol interfaceSymbol {
            // Issue #1006: walk base interfaces too.
            for iface in interfaceSymbol.SelfAndAllBaseInterfaces() {
                iface.EnsureMembersResolved()
                let propertyOwner = if iface.Definition is {} ifaceDef && !object.ReferenceEquals(ifaceDef, iface) {
                    ifaceDef
                } else {
                    iface
                }
                for p in propertyOwner.Properties {
                    if !p.IsStatic && !p.IsIndexer && p.Name == name {
                        property = p
                        declaringType = iface
                        return true
                    }
                }
            }
        }
        property = nil
        declaringType = nil
        return false
    }

    /// Finds the effective declaring construction of an already-bound property by member/accessor identity.
    /// @param type The receiver or declaring construction.
    /// @param boundProperty The selected property, not another member with the same name.
    /// @param property The property in the effective construction.
    /// @param declaringType The effective declaring construction.
    /// @returns Whether the bound property was found.
    func TryGetPropertyWithOwner(
        type TypeSymbol,
        boundProperty PropertySymbol,
        @NotNullWhen(true) out property PropertySymbol?,
        @NotNullWhen(true) out declaringType TypeSymbol?
    ) bool {
        var type = type
        var visited HashSet[TypeParameterSymbol]? = nil
        while type is TypeParameterSymbol parameter && parameter.ConstraintReferenceType is {} constraint {
            visited ??= HashSet[TypeParameterSymbol]()
            if !visited.Add(parameter) {
                break
            }
            type = constraint
        }
        let owners IEnumerable[TypeSymbol] = switch type {
            case aggregate is StructSymbol: cast[IEnumerable[TypeSymbol]](aggregate.GetHierarchy())
            case contract is InterfaceSymbol: cast[IEnumerable[TypeSymbol]](contract.SelfAndAllBaseInterfaces())
            default: ImmutableArray[TypeSymbol].Empty
        }
        for owner in owners {
            var candidates IEnumerable[PropertySymbol]
            if owner is StructSymbol aggregate {
                candidates = if boundProperty.IsStatic {
                    aggregate.StaticProperties
                } else {
                    aggregate.Properties
                }
            } else if owner is InterfaceSymbol contract {
                contract.EnsureMembersResolved()
                candidates = (contract.Definition ?? contract).Properties
            } else {
                continue
            }
            for candidate in candidates {
                if object.ReferenceEquals(candidate, boundProperty) ||
                    (
                        boundProperty.GetterSymbol != nil && object.ReferenceEquals(
                            candidate.GetterSymbol,
                            boundProperty.GetterSymbol
                        )
                    ) ||
                    (
                        boundProperty.SetterSymbol != nil && object.ReferenceEquals(
                            candidate.SetterSymbol,
                            boundProperty.SetterSymbol
                        )
                    ) {
                    property = candidate
                    declaringType = owner
                    return true
                }
            }
            if !boundProperty.IsStatic && owner is StructSymbol inheritedOwner {
                for candidate in inheritedOwner.InheritedPositionalProperties {
                    if object.ReferenceEquals(candidate, boundProperty) ||
                        (
                            boundProperty.MetadataMember != nil && object.ReferenceEquals(
                                candidate.MetadataMember,
                                boundProperty.MetadataMember
                            )
                        ) ||
                        (
                            boundProperty.ImportedMember != nil &&
                                candidate.ImportedMember == boundProperty.ImportedMember
                        ) {
                        property = candidate
                        if candidate.MetadataMember is MetadataPropertySymbol metaProp &&
                            GetNearestImportedBase(inheritedOwner) is {} nearestMetaBase &&
                            MatchesMetadataDeclaringType(nearestMetaBase, metaProp.Owner) {
                            declaringType = nearestMetaBase
                        } else if candidate.ImportedMember is System.Reflection.PropertyInfo importedProp &&
                            importedProp.DeclaringType is Type declaringClr &&
                            GetNearestImportedBase(inheritedOwner) is {} importedBase &&
                            MatchesLegacyDeclaringType(importedBase, declaringClr) {
                            declaringType = importedBase
                        } else {
                            declaringType = ResolveInheritedPropertyOwner(inheritedOwner, candidate)
                        }
                        return true
                    }
                }
            }
        }
        if boundProperty.MetadataMember is MetadataPropertySymbol boundMetaProp {
            if type is StructSymbol typeStruct &&
                typeStruct.ImportedBaseType is {} typeImportedBase &&
                MatchesMetadataDeclaringType(typeImportedBase, boundMetaProp.Owner) {
                property = boundProperty
                declaringType = typeImportedBase
                return true
            }
            if MatchesMetadataDeclaringType(type, boundMetaProp.Owner) {
                property = boundProperty
                declaringType = type
                return true
            }
        }
        if boundProperty.ImportedMember is System.Reflection.PropertyInfo boundClrProp &&
            boundClrProp.DeclaringType is Type boundDeclaringClr {
            if type is StructSymbol typeStruct &&
                typeStruct.ImportedBaseType is {} typeImportedBase &&
                MatchesLegacyDeclaringType(typeImportedBase, boundDeclaringClr) {
                property = boundProperty
                declaringType = typeImportedBase
                return true
            }
            if MatchesLegacyDeclaringType(type, boundDeclaringClr) {
                property = boundProperty
                declaringType = type
                return true
            }
        }
        property = nil
        declaringType = nil
        return false
    }

    private func MatchesMetadataDeclaringType(candidate TypeSymbol, expectedOwner MetadataTypeSymbol) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(candidate)
        if bare is MetadataTypeSymbol md {
            return MetadataTypeSymbolQueries.AreSameDefinition(md, expectedOwner)
        }
        if bare is ConstructedMetadataTypeSymbol con {
            return MetadataTypeSymbolQueries.AreSameDefinition(con.Definition, expectedOwner)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var legacyClr) &&
            MetadataTypeSymbolQueries.MetadataDefinitionMatchesReflectionType(
                expectedOwner,
                if legacyClr.IsGenericType {
                    legacyClr.GetGenericTypeDefinition()
                } else {
                    legacyClr
                }
            )
    }

    private func MatchesLegacyDeclaringType(candidate TypeSymbol, declaringClr Type) bool {
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(candidate, out var candidateClr) {
            return ClrTypeUtilities.AreSame(candidateClr, declaringClr)
        }
        return MetadataTypeSymbolQueries.OwnerTypeMatchesReflectionType(candidate, declaringClr)
    }

    /// Issue #4874: resolves an accessible inherited instance property that a derived
    /// `data class` positional parameter reuses instead of synthesizing a duplicate property.
    internal func TryGetInheritedDataPositionalProperty(
        type StructSymbol,
        name string,
        @NotNullWhen(true) out property PropertySymbol?,
        out declaringType StructSymbol?
    ) bool {
        property = nil
        declaringType = nil
        if !type.IsData || !type.IsClass {
            return false
        }
        for parameter in type.PrimaryConstructorParameters {
            if parameter.Name == name {
                return TryGetInheritedDataPositionalProperty(type, parameter, out property, out declaringType)
            }
        }
        return false
    }

    private class TypeSymbolPairReferenceComparer : IEqualityComparer[(TypeSymbol, TypeSymbol)] {
        shared {
            let Instance TypeSymbolPairReferenceComparer = TypeSymbolPairReferenceComparer()
        }

        func Equals(x(TypeSymbol, TypeSymbol), y(TypeSymbol, TypeSymbol)) bool ->
        object.ReferenceEquals(x.Item1, y.Item1) && object.ReferenceEquals(x.Item2, y.Item2)

        func GetHashCode(obj(TypeSymbol, TypeSymbol)) int32 ->
        HashCode.Combine(RuntimeHelpers.GetHashCode(obj.Item1), RuntimeHelpers.GetHashCode(obj.Item2))
    }

    internal func ArePositionalRuntimeTypesEquivalent(left TypeSymbol?, right TypeSymbol?) bool {
        var visits = 0
        var memo Dictionary[(TypeSymbol, TypeSymbol), bool]? = nil
        return ArePositionalRuntimeTypesEquivalentCore(left, right, depth: 0, &visits, &memo)
    }

    private func ArePositionalRuntimeTypesEquivalentCore(
        left TypeSymbol?,
        right TypeSymbol?,
        depth int32,
        ref visits int32,
        ref memo Dictionary[(TypeSymbol, TypeSymbol), bool]?
    ) bool {
        if object.ReferenceEquals(left, right) {
            return true
        }
        if left == nil || right == nil || depth >= MetadataTypeSymbolQueries.MaxExactProjectionDepth {
            return false
        }
        if memo != nil && memo.TryGetValue((left, right), out var cached) {
            return cached
        }
        visits++
        if memo == nil && visits > 16 {
            memo = Dictionary[(TypeSymbol, TypeSymbol), bool](TypeSymbolPairReferenceComparer.Instance)
        }
        let result = ArePositionalRuntimeTypesEquivalentUncached(left, right, depth, &visits, &memo)
        if memo != nil {
            memo[(left, right)] = result
        }
        return result
    }

    private func ArePositionalRuntimeTypesEquivalentUncached(
        left TypeSymbol,
        right TypeSymbol,
        depth int32,
        ref visits int32,
        ref memo Dictionary[(TypeSymbol, TypeSymbol), bool]?
    ) bool {
        let bareLeft = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left.StripToBareShape()) ??
            left.StripToBareShape()
        let bareRight = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right.StripToBareShape()) ??
            right.StripToBareShape()
        if bareLeft is MetadataTypeSymbol leftMeta && bareRight is MetadataTypeSymbol rightMeta {
            return MetadataTypeSymbolQueries.AreSameDefinition(leftMeta, rightMeta)
        }
        if bareLeft is ConstructedMetadataTypeSymbol leftCon && bareRight is ConstructedMetadataTypeSymbol rightCon {
            if !MetadataTypeSymbolQueries.AreSameDefinition(leftCon.Definition, rightCon.Definition) ||
                leftCon.TypeArguments.Length != rightCon.TypeArguments.Length {
                return false
            }
            for var i = 0; i < leftCon.TypeArguments.Length; i++ {
                if !ArePositionalRuntimeTypesEquivalentCore(
                    leftCon.TypeArguments[i],
                    rightCon.TypeArguments[i],
                    depth + 1,
                    &visits,
                    &memo
                ) {
                    return false
                }
            }
            return true
        }
        if bareLeft is MetadataArrayTypeSymbol leftMetaArr && bareRight is MetadataArrayTypeSymbol rightMetaArr {
            return leftMetaArr.IsVector == rightMetaArr.IsVector &&
                ArePositionalRuntimeTypesEquivalentCore(
                    leftMetaArr.ElementType,
                    rightMetaArr.ElementType,
                    depth + 1,
                    &visits,
                    &memo
                )
        }
        if bareLeft is MetadataArrayTypeSymbol leftMetaSlice &&
            leftMetaSlice.IsVector &&
            bareRight is SliceTypeSymbol rightSlice {
            return ArePositionalRuntimeTypesEquivalentCore(
                leftMetaSlice.ElementType,
                rightSlice.ElementType,
                depth + 1,
                &visits,
                &memo
            )
        }
        if bareLeft is SliceTypeSymbol leftSlice &&
            bareRight is MetadataArrayTypeSymbol rightMetaSlice &&
            rightMetaSlice.IsVector {
            return ArePositionalRuntimeTypesEquivalentCore(
                leftSlice.ElementType,
                rightMetaSlice.ElementType,
                depth + 1,
                &visits,
                &memo
            )
        }
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(left, right) {
            return true
        }
        if bareLeft is ImportedTypeSymbol leftImported && bareRight is ImportedTypeSymbol rightImported {
            let leftOpen = leftImported.OpenDefinition ??
                (
                    if leftImported.Type is {IsGenericType: true} leftClr && !leftClr.IsGenericTypeDefinition {
                        leftClr.GetGenericTypeDefinition()
                    } else {
                        default(Type?)
                    }
                )
            let rightOpen = rightImported.OpenDefinition ??
                (
                    if rightImported.Type is {IsGenericType: true} rightClr && !rightClr.IsGenericTypeDefinition {
                        rightClr.GetGenericTypeDefinition()
                    } else {
                        default(Type?)
                    }
                )
            if leftOpen != nil && rightOpen != nil && ClrTypeUtilities.AreSame(leftOpen, rightOpen) {
                let leftPositions = left.GetElementPositions()
                let rightPositions = right.GetElementPositions()
                if leftPositions.Length == rightPositions.Length && leftPositions.Length > 0 {
                    for var i = 0; i < leftPositions.Length; i++ {
                        if !ArePositionalRuntimeTypesEquivalentCore(
                            leftPositions[i],
                            rightPositions[i],
                            depth + 1,
                            &visits,
                            &memo
                        ) {
                            return false
                        }
                    }
                    return true
                }
            }
        }
        if bareLeft is ChannelTypeSymbol leftChannel &&
            bareRight is ChannelTypeSymbol rightChannel &&
            leftChannel.Direction != rightChannel.Direction {
            return false
        }
        if bareLeft is ArrayTypeSymbol leftArray &&
            bareRight is ArrayTypeSymbol rightArray &&
            leftArray.Length != rightArray.Length {
            return false
        }
        if bareLeft is RectangularArrayTypeSymbol leftRectangular &&
            bareRight is RectangularArrayTypeSymbol rightRectangular &&
            leftRectangular.Rank != rightRectangular.Rank {
            return false
        }
        if bareLeft is FunctionTypeSymbol leftFunction &&
            bareRight is FunctionTypeSymbol rightFunction &&
            !leftFunction.IsVariadic.SequenceEqual(rightFunction.IsVariadic) {
            return false
        }
        let leftElemPositions = left.GetElementPositions()
        let rightElemPositions = right.GetElementPositions()
        if bareLeft.GetType() == bareRight.GetType() &&
            leftElemPositions.Length == rightElemPositions.Length &&
            leftElemPositions.Length > 0 &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(bareLeft, out var bareLeftClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(bareRight, out var bareRightClr) && ClrTypeUtilities.AreSame(
            bareLeftClr,
            bareRightClr
        ) {
            for var i = 0; i < leftElemPositions.Length; i++ {
                if !ArePositionalRuntimeTypesEquivalentCore(
                    leftElemPositions[i],
                    rightElemPositions[i],
                    depth + 1,
                    &visits,
                    &memo
                ) {
                    return false
                }
            }
            return true
        }
        return false
    }

    internal func PositionalTypeSatisfiedByInheritedGetter(
        source TypeSymbol,
        target TypeSymbol,
        allowTopLevelWidening bool = true
    ) bool {
        if !ArePositionalRuntimeTypesEquivalent(source, target) {
            return false
        }
        let sourceRef = source.ReferenceNullability
        let targetRef = target.ReferenceNullability
        if sourceRef != targetRef {
            let isSafeWidening = allowTopLevelWidening &&
                targetRef == ReferenceNullabilityKind.Nullable &&
                (sourceRef == ReferenceNullabilityKind.NotNull || sourceRef == ReferenceNullabilityKind.Platform)
            if !isSafeWidening {
                return false
            }
        }
        let bareSource = source.StripToBareShape()
        let bareTarget = target.StripToBareShape()
        if bareSource is FunctionTypeSymbol sourceFn && bareTarget is FunctionTypeSymbol targetFn {
            if sourceFn.ParameterTypes.Length != targetFn.ParameterTypes.Length {
                return false
            }
            for var i = 0; i < sourceFn.ParameterTypes.Length; i++ {
                if !PositionalTypeSatisfiedByInheritedGetter(
                    targetFn.ParameterTypes[i],
                    sourceFn.ParameterTypes[i],
                    allowTopLevelWidening: allowTopLevelWidening
                ) {
                    return false
                }
            }
            return object.ReferenceEquals(sourceFn.ReturnType, TypeSymbol.Void) ||
                PositionalTypeSatisfiedByInheritedGetter(
                    sourceFn.ReturnType,
                    targetFn.ReturnType,
                    allowTopLevelWidening: allowTopLevelWidening
                )
        }
        let isTuplePair = bareSource is TupleTypeSymbol && bareTarget is TupleTypeSymbol
        let sourcePositions = source.GetElementPositions()
        let targetPositions = target.GetElementPositions()
        if sourcePositions.Length != targetPositions.Length {
            return false
        }
        for var i = 0; i < sourcePositions.Length; i++ {
            if !PositionalTypeSatisfiedByInheritedGetter(
                sourcePositions[i],
                targetPositions[i],
                allowTopLevelWidening: allowTopLevelWidening && isTuplePair
            ) {
                return false
            }
        }
        return true
    }

    internal func TryGetInheritedDataPositionalProperty(
        type StructSymbol,
        parameter ParameterSymbol,
        @NotNullWhen(true) out property PropertySymbol?,
        out declaringType StructSymbol?
    ) bool {
        property = nil
        declaringType = nil
        if !type.IsData || !type.IsClass {
            return false
        }
        if type.BaseClass is {} baseClass {
            for ancestor in GetHierarchy(baseClass) {
                for field in ancestor.Fields {
                    if !field.IsStatic && field.Name == parameter.Name {
                        return false
                    }
                }
                for candidate in ancestor.Properties {
                    if candidate.IsStatic ||
                        candidate.IsIndexer ||
                        candidate.HasExplicitInterfaceClause ||
                        candidate.Name != parameter.Name {
                        continue
                    }
                    if IsSourcePropertyVisibleFromDerived(candidate, ancestor, type) &&
                        ArePositionalRuntimeTypesEquivalent(candidate.Type, parameter.Type) {
                        property = candidate
                        declaringType = ancestor
                        return true
                    }
                    return false
                }
                for candidate in ancestor.InheritedPositionalProperties {
                    if candidate.Name != parameter.Name {
                        continue
                    }
                    if ArePositionalRuntimeTypesEquivalent(candidate.Type, parameter.Type) {
                        property = candidate
                        declaringType = ResolveInheritedPropertyOwner(ancestor, candidate)
                        return true
                    }
                    return false
                }
            }
        }
        for candidate in type.InheritedPositionalProperties {
            if candidate.Name != parameter.Name {
                continue
            }
            if ArePositionalRuntimeTypesEquivalent(candidate.Type, parameter.Type) {
                property = candidate
                declaringType = ResolveInheritedPropertyOwner(type, candidate)
                return true
            }
            return false
        }
        return false
    }

    internal func ResolveInheritedPropertyOwner(owner StructSymbol, property PropertySymbol) StructSymbol {
        var importedBase TypeSymbol? = nil
        for current in GetHierarchy(owner) {
            if current.ImportedBaseType is {} candidateBase {
                importedBase = candidateBase
                break
            }
        }
        if importedBase is StructSymbol importedStruct {
            for ancestor in GetHierarchy(importedStruct) {
                if ancestor.Properties.Any(
                    (candidate PropertySymbol) -> !candidate.HasExplicitInterfaceClause &&
                        candidate.Name == property.Name
                ) {
                    return ancestor
                }
            }
            if property.ImportedMember is not System.Reflection.PropertyInfo {
                return importedStruct
            }
        }
        if property.MetadataMember is MetadataPropertySymbol metaProp {
            let declaringMetaType = metaProp.Owner
            if MatchesMetadataDeclaringType(owner, declaringMetaType) {
                return owner
            }
            if importedBase is StructSymbol importedBaseStruct &&
                MatchesMetadataDeclaringType(importedBaseStruct, declaringMetaType) {
                return importedBaseStruct
            }
            let exactDeclaringMeta = if importedBase != nil {
                ResolveMetadataDeclaringOwner(importedBase, declaringMetaType)
            } else {
                cast[TypeSymbol](declaringMetaType)
            }
            let declaringOwner = StructSymbol(
                name: declaringMetaType.Name,
                fields: ImmutableArray[FieldSymbol].Empty,
                accessibility: Accessibility.Public,
                declaration: nil,
                packageName: declaringMetaType.Namespace,
                isData: false,
                isInline: false,
                isClass: !declaringMetaType.Kinds.IsValueType,
                primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
                isOpen: !declaringMetaType.Kinds.IsSealed,
                baseClass: nil,
                clrType: nil
            )
            declaringOwner.SetImportedBaseType(exactDeclaringMeta)
            return declaringOwner
        }
        if property.ImportedMember is System.Reflection.PropertyInfo importedProp &&
            importedProp.DeclaringType is Type declaringClrType {
            if MatchesLegacyDeclaringType(owner, declaringClrType) {
                return owner
            }
            if importedBase is StructSymbol importedBaseStruct &&
                MatchesLegacyDeclaringType(importedBaseStruct, declaringClrType) {
                return importedBaseStruct
            }
            let declaringOwner = StructSymbol(
                name: declaringClrType.Name,
                fields: ImmutableArray[FieldSymbol].Empty,
                accessibility: Accessibility.Public,
                declaration: nil,
                packageName: declaringClrType.Namespace ?? string.Empty,
                isData: false,
                isInline: false,
                isClass: !declaringClrType.IsValueType,
                primaryConstructorParameters: ImmutableArray[ParameterSymbol].Empty,
                isOpen: !declaringClrType.IsSealed,
                baseClass: nil,
                clrType: declaringClrType
            )
            if importedBase != nil {
                declaringOwner.SetImportedBaseType(importedBase)
            }
            return declaringOwner
        }
        return owner
    }

    internal func ResolveInheritedDataPositionalProperty(
        type StructSymbol,
        parameter ParameterSymbol,
        references ReferenceResolver?,
        @NotNullWhen(true) out property PropertySymbol?,
        out declaringType StructSymbol?,
        consumerAssemblyName string? = nil,
        hasExplicitConsumerAssemblyName bool = false
    ) bool {
        property = nil
        declaringType = nil
        if !type.IsData || !type.IsClass {
            return false
        }
        if type.BaseClass is {} baseClass {
            for ancestor in GetHierarchy(baseClass) {
                for field in ancestor.Fields {
                    if !field.IsStatic && field.Name == parameter.Name {
                        return false
                    }
                }
                for candidate in ancestor.Properties {
                    if candidate.IsStatic ||
                        candidate.IsIndexer ||
                        candidate.HasExplicitInterfaceClause ||
                        candidate.Name != parameter.Name {
                        continue
                    }
                    if IsSourcePropertyVisibleFromDerived(candidate, ancestor, type) &&
                        ArePositionalRuntimeTypesEquivalent(candidate.Type, parameter.Type) {
                        property = candidate
                        declaringType = ancestor
                        return true
                    }
                    return false
                }
                for candidate in ancestor.InheritedPositionalProperties {
                    if candidate.Name != parameter.Name {
                        continue
                    }
                    if ArePositionalRuntimeTypesEquivalent(candidate.Type, parameter.Type) {
                        property = candidate
                        declaringType = ResolveInheritedPropertyOwner(ancestor, candidate)
                        return true
                    }
                    return false
                }
            }
        }
        for current in GetHierarchy(type) {
            if current.ImportedBaseType is not{} importedBase {
                continue
            }
            let effectiveConsumer = if hasExplicitConsumerAssemblyName {
                consumerAssemblyName
            } else {
                consumerAssemblyName ?? references?.CurrentAssemblyName
            }
            let bareImported = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(importedBase)
            if bareImported is {} nonNullImported &&
                (nonNullImported is MetadataTypeSymbol || nonNullImported is ConstructedMetadataTypeSymbol) {
                if TryResolveInheritedMetadataPositionalProperty(
                    nonNullImported,
                    parameter,
                    effectiveConsumer,
                    out property
                ) {
                    declaringType = nil
                    return true
                }
                return false
            }
            var clrCurrent Type? = MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(importedBase)
            while clrCurrent != nil {
                let includeInternal = references != nil && references.CanAccessInternalMembers(
                    clrCurrent.Assembly,
                    effectiveConsumer
                )
                let declaredFlags = System.Reflection.BindingFlags.Instance |
                System.Reflection.BindingFlags.Public |
                System.Reflection.BindingFlags.NonPublic |
                System.Reflection.BindingFlags.DeclaredOnly
                for clrField in ClrTypeUtilities.SafeGetFields(clrCurrent, declaredFlags) {
                    if clrField.Name == parameter.Name {
                        return false
                    }
                }
                for clrProp in ClrTypeUtilities.SafeGetProperties(clrCurrent, declaredFlags) {
                    if clrProp.Name != parameter.Name || clrProp.GetIndexParameters().Length != 0 {
                        continue
                    }
                    let getter = clrProp.GetGetMethod(nonPublic: true)
                    if getter == nil || getter.IsStatic || !IsClrAccessorVisibleFromDerived(getter, includeInternal) {
                        return false
                    }
                    let clrPropertyType = MemberLookup.GetClrPropertyTypeSymbol(importedBase, clrProp)
                    let effectiveClrPropertyType = if clrPropertyType is ByRefTypeSymbol byRefProp {
                        byRefProp.PointeeType
                    } else {
                        clrPropertyType
                    }
                    if !ArePositionalRuntimeTypesEquivalent(effectiveClrPropertyType, parameter.Type) {
                        return false
                    }
                    let getterAcc = MapClrAccessorAccessibility(getter, includeInternal)
                    let rawSetter = clrProp.GetSetMethod(nonPublic: true)
                    let visibleSetter = if rawSetter != nil &&
                        !rawSetter.IsStatic &&
                        IsClrAccessorVisibleFromDerived(rawSetter, includeInternal) {
                        rawSetter
                    } else {
                        default(System.Reflection.MethodInfo?)
                    }
                    let setterAcc = if visibleSetter == nil {
                        getterAcc
                    } else {
                        MapClrAccessorAccessibility(visibleSetter, includeInternal)
                    }
                    let propAcc = if getterAcc == Accessibility.Public || setterAcc == Accessibility.Public {
                        Accessibility.Public
                    } else if getterAcc == Accessibility.Protected || setterAcc == Accessibility.Protected {
                        Accessibility.Protected
                    } else {
                        Accessibility.Internal
                    }
                    let synthesized = PropertySymbol(
                        parameter.Name,
                        effectiveClrPropertyType,
                        propAcc,
                        hasGetter: true,
                        hasSetter: visibleSetter != nil,
                        isAutoProperty: false,
                        isVirtual: getter.IsVirtual,
                        isOverride: ClrTypeUtilities.SafeIsOverride(getter),
                        isInitOnly: visibleSetter != nil && ImportedTypeSymbol.IsInitOnlySetter(visibleSetter),
                        getterAccessibility: getterAcc,
                        setterAccessibility: setterAcc,
                        metadataIsAbstract: getter.IsAbstract
                    ){ReturnRefKind = RefCapabilities.GetReturnRefKind(clrProp)}
                    synthesized.ImportedMember = clrProp
                    property = synthesized
                    declaringType = nil
                    return true
                }
                clrCurrent = clrCurrent.BaseType
            }
        }
        return false
    }

    private func IsSourcePropertyVisibleFromDerived(
        property PropertySymbol,
        declaringType StructSymbol,
        derivedType StructSymbol
    ) bool -> property.HasGetter &&
        property.Accessibility != Accessibility.Private &&
        property.GetterAccessibility != Accessibility.Private &&
        AccessibilityChecker.IsAccessibleFromType(property.Accessibility, declaringType, derivedType) &&
        AccessibilityChecker.IsAccessibleFromType(property.GetterAccessibility, declaringType, derivedType)

    private func IsImportedAccessibilityVisibleFromDerived(
        accessibility Accessibility,
        includeInternal bool
    ) bool -> accessibility == Accessibility.Public ||
        accessibility == Accessibility.Protected ||
        (includeInternal && accessibility == Accessibility.Internal)

    private func TryResolveInheritedMetadataPositionalProperty(
        importedBase TypeSymbol,
        parameter ParameterSymbol,
        effectiveConsumer string?,
        @NotNullWhen(true) out property PropertySymbol?
    ) bool {
        property = nil
        if !MetadataTypeSymbolQueries.TryGetOwnerImageSet(importedBase, out var imageSet) {
            return false
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, importedBase)
        var visited HashSet[MetadataTypeSymbol]? = nil
        var current TypeSymbol? = importedBase
        var steps = 0
        while current != nil && steps < MetadataTypeSymbolQueries.MaxExactProjectionDepth {
            let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
            var currentDef MetadataTypeSymbol? = nil
            var currentArgs = ImmutableArray[TypeSymbol].Empty
            if bare is ConstructedMetadataTypeSymbol con {
                currentDef = con.Definition
                currentArgs = con.TypeArguments
            } else if bare is MetadataTypeSymbol md {
                currentDef = md
            }
            if currentDef == nil {
                break
            }
            if visited != nil && !visited.Add(currentDef) {
                break
            }
            steps++
            if visited == nil && steps > 16 {
                visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
                visited.Add(currentDef)
            }
            let includeInternal = currentDef.Module.GrantsInternalAccessTo(effectiveConsumer)
            for metaField in currentDef.GetFields(parameter.Name) {
                if (metaField.Flags & FieldAttributes.Static) == 0 {
                    return false
                }
            }
            for metaProp in currentDef.GetProperties(parameter.Name) {
                if !metaProp.Signature.Parameters.IsEmpty {
                    continue
                }
                if metaProp.Getter.IsNil {
                    return false
                }
                let getterSym = currentDef.Module.GetMethodSymbol(metaProp.Getter)
                if (getterSym.Flags & MethodAttributes.Static) != 0 ||
                    !IsMetadataAccessorVisibleFromDerived(getterSym.Flags, includeInternal) {
                    return false
                }
                let appliedPropType = MetadataNullability.ApplyPropertyType(metaProp, currentArgs, context)
                let tupleNames = MemberLookupHandleQueries.ReadMetadataTupleElementNames(
                    currentDef.Module,
                    metaProp.Handle
                )
                let metaPropType = MemberLookupHandleQueries.ApplyMetadataTupleElementNames(
                    imageSet,
                    appliedPropType,
                    metaProp.Signature.ReturnType,
                    tupleNames,
                    context,
                    preserveModifiers: true
                )
                let strippedPropType = MetadataModifiers.Strip(metaPropType)
                let effectivePropType = if strippedPropType is ByRefTypeSymbol byRefProp {
                    byRefProp.PointeeType
                } else {
                    strippedPropType
                }
                if !ArePositionalRuntimeTypesEquivalent(effectivePropType, parameter.Type) {
                    return false
                }
                let getterAcc = MapMetadataAccessorAccessibility(getterSym.Flags, includeInternal)
                var visibleSetter MetadataMethodSymbol? = nil
                if !metaProp.Setter.IsNil {
                    let rawSetter = currentDef.Module.GetMethodSymbol(metaProp.Setter)
                    if (rawSetter.Flags & MethodAttributes.Static) == 0 &&
                        IsMetadataAccessorVisibleFromDerived(rawSetter.Flags, includeInternal) {
                        visibleSetter = rawSetter
                    }
                }
                let setterAcc = if visibleSetter == nil {
                    getterAcc
                } else {
                    MapMetadataAccessorAccessibility(visibleSetter.Flags, includeInternal)
                }
                let propAcc = if getterAcc == Accessibility.Public || setterAcc == Accessibility.Public {
                    Accessibility.Public
                } else if getterAcc == Accessibility.Protected || setterAcc == Accessibility.Protected {
                    Accessibility.Protected
                } else {
                    Accessibility.Internal
                }
                let returnRefKind = DeclarationBinderHandleQueries.GetMetadataPropertyReturnRefKind(
                    metaProp,
                    metaPropType
                )
                let isInitOnly = visibleSetter != nil && DeclarationBinderHandleQueries.IsMetadataInitOnlySetter(
                    visibleSetter
                )
                let isVirtual = (getterSym.Flags & MethodAttributes.Virtual) != 0
                let isOverride = isVirtual && (getterSym.Flags & MethodAttributes.NewSlot) == 0
                let isAbstract = (getterSym.Flags & MethodAttributes.Abstract) != 0
                let synthesized = PropertySymbol(
                    parameter.Name,
                    effectivePropType,
                    propAcc,
                    hasGetter: true,
                    hasSetter: visibleSetter != nil,
                    isAutoProperty: false,
                    isVirtual: isVirtual,
                    isOverride: isOverride,
                    isInitOnly: isInitOnly,
                    getterAccessibility: getterAcc,
                    setterAccessibility: setterAcc,
                    metadataIsAbstract: isAbstract
                ){ReturnRefKind = returnRefKind}
                synthesized.MetadataMember = metaProp
                property = synthesized
                return true
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, bare!!, context)
        }
        return false
    }

    private func IsMetadataAccessorVisibleFromDerived(flags MethodAttributes, includeInternal bool) bool {
        let access = flags & MethodAttributes.MemberAccessMask
        return access == MethodAttributes.Public ||
            access == MethodAttributes.Family ||
            access == MethodAttributes.FamORAssem ||
            (includeInternal && (access == MethodAttributes.Assembly || access == MethodAttributes.FamANDAssem))
    }

    private func MapMetadataAccessorAccessibility(flags MethodAttributes, includeInternal bool) Accessibility {
        let access = flags & MethodAttributes.MemberAccessMask
        if access == MethodAttributes.Public {
            return Accessibility.Public
        }
        if access == MethodAttributes.FamORAssem && includeInternal {
            return Accessibility.Internal
        }
        if access == MethodAttributes.Family ||
            access == MethodAttributes.FamORAssem ||
            access == MethodAttributes.FamANDAssem {
            return Accessibility.Protected
        }
        return Accessibility.Internal
    }

    internal func ResolveMetadataDeclaringOwner(importedBase TypeSymbol, expectedOwner MetadataTypeSymbol) TypeSymbol {
        if !MetadataTypeSymbolQueries.TryGetOwnerImageSet(importedBase, out var imageSet) {
            return expectedOwner
        }
        let context = MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, importedBase)
        var visited HashSet[MetadataTypeSymbol]? = nil
        var current TypeSymbol? = importedBase
        var steps = 0
        while current != nil && steps < MetadataTypeSymbolQueries.MaxExactProjectionDepth {
            let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
            let currentDef = switch bare {
                case md is MetadataTypeSymbol: md
                case con is ConstructedMetadataTypeSymbol: con.Definition
                default: default(MetadataTypeSymbol?)
            }
            if currentDef == nil {
                break
            }
            if MetadataTypeSymbolQueries.AreSameDefinition(currentDef, expectedOwner) {
                return bare!!
            }
            if visited != nil && !visited.Add(currentDef) {
                break
            }
            steps++
            if visited == nil && steps > 16 {
                visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
                visited.Add(currentDef)
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, bare!!, context)
        }
        return expectedOwner
    }

    private func IsClrAccessorVisibleFromDerived(
        accessor System.Reflection.MethodInfo,
        includeInternal bool
    ) bool -> accessor.IsPublic ||
        accessor.IsFamily ||
        accessor.IsFamilyOrAssembly ||
        (includeInternal && (accessor.IsAssembly || accessor.IsFamilyAndAssembly))

    private func MapClrAccessorAccessibility(
        accessor System.Reflection.MethodInfo,
        includeInternal bool
    ) Accessibility -> if accessor.IsPublic {
        Accessibility.Public
    } else if accessor.IsFamilyOrAssembly && includeInternal {
        Accessibility.Internal
    } else if accessor.IsFamily || accessor.IsFamilyOrAssembly || accessor.IsFamilyAndAssembly {
        Accessibility.Protected
    } else {
        Accessibility.Internal
    }

    /// Issue #2150: tries to find a data-class positional (primary-constructor)
    /// parameter named [`name`](paramref) on [`type`](paramref) or any
    /// class in its base chain. Positional parameters are materialized as public
    /// instance fields (not (cref:StructSymbol.Properties)), yet — like a
    /// C# record's positional property — they satisfy a matching interface
    /// property contract. The base-chain walk is this-first, mirroring
    /// (cref:TryGetProperty(TypeSymbol, string, out PropertySymbol)) and
    /// issue #1066 semantics.
    /// @param type The type to resolve against.
    /// @param name The parameter name.
    /// @param parameter The found positional parameter on success.
    /// @returns True if found.
    func TryGetPrimaryConstructorParameter(
        type TypeSymbol,
        name string,
        @NotNullWhen(true) out parameter ParameterSymbol?
    ) bool {
        if type is StructSymbol structSymbol {
            for c in GetHierarchy(structSymbol) {
                if c.PrimaryConstructorParameters.IsDefaultOrEmpty {
                    continue
                }
                for p in c.PrimaryConstructorParameters {
                    if p.Name == name {
                        parameter = p
                        return true
                    }
                }
            }
        }
        parameter = nil
        return false
    }

    /// Tries to find a static property named [`name`](paramref) on [`type`](paramref).
    /// @param type The type to resolve against.
    /// @param name The property name.
    /// @param property The found property on success.
    /// @returns True if found.
    func TryGetStaticProperty(type TypeSymbol, name string, @NotNullWhen(true) out property PropertySymbol?) bool {
        if type is StructSymbol structSymbol {
            for p in structSymbol.StaticProperties {
                if !p.HasExplicitInterfaceClause && p.Name == name {
                    property = p
                    return true
                }
            }
        }
        property = nil
        return false
    }

    /// Tries to find an inherited static property and its effective declaring type.
    /// @param type The source type used to qualify the property.
    /// @param name The property name.
    /// @param property The property in the effective owner context.
    /// @param declaringType The effective declaring construction.
    /// @returns Whether a property was found.
    func TryGetStaticPropertyIncludingInherited(
        type StructSymbol,
        name string,
        @NotNullWhen(true) out property PropertySymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        for c in GetHierarchy(type) {
            let effective = ResolveStaticMemberOwner(type, c)
            if TryGetStaticProperty(effective, name, out property) {
                if !object.ReferenceEquals(c, type) && property.Accessibility == Accessibility.Private {
                    break
                }
                declaringType = effective
                return true
            }
            if DeclaresAnyStaticMember(c, name) {
                break
            }
        }
        property = nil
        declaringType = nil
        return false
    }

    /// Tries to find an instance event named [`name`](paramref) on [`type`](paramref), walking the base
    /// chain.
    /// @param type The type to resolve against.
    /// @param name The event name.
    /// @param event The found event on success.
    /// @returns True if found.
    func TryGetEvent(type TypeSymbol, name string, @NotNullWhen(true) out event EventSymbol?) bool {
        if type is StructSymbol structSymbol {
            for c in GetHierarchy(structSymbol) {
                for e in c.Events {
                    if e.Name == name {
                        event = e
                        return true
                    }
                }
            }
        } else if type is InterfaceSymbol interfaceSymbol {
            // Issue #1006: walk base interfaces too.
            //
            // ADR-0149 follow-up (issue #2370): like Properties (see
            // InterfaceSymbol.TryResolveMembers's remarks — only
            // Methods/StaticMethods/PrivateMethods/StaticPrivateMethods are
            // substituted onto a CONSTRUCTED generic interface instance),
            // Events is never populated on a constructed instance either —
            // only the open Definition carries it. Resolve against
            // `iface.Definition ?? iface` (a no-op for a non-generic
            // interface) so a constructed generic interface receiver (e.g.
            // `IWatchable[int32]`) still finds its own event instead of
            // silently reporting "not found".
            for iface in interfaceSymbol.SelfAndAllBaseInterfaces() {
                let def = iface.Definition ?? iface
                def.EnsureMembersResolved()
                for e in def.Events {
                    if e.Name == name {
                        event = e
                        return true
                    }
                }
            }
        }
        event = nil
        return false
    }

    /// Tries to find an instance event named [`name`](paramref) on
    /// [`type`](paramref), walking the base chain, and reports the
    /// construction of the class that declares it as
    /// [`type`](paramref)'s hierarchy instantiates it
    /// (`GB[string]` for an event of `GB[T]` reached through
    /// `D : GB[string]`).
    /// @remarks Issue #4394: an accessibility check needs the declaring class, not the
    /// receiver's static type (a `private` event of a base is not
    /// accessible from the derived class). Issue #4391: the declaring
    /// construction also supplies the event's handler type with the class's
    /// type parameters replaced (`EventHandler[string]`, not
    /// `EventHandler[T]`).
    /// @param type The receiver's static type.
    /// @param name The event name.
    /// @param event The found event on success.
    /// @param declaringType The declaring class's construction on success.
    /// @returns True if found.
    func TryGetEvent(
        type StructSymbol,
        name string,
        @NotNullWhen(true) out event EventSymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        for c in GetHierarchy(type) {
            for e in c.Events {
                if e.Name == name {
                    event = e
                    declaringType = ResolveStaticMemberOwner(type, c)
                    return true
                }
            }
        }
        event = nil
        declaringType = nil
        return false
    }

    /// Tries to find a static event named [`name`](paramref) on [`type`](paramref).
    /// @param type The type to resolve against.
    /// @param name The event name.
    /// @param event The found event on success.
    /// @returns True if found.
    func TryGetStaticEvent(type TypeSymbol, name string, @NotNullWhen(true) out event EventSymbol?) bool {
        if type is StructSymbol structSymbol {
            for e in structSymbol.StaticEvents {
                if !e.HasExplicitInterfaceClause && e.Name == name {
                    event = e
                    return true
                }
            }
        }
        event = nil
        return false
    }

    /// Tries to find an inherited static event and its effective declaring type.
    /// @param type The source type used to qualify the event.
    /// @param name The event name.
    /// @param event The declared event.
    /// @param declaringType The effective declaring construction.
    /// @returns Whether an event was found.
    func TryGetStaticEventIncludingInherited(
        type StructSymbol,
        name string,
        @NotNullWhen(true) out event EventSymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        for c in GetHierarchy(type) {
            let effective = ResolveStaticMemberOwner(type, c)
            if TryGetStaticEvent(effective, name, out event) {
                if !object.ReferenceEquals(c, type) && event.Accessibility == Accessibility.Private {
                    break
                }
                declaringType = effective
                return true
            }
            if DeclaresAnyStaticMember(c, name) {
                break
            }
        }
        event = nil
        declaringType = nil
        return false
    }

    /// Resolves the base-class construction that owns a static member found
    /// through [`lookupType`](paramref).
    /// @param lookupType The source type used to qualify the member.
    /// @param declaredOwner The member's declared owner.
    /// @returns The owner construction in the lookup type's base chain.
    func ResolveStaticMemberOwner(lookupType StructSymbol, declaredOwner StructSymbol) StructSymbol {
        let declaredDefinition = declaredOwner.Definition ?? declaredOwner
        if !declaredDefinition.TypeParameters.IsDefaultOrEmpty {
            return lookupType.FindConstructedGenericBase(
                (candidate StructSymbol) -> {
                    return object.ReferenceEquals(candidate, declaredDefinition)
                }
            ) ??
                declaredOwner
        }
        for c in GetHierarchy(lookupType) {
            if object.ReferenceEquals(c.Definition ?? c, declaredDefinition) {
                return c
            }
        }
        return declaredOwner
    }

    /// Finds the nearest imported CLR base under a source class chain.
    /// @param type The source class whose chain is searched.
    /// @returns The imported base, or null.
    func GetNearestImportedBase(type StructSymbol) TypeSymbol? {
        for c in GetHierarchy(type) {
            if c.ImportedBaseType is {} importedBase && MetadataTypeSymbolQueries.IsImportedOrBuiltInType(
                importedBase
            ) {
                return importedBase
            }
        }
        return nil
    }

    /// ADR-0112: tries to find the FIRST instance method named [`name`](paramref)
    /// on [`type`](paramref), walking the base chain this-first (declaration order
    /// within each level). Mirrors (cref:StructSymbol.TryGetMethodIncludingInherited):
    /// instance methods only, no overload set, no statics. Used by user-operator
    /// resolution and duck-typed protocol probes (iterator, dispose).
    /// @param type The type to resolve against (user-defined struct/class only).
    /// @param name The method name.
    /// @param method The found method on success.
    /// @returns True if found.
    func TryGetMethodIncludingInherited(
        type TypeSymbol,
        name string,
        @NotNullWhen(true) out method FunctionSymbol?
    ) bool {
        if type is StructSymbol structSymbol {
            for c in GetHierarchy(structSymbol) {
                if c.TryGetMethod(name, out method) {
                    return true
                }
            }
        }
        method = nil
        return false
    }

    /// Issue #2377: tries to find the FIRST static method named [`name`](paramref)
    /// on [`type`](paramref), walking the base chain this-first (declaration order
    /// within each level). Mirrors (cref:TryGetMethodIncludingInherited) but
    /// searches (cref:StructSymbol.StaticMethods) instead of the instance
    /// bucket — used by user-defined operator resolution (Stream D), since a
    /// receiver-clause operator (`func (a T) operator ...`) now binds as a static,
    /// SpecialName `op_*` method on its owning struct/class rather than as an
    /// instance method, and an operator declared on an `open` base must still
    /// be found through a derived operand type.
    /// @param type The type to resolve against (user-defined struct/class only).
    /// @param name The method name.
    /// @param method The found method on success.
    /// @returns True if found.
    func TryGetStaticMethodIncludingInherited(
        type TypeSymbol,
        name string,
        @NotNullWhen(true) out method FunctionSymbol?
    ) bool -> TryGetStaticMethodIncludingInherited(type, name, out method, out _)

    /// Tries to find the first static method named [`name`](paramref) and
    /// returns the constructed type level that supplied it.
    /// @param type The type to resolve against.
    /// @param name The method name.
    /// @param method The found method on success.
    /// @param declaringType The matching type level in the receiver's constructed base chain.
    /// @returns True if found.
    func TryGetStaticMethodIncludingInherited(
        type TypeSymbol,
        name string,
        @NotNullWhen(true) out method FunctionSymbol?,
        @NotNullWhen(true) out declaringType StructSymbol?
    ) bool {
        if type is StructSymbol structSymbol {
            for c in GetHierarchy(structSymbol) {
                if c.TryGetStaticMethod(name, out method) {
                    declaringType = c
                    return true
                }
            }
        }
        method = nil
        declaringType = nil
        return false
    }

    internal func DeclaresAnyStaticMember(type StructSymbol, name string) bool {
        if type.TryGetStaticField(name, out _) {
            return true
        }
        for property in type.StaticProperties {
            if !property.HasExplicitInterfaceClause && property.Name == name {
                return true
            }
        }
        for event in type.StaticEvents {
            if !event.HasExplicitInterfaceClause && event.Name == name {
                return true
            }
        }
        for method in type.StaticMethods {
            if !method.HasExplicitInterfaceClause && method.Name == name {
                return true
            }
        }
        // Source headers expose declaration names before member contracts are bound.
        let declaration = (type.Definition ?? type).Declaration
        if declaration != nil && declaration.Fields.Any(
            (field FieldDeclarationSyntax) -> field.IsConst && field.Identifier.ValueText == name
        ) {
            return true
        }
        if declaration?.SharedBlock is {} sharedBlock {
            return sharedBlock.Fields.Any((field FieldDeclarationSyntax) -> field.Identifier.ValueText == name) ||
                sharedBlock.Properties.Any(
                    (property PropertyDeclarationSyntax) -> !property.HasExplicitInterfaceClause &&
                        property.Identifier.ValueText == name
                ) ||
                sharedBlock.Events.Any(
                    (event EventDeclarationSyntax) -> !event.HasExplicitInterfaceClause &&
                        event.Identifier.ValueText == name
                ) ||
                sharedBlock.Methods.Any(
                    (method FunctionDeclarationSyntax) -> !method.HasExplicitInterfaceClause &&
                        method.Identifier.ValueText == name
                )
        }
        return false
    }

    // Issue #4164: this used to be its own unguarded copy of the
    // hierarchy walk (`current = current.BaseClass` with no visited guard),
    // independently reachable from StructSymbol.GetHierarchy()'s (fixed by
    // #4162) via TryGetProperty/TryGetEvent during declaration-time
    // `override prop`/`override event` base-member lookup, before the
    // post-bind cycle detector (#973) has run — confirmed hanging (~13 GB
    // RSS in 6s) on a two-class base-class cycle with an `override prop` on
    // either side. Forwards to the single guarded walk instead of keeping a
    // second copy that can drift out of sync with its fix again.
    private func GetHierarchy(type StructSymbol) List[StructSymbol] -> type.GetHierarchy()

    private func EnumerateStructMembers(structSymbol StructSymbol, query MemberQuery) sequence[Symbol] {
        for c in GetHierarchy(structSymbol) {
            if (query.Kinds & MemberKinds.Field) != 0 {
                if query.IncludeInstance {
                    for f in c.Fields {
                        yield f
                    }
                }
                if query.IncludeStatic {
                    for f in c.StaticFields {
                        yield f
                    }
                }
            }
            if (query.Kinds & MemberKinds.Property) != 0 {
                if query.IncludeInstance {
                    for p in c.Properties {
                        yield p
                    }
                }
                if query.IncludeStatic {
                    for p in c.StaticProperties {
                        yield p
                    }
                }
            }
            if (query.Kinds & MemberKinds.Event) != 0 {
                if query.IncludeInstance {
                    for e in c.Events {
                        yield e
                    }
                }
                if query.IncludeStatic {
                    for e in c.StaticEvents {
                        yield e
                    }
                }
            }
            if (query.Kinds & MemberKinds.Method) != 0 {
                if query.IncludeInstance {
                    for m in c.GetDeclaredInstanceMethods() {
                        yield m
                    }
                }
                if query.IncludeStatic {
                    for m in c.StaticMethods {
                        yield m
                    }
                }
            }
            if !query.IncludeInherited {
                yield break
            }
        }
    }

    /// Enumerates interface members with the query's inheritance and static/instance filters.
    private func EnumerateInterfaceMembers(interfaceSymbol InterfaceSymbol, query MemberQuery) sequence[Symbol] {
        // Issue #1006: include inherited base-interface members when the query
        // permits inherited lookup.
        let interfaces = if query.IncludeInherited {
            interfaceSymbol.SelfAndAllBaseInterfaces()
        } else {
            cast[IEnumerable[InterfaceSymbol]]([]InterfaceSymbol{interfaceSymbol})
        }
        for iface in interfaces {
            iface.EnsureMembersResolved()
            // Constructed interfaces project methods but retain data symbols on their definition.
            let declaration = iface.Definition ?? iface
            declaration.EnsureMembersResolved()
            if (query.Kinds & MemberKinds.Property) != 0 {
                for p in declaration.Properties {
                    if IncludesStaticness(p.IsStatic, query) {
                        yield p
                    }
                }
            }
            if (query.Kinds & MemberKinds.Event) != 0 && query.IncludeInstance {
                for e in declaration.Events {
                    yield e
                }
            }
            if (query.Kinds & MemberKinds.Method) != 0 {
                if query.IncludeInstance {
                    for m in iface.Methods {
                        yield m
                    }
                    if object.ReferenceEquals(iface, interfaceSymbol) {
                        for m in iface.PrivateMethods {
                            yield m
                        }
                    }
                }
                if query.IncludeStatic {
                    for m in iface.StaticMethods {
                        yield m
                    }
                    if object.ReferenceEquals(iface, interfaceSymbol) {
                        for m in iface.StaticPrivateMethods {
                            yield m
                        }
                    }
                }
            }
        }
    }

    /// ADR-0112 P0: enumerates an enum's members for completion. Enum members
    /// are surfaced as static fields, mirroring the enum handling in
    /// (cref:LookupMember).
    private func EnumerateEnumMembers(enumSymbol EnumSymbol, query MemberQuery) sequence[Symbol] {
        if query.IncludeStatic && (query.Kinds & MemberKinds.Field) != 0 {
            for member in enumSymbol.Members {
                yield member
            }
        }
    }

    private func LookupStructMember(structSymbol StructSymbol, name string, query MemberQuery) Symbol? {
        for c in GetHierarchy(structSymbol) {
            if (query.Kinds & MemberKinds.Property) != 0 &&
                TryFirst(
                    if query.IncludeInstance {
                        c.Properties
                    } else {
                        ImmutableArray[PropertySymbol].Empty
                    },
                    if query.IncludeStatic {
                        c.StaticProperties
                    } else {
                        ImmutableArray[PropertySymbol].Empty
                    },
                    name,
                    out var property
                ) {
                return property
            }
            if (query.Kinds & MemberKinds.Field) != 0 &&
                TryFirst(
                    if query.IncludeInstance {
                        c.Fields
                    } else {
                        ImmutableArray[FieldSymbol].Empty
                    },
                    if query.IncludeStatic {
                        c.StaticFields
                    } else {
                        ImmutableArray[FieldSymbol].Empty
                    },
                    name,
                    out var field
                ) {
                return field
            }
            if (query.Kinds & MemberKinds.Event) != 0 &&
                TryFirst(
                    if query.IncludeInstance {
                        c.Events
                    } else {
                        ImmutableArray[EventSymbol].Empty
                    },
                    if query.IncludeStatic {
                        c.StaticEvents
                    } else {
                        ImmutableArray[EventSymbol].Empty
                    },
                    name,
                    out var event
                ) {
                return event
            }
            if (query.Kinds & MemberKinds.Method) != 0 &&
                TryFirst(
                    if query.IncludeInstance {
                        c.GetMethods(name)
                    } else {
                        ImmutableArray[FunctionSymbol].Empty
                    },
                    if query.IncludeStatic {
                        c.StaticMethods
                    } else {
                        ImmutableArray[FunctionSymbol].Empty
                    },
                    name,
                    out var method
                ) {
                return method
            }
            if !query.IncludeInherited {
                break
            }
        }
        return nil
    }

    private func LookupInterfaceMember(interfaceSymbol InterfaceSymbol, name string, query MemberQuery) Symbol? {
        for member in EnumerateInterfaceMembers(interfaceSymbol, query) {
            if member.Name == name {
                return member
            }
        }
        return nil
    }

    private func IncludesStaticness(isStatic bool, query MemberQuery) bool -> if isStatic {
        query.IncludeStatic
    } else {
        query.IncludeInstance
    }

    private func TryFirst[T Symbol](
        instance ImmutableArray[T],
        static ImmutableArray[T],
        name string,
        @NotNullWhen(true) out result T?
    ) bool {
        if !instance.IsDefaultOrEmpty {
            for s in instance {
                if s is PropertySymbol{IsIndexer: true} || s is PropertySymbol{HasExplicitInterfaceClause: true} {
                    continue
                }
                if s.Name == name {
                    result = s
                    return true
                }
            }
        }
        if !static.IsDefaultOrEmpty {
            for s in static {
                if s is PropertySymbol{IsIndexer: true} || s is PropertySymbol{HasExplicitInterfaceClause: true} {
                    continue
                }
                if s.Name == name {
                    result = s
                    return true
                }
            }
        }
        result = nil
        return false
    }

    private func AddMethodsDeduped(
        ref builder ImmutableArray[FunctionSymbol].Builder?,
        source ImmutableArray[FunctionSymbol],
        name string,
        skipPrivate bool = false
    ) {
        if source.IsDefaultOrEmpty {
            return
        }
        for m in source {
            if m.Name != name || (skipPrivate && m.Accessibility == Accessibility.Private) {
                continue
            }
            // Issue #3907: an ADR-0149 explicit-interface implementation
            // (`func (IFoo) Bar(…)`) is NOT a member of the implementing type's
            // own lookup surface — C# and the CLR reach it only through the
            // interface. It keeps its plain Name in the symbol table (only the
            // METADATA name is mangled), so leaving it here put it in the
            // overload set for `Bar(…)` written inside the type, where it beat
            // or tied the ordinary method it was meant to delegate to. In the
            // migrated Gsharp.Runtime.Channels that turned
            // `Chan<T>.TrySendLocked`'s `SendOutcome` helper into the `bool`
            // explicit implementation calling itself.
            if m.HasExplicitInterfaceClause || m.ExplicitInterfaceClauseTarget != nil {
                continue
            }
            if builder != nil {
                var hidden = false
                for existing in builder {
                    if BoundScope.FunctionSignaturesEqual(existing, m) || Overrides(existing, m) {
                        hidden = true
                        break
                    }
                }
                if hidden {
                    continue
                }
            }
            builder ??= ImmutableArray.CreateBuilder[FunctionSymbol]()
            builder!!.Add(m)
        }
    }

    /// Issue #3907: reports whether [`derived`](paramref) (already in the
    /// overload set, found first by the this-first hierarchy walk) overrides
    /// [`baseCandidate`](paramref), so the base declaration must not be
    /// added a second time.
    /// @remarks The signature comparison above cannot see this on a GENERIC hierarchy.
    /// `class Derived[T] : Base[T]` gives each level its own
    /// `TypeParameterSymbol` named `T`, so
    /// `Commit(value T)` on the base and on the override are not
    /// signature-equal by symbol identity, both entered the set, and every call
    /// became `GS0266 ambiguous between multiple overloads`. The override
    /// LINK the binder already recorded says what the type comparison cannot.
    /// @param derived The candidate already in the overload set.
    /// @param baseCandidate The base-class candidate being considered.
    /// @returns `true` when the base candidate is already represented.
    private func Overrides(derived FunctionSymbol, baseCandidate FunctionSymbol) bool {
        // Bounded by the depth of the override chain, which the binder builds
        // acyclically; the guard is belt-and-braces against a malformed chain.
        var depth = 0
        {
            var current FunctionSymbol? = derived.OverriddenMethod
            while current != nil && depth < 64 {
                if object.ReferenceEquals(current, baseCandidate) {
                    return true
                }
                current = current.OverriddenMethod
                depth++
            }
        }
        return false
    }
}
