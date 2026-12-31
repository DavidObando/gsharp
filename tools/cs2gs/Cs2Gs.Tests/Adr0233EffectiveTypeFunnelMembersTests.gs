// <copyright file="Adr0233EffectiveTypeFunnelMembersTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import Cs2Gs.Translator
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.InternalAnalyzers
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import Xunit

/// ADR-0233 Phase 3 (GSA0010): pins every member carrying
/// (cref:EffectiveTypeFunnelAttribute) in `Cs2Gs.Translator`, verifies that
/// every exemption lives strictly on one of the four core funnel/store types
/// with a non-empty reason, verifies that no escape hatch (other than the
/// internal `TranslationContext.GetTypeInfo` door) exposes `TypeInfo`, and
/// asserts zero `GSA0010` suppressions across `tools/cs2gs/Cs2Gs.Translator`.
class Adr0233EffectiveTypeFunnelMembersTests {
    @Fact
    func EveryEffectiveTypeFunnelMemberIsPinnedWithReasonAndAllowedOwner() {
        const All = BindingFlags.Public |
            BindingFlags.NonPublic |
            BindingFlags.Instance |
            BindingFlags.Static |
            BindingFlags.DeclaredOnly
        let allowedOwners = HashSet[string](StringComparer.Ordinal){
            "DeclarationVisitor",
            "EffectiveTypeResolver",
            "ObliviousContainerFlow",
            "TranslationContext"
        }
        let members = typeof(EffectiveTypeResolver)
            .Assembly
            .GetTypes()
            .SelectMany(
                func(type Type) IEnumerable[MemberInfo] {
                    return type.GetMembers(All)
                }
            )
            .Where((member MemberInfo) -> member.IsDefined(typeof(EffectiveTypeFunnelAttribute), inherit: false))
            .ToArray()
        Assert.NotEmpty(members)
        for member in members {
            let ownerName = member.DeclaringType?.Name ?? "?"
            Assert.True(
                allowedOwners.Contains(ownerName),
                "[EffectiveTypeFunnel] on ${Describe(member)} is not on an allowed funnel/store owner."
            )
            let attr = cast[EffectiveTypeFunnelAttribute](
                member.GetCustomAttributes(typeof(EffectiveTypeFunnelAttribute), inherit: false).Single()
            )
            Assert.False(
                string.IsNullOrWhiteSpace(attr.Reason),
                "[EffectiveTypeFunnel] on ${Describe(member)} must carry a non-empty reason."
            )
            if member is MethodInfo method && !(ownerName == "TranslationContext" && method.Name == "GetTypeInfo") {
                Assert.False(
                    method.ReturnType.Name == "TypeInfo" && method.ReturnType.Namespace == "Microsoft.CodeAnalysis",
                    "${Describe(member)} must not return raw Microsoft.CodeAnalysis.TypeInfo."
                )
            }
        }
        let actual = members.Select(Describe).OrderBy((name string) -> name, StringComparer.Ordinal).ToArray()
        Assert.True(
            Expected.SequenceEqual(actual),
            "The [EffectiveTypeFunnel] members changed. Review the exemption, then update the list to:" +
                Environment.NewLine +
                string.Join(Environment.NewLine, actual.Select((name string) -> "            \"$name\","))
        )
    }

    @Fact
    func TranslatorContainsZeroGsa0010Suppressions() {
        let translatorDir = Path.Combine(FindRepositoryRoot(), "tools", "cs2gs", "Cs2Gs.Translator")
        let files = Directory.GetFiles(translatorDir, "*.gs", SearchOption.AllDirectories)
        Assert.NotEmpty(files)

        let violations = List[string]()
        for path in files {
            let text = File.ReadAllText(path)
            let relative = Path.GetRelativePath(translatorDir, path)
            let tree = SyntaxTree.Parse(SourceText.From(text, path))
            if HasGsa0010Suppression(tree) {
                violations.Add(relative)
            }
        }
        Assert.Empty(violations)
    }

