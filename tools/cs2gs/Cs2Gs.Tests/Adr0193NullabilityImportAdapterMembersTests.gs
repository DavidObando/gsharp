// <copyright file="Adr0193NullabilityImportAdapterMembersTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Translator
import System
import System.Collections.Generic
import System.Linq
import System.Reflection
import Xunit

/// ADR-0193 Phase 5 (GSA0009): pins every member that carries
/// (cref:NullabilityImportAdapterMemberAttribute) in `Cs2Gs.Translator`, verifies
/// that every exemption lives on (cref:NullabilityImportAdapter) with a non-empty
/// reason, and verifies that no non-private member exposes `NullableAnnotation`
/// or `ClrNullabilityState`.
class Adr0193NullabilityImportAdapterMembersTests {
    @Fact
    func EveryAdapterMemberIsListedWithReasonAndHidesRawNullabilityEnums() {
        const All = BindingFlags.Public |
            BindingFlags.NonPublic |
            BindingFlags.Instance |
            BindingFlags.Static |
            BindingFlags.DeclaredOnly
        let members = typeof(NullabilityImportAdapter)
            .Assembly
            .GetTypes()
            .SelectMany(
                func(type Type) IEnumerable[MemberInfo] {
                    return type.GetMembers(All)
                }
            )
            .Where(
                (member MemberInfo) -> member.IsDefined(typeof(NullabilityImportAdapterMemberAttribute), inherit: false)
            )
            .ToArray()
        Assert.NotEmpty(members)
        for member in members {
            Assert.Equal(typeof(NullabilityImportAdapter), member.DeclaringType)
            let attr = cast[NullabilityImportAdapterMemberAttribute](
                member.GetCustomAttributes(typeof(NullabilityImportAdapterMemberAttribute), inherit: false).Single()
            )
            Assert.False(
                string.IsNullOrWhiteSpace(attr.Reason),
                "[NullabilityImportAdapterMember] on ${Describe(member)} must carry a non-empty reason."
            )
            if member is MethodInfo method && !method.IsPrivate {
                AssertDoesNotExposeRawEnum(Describe(member) + " return", method.ReturnType)
                for p in method.GetParameters() {
                    AssertDoesNotExposeRawEnum(Describe(member) + " param " + p.Name, p.ParameterType)
                }
            }
        }
        let actual = members.Select(Describe).OrderBy((name string) -> name, StringComparer.Ordinal).ToArray()
        Assert.True(
            Expected.SequenceEqual(actual),
            "The [NullabilityImportAdapterMember] members changed. Review the exemption, then update the list to:" +
                Environment.NewLine +
                string.Join(Environment.NewLine, actual.Select((name string) -> "            \"$name\","))
        )
    }

