// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection

/// Validates the CLR required-member contract against the members actually assigned by an initializer.
internal shared class RequiredMembersMetadata {
    internal const DiagnosticIdentityProperty string = "requiredMemberIdentity"
    private const RequiredMember string = "System.Runtime.CompilerServices.RequiredMemberAttribute"
    private const SetsRequiredMembers string = "System.Diagnostics.CodeAnalysis.SetsRequiredMembersAttribute"
    private const RequiredFeature string = "RequiredMembers"
    private const LegacyMessage string = "Constructors of types with required members are not supported in this version of your compiler."
    private const Declared = BindingFlags.Instance |
        BindingFlags.Public |
        BindingFlags.NonPublic |
        BindingFlags.DeclaredOnly

    internal func AssignedMember(assignment BoundExpression) MemberInfo? -> switch assignment {
        case clr is BoundClrPropertyAssignmentExpression: clr.Member
        case property is BoundPropertyAssignmentExpression: property.Property.ImportedMember
        case field is BoundFieldAssignmentExpression: field.Field.ImportedMember
        default: nil
    }

    internal func RecordAssignments(target BoundExpression, assignments ImmutableArray[MemberInfo]) {
        let construction = target
        if construction is BoundClrConstructorCallExpression constructor {
            constructor.RequiredMemberAssignments = MergeAssignments(constructor.RequiredMemberAssignments, assignments)
        } else if construction is BoundStructLiteralExpression literal {
            literal.RequiredMemberAssignments = MergeAssignments(literal.RequiredMemberAssignments, assignments)
        } else if construction is BoundDefaultExpression zero && zero.RequiredMemberConstructionType != nil {
            zero.RequiredMemberAssignments = MergeAssignments(zero.RequiredMemberAssignments, assignments)
        }
    }

    private func MergeAssignments(existing ImmutableArray[MemberInfo], added ImmutableArray[MemberInfo]) ImmutableArray[
        MemberInfo
    ] ->
    if existing.IsDefaultOrEmpty { added } else if added.IsDefaultOrEmpty { existing } else { existing.AddRange(added) }

    internal func RecordProjectionAssignments(target BoundExpression, slots ImmutableArray[StructuralProjectionSlot]) {
        let assigned = ImmutableArray.CreateBuilder[MemberInfo]()
        for slot in slots {
            let member MemberInfo? = slot.TargetClrMember ??
                slot.TargetProperty?.ImportedMember ??
                cast[MemberInfo?](slot.TargetField?.ImportedMember)
            if member != nil {
                assigned.Add(member)
            }
        }
        RecordAssignments(target, assigned.ToImmutable())
    }

    internal func LiteralAssignments(literal BoundStructLiteralExpression, constructor ConstructorInfo?) ImmutableArray[
        MemberInfo
    ] {
        let assignments = ImmutableArray.CreateBuilder[MemberInfo]()
        if !literal.RequiredMemberAssignments.IsDefaultOrEmpty {
            assignments.AddRange(literal.RequiredMemberAssignments)
        }
        if literal.Syntax is StructLiteralExpressionSyntax syntax {
            for initializer in literal.Initializers {
                if initializer.IsDeclarationInitializer ||
                    !syntax.Initializers.Any(
                        (entry FieldInitializerSyntax) -> entry.FieldIdentifier.ValueText == initializer.MemberName &&
                            !(entry.Value is CollectionInitializerExpressionSyntax and {Target: nil})
                    ) {
                    continue
                }
                let consumesPrimary = (
                    literal.CallsDataConstructor ||
                        literal.CallsPrimaryConstructor ||
                        (literal.StructType.IsClass && constructor != nil && constructor.GetParameters().Length > 0)
                ) &&
                    BoundStructLiteralExpression.GetPrimaryMember(
                        literal.StructType,
                        initializer.MemberName
                    ) is {} primary &&
                    (initializer.Field == primary || initializer.Property == primary)
                if consumesPrimary {
                    continue
                }
                let member MemberInfo? = initializer.Property?.ImportedMember ??
                    cast[MemberInfo?](initializer.Field?.ImportedMember)
                if member != nil {
                    assignments.Add(member)
                }
            }
        }
        return assignments.ToImmutable()
    }

    internal func TryGetMissing(
        type Type,
        constructor ConstructorInfo?,
        assignments ImmutableArray[MemberInfo],
        out missing ImmutableArray[MemberInfo],
        out hasContract bool
    ) bool {
        missing = ImmutableArray[MemberInfo].Empty
        hasContract = false
        try {
            if constructor != nil && HasAttribute(constructor, SetsRequiredMembers) {
                return true
            }
            let required = List[MemberInfo]()
            let visited = HashSet[Type]()
            var current Type? = type
            while current != nil {
                let definition = if current.IsGenericType { current.GetGenericTypeDefinition() } else { current }
                if !visited.Add(definition) {
                    return false
                }
                if HasAttribute(current, RequiredMember) {
                    hasContract = true
                    for property in current.GetProperties(Declared) {
                        if HasAttribute(property, RequiredMember) &&
                            !required.Any((member MemberInfo) -> Matches(property, member)) {
                            required.Add(property)
                        }
                    }
                    for field in current.GetFields(Declared) {
                        if HasAttribute(field, RequiredMember) {
                            required.Add(field)
                        }
                    }
                }
                current = current.BaseType
            }
            if required.Count == 0 {
                // A bare feature marker without a readable contract remains unsupported.
                hasContract = false
                return true
            }
            hasContract = true
            let result = ImmutableArray.CreateBuilder[MemberInfo]()
            for member in required
                .OrderBy((m MemberInfo) -> m.DeclaringType?.FullName, StringComparer.Ordinal)
                .ThenBy((m MemberInfo) -> m.Name, StringComparer.Ordinal) {
                if assignments.IsDefaultOrEmpty ||
                    !assignments.Any((assigned MemberInfo) -> Matches(member, assigned)) {
                    result.Add(member)
                }
            }
            missing = result.ToImmutable()
            return true
        } catch (exception Exception) when IsMetadataException(exception) {
            return false
        }
    }

    /// Handle-backed twin of (cref:TryGetMissing) with no assignments: tells whether constructing
    /// [`type`](paramref) through [`constructor`](paramref) leaves a required member of the type or of any base
    /// unset (#6674).
    /// @returns `false` when the base chain is incomplete or cyclic, so callers fail closed.
    internal func TryHasUnsetRequiredMembers(
        type MetadataTypeSymbol,
        constructor MetadataMethodSymbol?,
        out unset bool
    ) bool {
        unset = false
        if constructor != nil &&
            MetadataAttributes.HasAttribute(
                constructor.Owner.Module.Reader,
                constructor.Handle,
                "System.Diagnostics.CodeAnalysis",
                "SetsRequiredMembersAttribute"
            ) {
            return true
        }
        if !type.IsBaseChainComplete {
            return false
        }
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        var current MetadataTypeSymbol? = type
        while current != nil {
            if !visited.Add(current) {
                return false
            }
            let reader = current.Module.Reader
            if MetadataAttributes.HasAttribute(
                reader,
                current.Handle,
                "System.Runtime.CompilerServices",
                "RequiredMemberAttribute"
            ) &&
                (
                    current.Properties.Any(
                        (p MetadataPropertySymbol) -> MetadataAttributes.HasAttribute(
                            reader,
                            p.Handle,
                            "System.Runtime.CompilerServices",
                            "RequiredMemberAttribute"
                        )
                    ) ||
                        current.Fields.Any(
                            (f MetadataFieldSymbol) -> MetadataAttributes.HasAttribute(
                                reader,
                                f.Handle,
                                "System.Runtime.CompilerServices",
                                "RequiredMemberAttribute"
                            )
                        )
                ) {
                unset = true
                return true
            }
            current = if current.BaseDefinition is {} next { current.Module.Set.GetTypeSymbol(next) } else { nil }
        }
        return true
    }

    internal func TryGetDiagnosticIdentity(member MemberInfo, out identity string) bool {
        identity = ""
        try {
            identity = member.Module.ModuleVersionId.ToString() +
                ":" +
                member.MetadataToken.ToString() +
                ":" +
                (member.DeclaringType?.AssemblyQualifiedName ?? member.DeclaringType?.ToString() ?? "")
            return true
        } catch (exception Exception) when IsMetadataException(exception) {
            return false
        }
    }

    internal func IsSyntheticObsolete(constructor ConstructorInfo, message string?, isError bool) bool {
        if !isError ||
            message != LegacyMessage ||
            constructor.DeclaringType is not{} type ||
            !TryGetMissing(type, constructor, default(ImmutableArray[MemberInfo]), out _, out var hasContract) ||
            !hasContract {
            return false
        }
        try {
            for attribute in constructor.GetCustomAttributesData() {
                if attribute.AttributeType.FullName ==
                    "System.Runtime.CompilerServices.CompilerFeatureRequiredAttribute" &&
                    attribute.ConstructorArguments.Count == 1 &&
                    attribute.ConstructorArguments[0].Value is string name &&
                    name == RequiredFeature &&
                    !attribute.NamedArguments.Any(
                        (argument CustomAttributeNamedArgument) -> argument.MemberName == "IsOptional" &&
                            argument.TypedValue.Value is bool optional &&
                            optional
                    ) {
                    return true
                }
            }
        } catch (exception Exception) when IsMetadataException(exception) {
            /* An unreadable feature attribute cannot identify a synthesized obsolete marker. */
        }
        return false
    }

    private func HasAttribute(member MemberInfo, name string) bool -> member
        .GetCustomAttributesData()
        .Any((attribute CustomAttributeData) -> attribute.AttributeType.FullName == name)

    private func Matches(required MemberInfo, assigned MemberInfo) bool {
        if SameDefinition(required, assigned) {
            return true
        }
        if required is PropertyInfo requiredProperty && assigned is PropertyInfo assignedProperty {
            let requiredAccessor = requiredProperty.GetGetMethod(true) ?? requiredProperty.GetSetMethod(true)
            let assignedAccessor = assignedProperty.GetGetMethod(true) ?? assignedProperty.GetSetMethod(true)
            if requiredAccessor != nil &&
                assignedAccessor != nil &&
                requiredAccessor.IsVirtual &&
                assignedAccessor.IsVirtual {
                return SameDefinition(
                    ClrSignatureMetadata.GetBaseSlotDefinition(requiredAccessor),
                    ClrSignatureMetadata.GetBaseSlotDefinition(assignedAccessor)
                )
            }
        }
        return false
    }

    private func SameDefinition(left MemberInfo, right MemberInfo) bool -> left.Module == right.Module &&
        left.MetadataToken == right.MetadataToken

    private func IsMetadataException(exception Exception) bool -> exception is NotSupportedException ||
        exception is BadImageFormatException ||
        exception is CustomAttributeFormatException ||
        exception is TypeLoadException ||
        exception is FileNotFoundException ||
        exception is ArgumentException ||
        exception is InvalidOperationException
}
