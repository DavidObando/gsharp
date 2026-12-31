// <copyright file="Adr0193NullabilityRepresentationMembersTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Linq
import System.Reflection
import Xunit

/// ADR-0193 §3 (GSA0008): pins every member that carries
/// (cref:NullabilityRepresentationAttribute). The attribute exempts a member
/// from the consumer representation-inspection analyzer, so adding one is the
/// reviewed exception issue #5133 / #4363 asks for: a new exemption fails this
/// test until it is added to the list below, and so shows up in review.
class Adr0193NullabilityRepresentationMembersTests {
    @Fact
    func EveryRepresentationMemberIsListedWithReason() {
        const All = BindingFlags.Public |
            BindingFlags.NonPublic |
            BindingFlags.Instance |
            BindingFlags.Static |
            BindingFlags.DeclaredOnly
        let members = typeof(TypeSymbol)
            .Assembly
            .GetTypes()
            .SelectMany(
                func(type Type) IEnumerable[MemberInfo] {
                    return type.GetMembers(All)
                }
            )
            .Where((member MemberInfo) -> member.IsDefined(typeof(NullabilityRepresentationAttribute), inherit: false))
            .ToArray()
        for member in members {
            let attr = cast[NullabilityRepresentationAttribute](
                member.GetCustomAttributes(typeof(NullabilityRepresentationAttribute), inherit: false).Single()
            )
            Assert.False(
                string.IsNullOrWhiteSpace(attr.Reason),
                "[NullabilityRepresentation] on ${Describe(member)} must carry a non-empty reason."
            )
        }
        let actual = members.Select(Describe).OrderBy((name string) -> name, StringComparer.Ordinal).ToArray()
        Assert.True(
            Expected.SequenceEqual(actual),
            "The [NullabilityRepresentation] members changed. Review the exemption, then update the list to:" +
                Environment.NewLine +
                string.Join(Environment.NewLine, actual.Select((name string) -> "            \"$name\","))
        )
    }

    shared {
        private let Expected []string = []string{
            "NullabilityImportRule.ClassifyArgument(TypeSymbol)",
            "NullableFlagsBuilder.Append(TypeSymbol, Builder, Boolean)",
            "NullableFlagsBuilder.MergeDeclarationNullability(TypeSymbol, Type, ImmutableArray`1)",
            "NullableLifting.GetEffectiveClrType(TypeSymbol)",
            "NullableLifting.IsUserValueTypeNullable(TypeSymbol)",
            "NullableLifting.IsValueTypeNullable(TypeSymbol)",
            "NullableLifting.RequiresSymbolicNullableGetValue(TypeSymbol)",
            "NullableLifting.ResolveClrTypeForGenericArg(ReferenceResolver, TypeSymbol, String)",
            "SignatureEncoder.EncodeTypeSymbol(SignatureTypeEncoder, TypeSymbol)",
            "SymbolDisplay.FormatType(TypeSymbol, Boolean, Boolean)",
            "TypeSymbol.AdmitsNil",
            "TypeSymbol.GetElementPositions()",
            "TypeSymbol.HasNullabilityAnnotation",
            "TypeSymbol.IsStatedNullable",
            "TypeSymbol.ReferenceNullability",
            "TypeSymbol.StripNullabilityAnnotation()",
            "TypeSymbol.StripReferenceNullability(Boolean)",
            "TypeSymbol.StripReferenceNullabilityDeepCore(TypeSymbol)",
            "TypeSymbol.StripTopLevelPlatform()",
            "TypeSymbol.StripTopLevelReferenceNullability()",
            "TypeSymbol.TryGetAnnotatedElementPositions(ImmutableArray`1&)",
            "TypeSymbol.TryGetAnnotatedNullableFlags(ImmutableArray`1&)",
            "TypeSymbol.TryGetAnnotatedTypeArgument(Int32, TypeSymbol&)",
            "TypeSymbol.TryGetAnnotatedTypeArgumentForClrType(Type, TypeSymbol&)",
            "TypeSymbol.TryGetNullabilityAnnotationBase(TypeSymbol&)",
            "TypeSymbol.TryGetPlatformUnderlying(TypeSymbol&)",
            "TypeSymbol.TryGetReferenceNullableUnderlying(TypeSymbol&)",
            "TypeSymbol.TryGetStatedNullableUnderlying(TypeSymbol&)",
            "TypeSymbol.TryGetValueNullableUnderlying(TypeSymbol&)",
            "TypeSymbol.UnwrapAnyNullability()",
            "TypeSymbol.UnwrapAnyNullabilityAndAnnotation()"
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