    shared {
        private let Expected []string = []string{
            "NullabilityImportAdapter.ApplyToDeclaration(GTypeReference, ITypeSymbol)",
            "NullabilityImportAdapter.ApplyToOpenSlot(GTypeReference, ITypeParameterSymbol, ITypeSymbol)",
            "NullabilityImportAdapter.Classify(NullableAnnotation)",
            "NullabilityImportAdapter.ConstructMethodWithArgumentNullability(IMethodSymbol, ImmutableArray`1)",
            "NullabilityImportAdapter.ConstructPreservingTypeArgumentNullability(INamedTypeSymbol, ImmutableArray`1, INamedTypeSymbol)",
            "NullabilityImportAdapter.ConstructWithArgumentNullability(INamedTypeSymbol, ImmutableArray`1)",
            "NullabilityImportAdapter.CreateArrayTypeSymbol(Compilation, ITypeSymbol, Int32)",
            "NullabilityImportAdapter.CreateArrayTypeSymbolPreservingElementNullability(Compilation, ITypeSymbol, IArrayTypeSymbol)",
            "NullabilityImportAdapter.CreateArrayTypeSymbolWithNullableElement(Compilation, ITypeSymbol, Int32)",
            "NullabilityImportAdapter.CreateTupleTypeSymbol(Compilation, ImmutableArray`1, ImmutableArray`1)",
            "NullabilityImportAdapter.FormatDeclaredNullability(ITypeSymbol)",
            "NullabilityImportAdapter.GetEffectiveMethodTypeArgument(IMethodSymbol, Int32)",
            "NullabilityImportAdapter.GetEffectiveTupleElementType(INamedTypeSymbol, Int32)",
            "NullabilityImportAdapter.GetEffectiveTypeArgument(INamedTypeSymbol, Int32)",
            "NullabilityImportAdapter.HasFlowState(TypeInfo)",
            "NullabilityImportAdapter.HasSameDeclaredNullability(ITypeSymbol, ITypeSymbol)",
            "NullabilityImportAdapter.IsConstraintTypeDeclaredNullable(ITypeParameterSymbol, Int32)",
            "NullabilityImportAdapter.IsDeclaredNonNull(ITypeSymbol)",
            "NullabilityImportAdapter.IsDeclaredNullable(ITypeSymbol)",
            "NullabilityImportAdapter.IsDeclaredOblivious(ITypeSymbol)",
            "NullabilityImportAdapter.IsElementDeclaredNonNull(IArrayTypeSymbol)",
            "NullabilityImportAdapter.IsElementDeclaredNullable(IArrayTypeSymbol)",
            "NullabilityImportAdapter.IsElementDeclaredOblivious(IArrayTypeSymbol)",
            "NullabilityImportAdapter.IsFlowMaybeNull(TypeInfo)",
            "NullabilityImportAdapter.IsFlowNonNull(TypeInfo)",
            "NullabilityImportAdapter.IsFlowNullable(TypeInfo)",
            "NullabilityImportAdapter.IsLocalDeclaredNullable(ILocalSymbol)",
            "NullabilityImportAdapter.IsMethodTypeArgumentDeclaredNullable(IMethodSymbol, Int32)",
            "NullabilityImportAdapter.IsParameterDeclaredNullable(IParameterSymbol)",
            "NullabilityImportAdapter.IsPlatformImportedTypeParameter(ITypeSymbol)",
            "NullabilityImportAdapter.IsReferenceTypeConstraintDeclaredNonNull(ITypeParameterSymbol)",
            "NullabilityImportAdapter.IsReferenceTypeConstraintDeclaredNullable(ITypeParameterSymbol)",
            "NullabilityImportAdapter.WithAnnotationFrom(ITypeSymbol, ITypeSymbol)",
            "NullabilityImportAdapter.WithDeclaredNonNull(ITypeSymbol)",
            "NullabilityImportAdapter.WithDeclaredNullable(ITypeSymbol)",
            "NullabilityImportAdapter.WithDeclaredOblivious(ITypeSymbol)"
        }

        private func AssertDoesNotExposeRawEnum(slot string, type Type) {
            Assert.False(
                type.Name == "NullableAnnotation" && type.Namespace == "Microsoft.CodeAnalysis",
                "$slot exposes raw Microsoft.CodeAnalysis.NullableAnnotation."
            )
            Assert.False(
                type.Name == "ClrNullabilityState" && type.Namespace == "GSharp.Core.CodeAnalysis.Symbols",
                "$slot exposes raw GSharp.Core.CodeAnalysis.Symbols.ClrNullabilityState."
            )
            if type.IsGenericType {
                for arg in type.GetGenericArguments() {
                    AssertDoesNotExposeRawEnum(slot, arg)
                }
            }
        }

        private func Describe(member MemberInfo) string {
            let owner = member.DeclaringType?.Name ?? "?"
            return switch member {
                case method is MethodBase: "$owner.${method.Name}(${string.Join(", ", method.GetParameters().Select((p ParameterInfo) -> p.ParameterType.Name))})"
                default: "$owner.${member.Name}"
            }
        }
    }
}