    @Fact
    func Gsa0010SuppressionScannerDetectsMultiArgSuffixedAndMultilineForms() {
        const suppressedSample = `class Sample {
    @SuppressDiagnostic("GSA0005", "GSA0010")
    func MultiArg() { }

    @SuppressDiagnosticAttribute("GSA0010")
    func Suffixed() { }

    @SuppressDiagnostic(
        "GSA0005",
        "GSA0010"
    )
    func Multiline() { }
}`
        const allowedSample = `class Sample {
    @SuppressDiagnostic("GSA0005")
    func Allowed() { }
}`
        let suppressedTree = SyntaxTree.Parse(SourceText.From(suppressedSample, "Suppressed.gs"))
        Assert.Empty(suppressedTree.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.True(HasGsa0010Suppression(suppressedTree))

        let allowedTree = SyntaxTree.Parse(SourceText.From(allowedSample, "Allowed.gs"))
        Assert.Empty(allowedTree.Diagnostics.Where((d Diagnostic) -> d.IsError))
        Assert.False(HasGsa0010Suppression(allowedTree))
    }

    shared {
        private let Expected []string = []string{
            "DeclarationVisitor.ComputeArgumentType(ExpressionSyntax, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeConvertedType(ExpressionSyntax, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeDeclarationStorageGSharpType(ISymbol, Location, Boolean)",
            "DeclarationVisitor.ComputeDeclarationStorageGSharpTypeCore(ISymbol, Location)",
            "DeclarationVisitor.ComputeDeclarationType(ISymbol, DeclarationTypeView, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeExpressionType(ExpressionSyntax, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeIdentifierExpressionType(IdentifierNameSyntax, ISymbol, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeLocalDeclarationType(ILocalSymbol, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeMethodReturnDeclarationType(IMethodSymbol, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeParameterDeclarationType(IParameterSymbol, DeclarationTypeView, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeProjectedCallable(ExpressionSyntax, EffectiveTypeResolver)",
            "DeclarationVisitor.ComputeRangeVariableDeclarationType(IRangeVariableSymbol, EffectiveTypeResolver)",
            "DeclarationVisitor.ResolveManagedReferenceProjectedLocalType(ILocalSymbol, ITypeSymbol)",
            "EffectiveTypeResolver.AddProjectedBaseTypeInProgress(INamedTypeSymbol)",
            "EffectiveTypeResolver.AddProjectedMethodByCall(ExpressionSyntax, IMethodSymbol)",
            "EffectiveTypeResolver.CaptureSpeculativeProjectionSnapshot()",
            "EffectiveTypeResolver.ContainsProjectedBaseTypeInProgress(INamedTypeSymbol)",
            "EffectiveTypeResolver.ContainsProjectedLocalType(ILocalSymbol)",
            "EffectiveTypeResolver.ContainsProjectedQueryBindingType(ISymbol)",
            "EffectiveTypeResolver.GetArgumentType(ExpressionSyntax)",
            "EffectiveTypeResolver.GetConvertedType(ExpressionSyntax)",
            "EffectiveTypeResolver.GetDeclarationType(ISymbol, DeclarationTypeView)",
            "EffectiveTypeResolver.GetExpressionType(ExpressionSyntax)",
            "EffectiveTypeResolver.GetProjectedBaseIndex()",
            "EffectiveTypeResolver.GetProjectedCallable(ExpressionSyntax)",
            "EffectiveTypeResolver.GetProjectedInitializerType(ExpressionSyntax)",
            "EffectiveTypeResolver.GetProjectedLocalTypeKeys()",
            "EffectiveTypeResolver.GetProjectedMethodByCallCount()",
            "EffectiveTypeResolver.GetProjectedQueryBindingKeys()",
            "EffectiveTypeResolver.MaterializeDeclarationStorageType(ISymbol, Location)",
            "EffectiveTypeResolver.ProjectedBaseTypesInProgressCount",
            "EffectiveTypeResolver.ProjectedLocalTypeCount",
            "EffectiveTypeResolver.ProjectedQueryBindingTypeCount",
            "EffectiveTypeResolver.RemoveProjectedBaseTypeInProgress(INamedTypeSymbol)",
            "EffectiveTypeResolver.RemoveProjectedCallableParameterType(IParameterSymbol)",
            "EffectiveTypeResolver.RemoveProjectedLocalType(ILocalSymbol)",
            "EffectiveTypeResolver.RemoveProjectedMethodByCall(ExpressionSyntax)",
            "EffectiveTypeResolver.RollbackSpeculativeProjections(SpeculativeProjectionSnapshot)",
            "EffectiveTypeResolver.SetEmittedLocalGSharpNullability(ILocalSymbol, Boolean)",
            "EffectiveTypeResolver.SetEmittedLocalStorageAcceptsNil(ILocalSymbol, Boolean)",
            "EffectiveTypeResolver.SetEmittedParameterType(IParameterSymbol, GTypeReference)",
            "EffectiveTypeResolver.SetEnumerateOnlyNullableElementArrayLocal(ILocalSymbol, Boolean)",
            "EffectiveTypeResolver.SetFreshLocalArrayPromotedToNullableElement(ILocalSymbol, Boolean)",
            "EffectiveTypeResolver.SetMappedArrayElement(ITypeSymbol, GTypeReference)",
            "EffectiveTypeResolver.SetMethodProjectionEligibility(IMethodSymbol, Boolean)",
            "EffectiveTypeResolver.SetNilableOnlyInEmittedGSharpLocal(ILocalSymbol, Boolean)",
            "EffectiveTypeResolver.SetNilableOnlyInEmittedGSharpNode(SyntaxNode, Boolean)",
            "EffectiveTypeResolver.SetProjectedBaseIndex(ProjectedBaseCompilationIndex)",
            "EffectiveTypeResolver.SetProjectedCallableParameterType(IParameterSymbol, ITypeSymbol)",
            "EffectiveTypeResolver.SetProjectedCompositeType(ExpressionSyntax, ITypeSymbol)",
            "EffectiveTypeResolver.SetProjectedLocalType(ILocalSymbol, ITypeSymbol)",
            "EffectiveTypeResolver.SetProjectedMethodByCall(ExpressionSyntax, IMethodSymbol)",
            "EffectiveTypeResolver.SetProjectedQueryBindingType(ISymbol, ITypeSymbol)",
            "EffectiveTypeResolver.TryGetEmittedLocalGSharpNullability(ILocalSymbol, Boolean&)",
            "EffectiveTypeResolver.TryGetEmittedLocalStorageAcceptsNil(ILocalSymbol, Boolean&)",
            "EffectiveTypeResolver.TryGetEmittedParameterType(IParameterSymbol, GTypeReference&)",
            "EffectiveTypeResolver.TryGetEnumerateOnlyNullableElementArrayLocal(ILocalSymbol, Boolean&)",
            "EffectiveTypeResolver.TryGetFreshLocalArrayPromotedToNullableElement(ILocalSymbol, Boolean&)",
            "EffectiveTypeResolver.TryGetMappedArrayElement(ITypeSymbol, GTypeReference&)",
            "EffectiveTypeResolver.TryGetMethodProjectionEligibility(IMethodSymbol, Boolean&)",
            "EffectiveTypeResolver.TryGetNilableOnlyInEmittedGSharpLocal(ILocalSymbol, Boolean&)",
            "EffectiveTypeResolver.TryGetNilableOnlyInEmittedGSharpNode(SyntaxNode, Boolean&)",
            "EffectiveTypeResolver.TryGetProjectedCallableParameterType(IParameterSymbol, ITypeSymbol&)",
            "EffectiveTypeResolver.TryGetProjectedCollectionType(CollectionExpressionSyntax, INamedTypeSymbol)",
            "EffectiveTypeResolver.TryGetProjectedCompositeType(ExpressionSyntax, ITypeSymbol&)",
            "EffectiveTypeResolver.TryGetProjectedLocalType(ILocalSymbol, ITypeSymbol&)",
            "EffectiveTypeResolver.TryGetProjectedMethodByCall(ExpressionSyntax, IMethodSymbol&)",
            "EffectiveTypeResolver.TryGetProjectedMethodByCallUnversioned(ExpressionSyntax, IMethodSymbol&)",
            "EffectiveTypeResolver.TryGetProjectedQueryBindingType(ISymbol, ITypeSymbol&)",
            "ObliviousContainerFlow.AddDestinationPositions(ISymbol, HashSet`1)",
            "ObliviousContainerFlow.AddFrozenParam(ISymbol)",
            "ObliviousContainerFlow.AddInferred(ISymbol, ObliviousPositionSet)",
            "ObliviousContainerFlow.AddLambdaParameterPositions(SyntaxNode, HashSet`1)",
            "ObliviousContainerFlow.ClearPositionTables()",
            "ObliviousContainerFlow.ContainsDestination(ISymbol)",
            "ObliviousContainerFlow.DestinationCount",
            "ObliviousContainerFlow.GetDestinationEntries()",
            "ObliviousContainerFlow.IsFrozenParam(ISymbol)",
            "ObliviousContainerFlow.Seal(Boolean)",
            "ObliviousContainerFlow.SetAnonymousShapePositions(String, List`1)",
            "ObliviousContainerFlow.SetDestinations(ISymbol, HashSet`1)",
            "ObliviousContainerFlow.TryGetAnonymousShapePositions(String, List`1&)",
            "ObliviousContainerFlow.TryGetDestinations(ISymbol, HashSet`1&)",
            "ObliviousContainerFlow.TryGetInferred(ISymbol, ObliviousPositionSet&)",
            "ObliviousContainerFlow.TryGetLambdaParameters(SyntaxNode, HashSet`1&)",
            "TranslationContext.GetRawCSharpConvertedType(SemanticModel, SyntaxNode, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpConvertedType(SyntaxNode, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpDeclarationType(ISymbol, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpEventType(IEventSymbol, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpExpressionType(SemanticModel, SyntaxNode, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpExpressionType(SyntaxNode, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpFieldType(IFieldSymbol, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpLocalType(ILocalSymbol, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpOpType(IOperation, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpOperationType(IOperation, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpParameterType(IParameterSymbol, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpPropertyType(IPropertySymbol, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpReturnType(IMethodSymbol, RawRoslynTypeReason)",
            "TranslationContext.GetRawCSharpSymbolType(ISymbol, RawRoslynTypeReason)",
            "TranslationContext.GetTypeInfo(SyntaxNode)",
            "TranslationContext.HasFlowState(SemanticModel, SyntaxNode)",
            "TranslationContext.HasFlowState(SyntaxNode)",
            "TranslationContext.IsFlowMaybeNull(SemanticModel, SyntaxNode)",
            "TranslationContext.IsFlowMaybeNull(SyntaxNode)",
            "TranslationContext.IsFlowNonNull(SemanticModel, SyntaxNode)",
            "TranslationContext.IsFlowNonNull(SyntaxNode)",
            "TranslationContext.IsFlowNullable(SemanticModel, SyntaxNode)",
            "TranslationContext.IsFlowNullable(SyntaxNode)"
        }

        private func HasGsa0010Suppression(tree SyntaxTree) bool {
            let suppressionMap = DiagnosticSuppressionMap.Build([]SyntaxTree{tree})
            let descriptor = DiagnosticDescriptors.TranslatorEffectiveTypeFunnelBypass
            for node in tree.Root.DescendantNodesAndSelf() {
                if suppressionMap.IsSuppressed(Diagnostic.Create(descriptor, node.Location, "probe")) {
                    return true
                }
            }
            return false
        }

        private func FindRepositoryRoot() string {
            var current DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
            while current != nil {
                if RepositoryRootMarker.IsRoot(current.FullName) {
                    return current.FullName
                }
                current = current.Parent
            }
            throw InvalidOperationException("Repository root marker not found above the test assembly.")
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
