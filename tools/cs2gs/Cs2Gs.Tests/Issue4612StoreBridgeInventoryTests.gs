// <copyright file="Issue4612StoreBridgeInventoryTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import Cs2Gs.Pipeline
import GSharpAccessorExpressionSyntax = GSharp.Core.CodeAnalysis.Syntax.AccessorExpressionSyntax
import GSharpCallExpressionSyntax = GSharp.Core.CodeAnalysis.Syntax.CallExpressionSyntax
import GSharpFunctionDeclarationSyntax = GSharp.Core.CodeAnalysis.Syntax.FunctionDeclarationSyntax
import GSharpPropertyDeclarationSyntax = GSharp.Core.CodeAnalysis.Syntax.PropertyDeclarationSyntax
import GSharpStatementSyntax = GSharp.Core.CodeAnalysis.Syntax.StatementSyntax
import GSharpSyntaxNode = GSharp.Core.CodeAnalysis.Syntax.SyntaxNode
import GSharpSyntaxTree = GSharp.Core.CodeAnalysis.Syntax.SyntaxTree
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import Xunit

/// Issue #4612: keeps the `CS2GS-GENERIC-STORE-BRIDGE` report complete.
/// Every place in the translator that builds a `!!` must either hand it to
/// `ReportStoreBridge` (a store-position bridge), be inside
/// `ForgiveNullableReferenceValueCore` or its `InsertStoreNullAssertion` helper
/// (whose result the funnel reports),
/// or be listed below with the reason it is not a store into a slot. A new
/// emission point anywhere in the translator fails this test until it is
/// classified.
/// @remarks Discrimination witness (ADR-0154): adding a bare
/// `EnsureNonNullAssertion(x)` to any translator method, or removing a
/// `ReportStoreBridge` wrapper, changes a count below and fails the test.
open class Issue4612StoreBridgeInventoryTests {
    @Fact
    func EveryNonNullAssertion_IsAStoreBridgeOrListedWithAReason() {
        let repoRoot = Adr0169TranslatedAnalyzerHarness.FindRepoRoot()
        AssertInventory(repoRoot)
    }

    @Fact
    func GSharpCheckout_EveryNonNullAssertion_IsAStoreBridgeOrListedWithAReason() {
        // CI selects the C# fixture archive. Audit the G# checkout independently of that selection.
        let repoRoot = FindGSharpCheckoutRoot(AppContext.BaseDirectory)
        Assert.True(CommittedCompilerSource.IsGSharp(repoRoot), "expected the G# checkout, not the C# fixture archive")
        AssertInventory(repoRoot)
    }

    @Fact
    func DetachedTestOutput_UsesConfiguredGSharpSourceRoot() {
        let checkoutRoot = FindGSharpCheckoutRoot(AppContext.BaseDirectory)
        let originalRoot = Environment.GetEnvironmentVariable("CS2GS_TEST_SOURCE_ROOT")
        try {
            Environment.SetEnvironmentVariable("CS2GS_TEST_SOURCE_ROOT", checkoutRoot)
            Assert.Equal(checkoutRoot, FindGSharpCheckoutRoot(nil))
        } finally {
            Environment.SetEnvironmentVariable("CS2GS_TEST_SOURCE_ROOT", originalRoot)
        }
    }

    private func AssertInventory(repoRoot string) {
        let translatorDirectory = Path.Combine(repoRoot, "tools", "cs2gs", "Cs2Gs.Translator")
        let actual = SortedDictionary[string, int32](StringComparer.Ordinal)
        var funneled = 0
        var coreCalls = 0
        let isGSharp = CommittedCompilerSource.IsGSharp(repoRoot)
        if isGSharp {
            for file in CommittedCompilerSource.GSharpFiles(repoRoot, "tools/cs2gs/Cs2Gs.Translator") {
                let tree = GSharpSyntaxTree.Parse(File.ReadAllText(file))
                Assert.Empty(tree.Diagnostics)
                let nodes = DescendantsGSharp(tree.Root).ToList()
                for coreCall in nodes
                    .OfType[GSharpCallExpressionSyntax]()
                    .Where(
                        (call GSharpCallExpressionSyntax) -> call.Identifier.Text == "ForgiveNullableReferenceValueCore"
                    ) {
                    coreCalls++
                    Assert.True(
                        IsGSharpReportStoreBridgeArgument(coreCall),
                        "${Path.GetFileName(file)}: a ForgiveNullableReferenceValueCore call is not handed to ReportStoreBridge: ${coreCall.Identifier.Text}"
                    )
                }
                for site in nodes.OfType[GSharpCallExpressionSyntax]().Where(IsGSharpAssertionConstruction) {
                    let member = EnclosingGSharpMemberName(site)
                    if member == "EnsureNonNullAssertion" {
                        continue
                    }
                    if member == "ForgiveNullableReferenceValueCore" ||
                        member == "InsertStoreNullAssertion" ||
                        IsGSharpReportStoreBridgeArgument(site) {
                        funneled++
                        continue
                    }
                    actual[member] = if actual.TryGetValue(member, out var count) { count + 1 } else { 1 }
                }
            }
        } else {
            for file in Directory
                .GetFiles(translatorDirectory, "*.cs", SearchOption.AllDirectories)
                .Where(
                    (path string) -> !path.Contains(Path.DirectorySeparatorChar + "obj" + Path.DirectorySeparatorChar)
                ) {
                let root = CSharpSyntaxTree.ParseText(File.ReadAllText(file)).GetRoot()
                // ForgiveNullableReferenceValueCore's own `!!` constructions count
                // as funneled only because its result is handed to the funnel; pin
                // that every call of it is a ReportStoreBridge argument.
                for coreCall in root
                    .DescendantNodes()
                    .OfType[InvocationExpressionSyntax]()
                    .Where(
                        (call InvocationExpressionSyntax) -> RightmostName(
                            call.Expression
                        ) == "ForgiveNullableReferenceValueCore"
                    ) {
                    coreCalls++
                    Assert.True(
                        IsReportStoreBridgeArgument(coreCall),
                        "${Path.GetFileName(file)}: a ForgiveNullableReferenceValueCore call is not handed to ReportStoreBridge: $coreCall"
                    )
                }
                for site in root.DescendantNodes().Where(IsAssertionConstruction) {
                    let member = EnclosingMemberName(site)
                    if member == "EnsureNonNullAssertion" {
                        continue
                    }
                    if member == "ForgiveNullableReferenceValueCore" ||
                        member == "InsertStoreNullAssertion" ||
                        IsReportStoreBridgeArgument(site) {
                        funneled++
                        continue
                    }
                    actual[member] = if actual.TryGetValue(member, out var count) { count + 1 } else { 1 }
                }
            }
        }
        Assert.True(funneled >= 10, "expected the store bridges to be found; found $funneled")
        Assert.True(coreCalls >= 1, "expected ForgiveNullableReferenceValueCore to be called")
        let expected = SortedDictionary[string, int32](
            NotStoreBridges.ToDictionary(
                func(entry KeyValuePair[string, (Count int32, Reason string)]) string {
                    return entry.Key
                },
                (entry KeyValuePair[string, (Count int32, Reason string)]) -> entry.Value.Count
            ),
            StringComparer.Ordinal
        )
        // The pinned C# archive has an independent inventory. Do not mask changes to either source tree.
        if !isGSharp {
            expected.Remove("BuildBridgedTupleLeaf")
            expected.Remove("BuildBridgedTupleLiteral")
            expected.Remove("BuildCachedSwitchTypeConversion")
            expected.Remove("ConditionalGuardedReceiver")
            expected.Remove("ForgiveInitializerElementValueCore")
            expected.Remove("RewriteRecordDeconstruction")
            expected.Remove("TranslateConversionCapturingAndPatternTest")
            expected.Remove("TranslateInitializedEventRead")
            expected.Remove("TranslateLambda")
            expected.Remove("TryTranslateNullableEnumMethodGroup")
            expected.Remove("TranslateStaticExtensionReceiver")
            expected.Remove("TryBridgeTupleValue")
            expected.Remove("TryGetSharedRecordPatternTypeGuard")
            expected["BuildPatternNarrowingReplacement"] = 4
            expected["TranslateConditionalAccessWithLocalAssignmentSeam"] = 1
            expected["TranslateExpression"] = 1
            expected["TranslateIdentifierName"] = 1
            expected["TranslateReceiverWithNullForgiveness"] = 2
            expected["TranslateRecursivePatternTest"] = 3
            expected["TranslateVoidConditionalAccessWithLocalAssignmentSeam"] = 1
            expected["TryBuildNestedNegatedGuardHoist"] = 1
        }
        if !expected.SequenceEqual(actual) {
            let message = StringBuilder()
                .AppendLine("A `!!` construction in the translator is neither handed to ReportStoreBridge nor listed.")
                .AppendLine(
                    "Route a store-position bridge through ReportStoreBridge (#4612); list anything else with its reason."
                )
                .AppendLine("Actual non-store sites:")
            for entry in actual {
                message.AppendLine("  [\"${entry.Key}\"] = (${entry.Value}, ...),")
            }
            Assert.Fail(message.ToString())
        }
    }

    shared {
        // Stage-2 output can have no checkout ancestor. Its configured source root must still be a G# tree.
        private func FindGSharpCheckoutRoot(outputDirectory string?) string ->
        GsharpTestProjectRunner.FindRepoRootAbove(outputDirectory) ?? GsharpTestProjectRunner.FindRepoRoot()!!

        // Method name -> number of `!!` constructions in it that are not store
        // bridges, and why.
        private let NotStoreBridges Dictionary[string, (Count int32, Reason string)] = Dictionary[
            string,
            (Count int32, Reason string)
        ]{
            ["AssertFlowNarrowedNullableReference"] = (1, "C# flow analysis proved the value non-null here"),
            ["BuildBridgedTupleLeaf"] = (
                1,
                "converted tuple element handed to ReportStoreBridge on the next statement"
            ),
            ["BuildBridgedTupleLiteral"] = (1, "nested nullable value-tuple unwrap before rebuilding elements"),
            ["BuildCachedSwitchTypeConversion"] = (
                1,
                "read of a nullable conversion cache after its matched flag succeeds"
            ),
            ["BuildNegatedPatternBindingValue"] = (3, "pattern binding narrowed by the enclosing test"),
            ["BuildNullConditionalStaticExtensionHelper"] = (1, "receiver of a ?. helper, guarded by its nil test"),
            ["BuildPatternNarrowingReplacement"] = (6, "pattern binding narrowed by the enclosing test"),
            ["BuildPositiveValueGuardHoist"] = (1, "value narrowed by the hoisted guard"),
            ["ConditionalGuardedReceiver"] = (1, "conditional-access receiver after the nil guard, not a store"),
            ["EmitGuardedFieldLocalCaptures"] = (1, "field capture narrowed by its guard"),
            ["ForgiveInitializerElementValueCore"] = (
                1,
                "C# flow analysis proved the closure-assigned value non-null; the separate store bridge already reports"
            ),
            ["MaterializeFallbackPatternBindings"] = (1, "pattern binding narrowed by the enclosing test"),
            ["NarrowToType"] = (1, "type-test narrowing, not a store"),
            ["RewriteRecordDeconstruction"] = (
                3,
                "record Deconstruct receivers: imported instance, static extension receiver, and generated adapter"
            ),
            ["SnapshotReorderedDelegateTarget"] = (1, "delegate call receiver"),
            ["TranslateAssignmentAsExpression"] = (1, "result of an assignment expression, not a store"),
            ["TranslateAssignmentTarget"] = (2, "assignment-target receiver"),
            ["TranslateCast"] = (2, "cast operand"),
            ["TranslateCoalescingAssignmentAsExpression"] = (1, "result of ??=, not a store"),
            ["TranslateConversionCapturingAndPatternTest"] = (
                2,
                "two narrowed member receivers after successful conversion tests"
            ),
            ["TranslateExpression"] = (
                2,
                "the ??= hoisted assignment target and deferred coordinated-handler receiver dereference"
            ),
            ["TranslateExtendedPropertyLink"] = (
                2,
                "cached and local intermediate receivers after extended-property pattern guards"
            ),
            ["TranslateIdentifierName"] = (2, "recursive local function reference and a guarded quoted query binding"),
            ["TranslateInitializedEventRead"] = (1, "unconditional dereference of an event delegate"),
            ["TranslateInvocationCore"] = (2, "call receiver"),
            ["TranslateLambda"] = (
                1,
                "EF Core expression-tree collection ThenInclude navigation assertion erased by ExpressionTreeLowerer"
            ),
            ["TranslateListPatternTest"] = (1, "pattern subject narrowed by the test"),
            ["TranslateMemberAccess"] = (1, "member-access receiver"),
            ["TranslateNotPatternTest"] = (1, "pattern subject narrowed by the test"),
            ["TranslatePatternTest"] = (1, "pattern subject narrowed by the test"),
            ["TranslateReceiverWithNullForgiveness"] = (1, "dereference receiver"),
            ["TranslateRecursivePatternTest"] = (
                5,
                "pattern bindings and member receivers narrowed by type or nil guards, including cached record receivers"
            ),
            ["TranslateStaticExtensionReceiver"] = (1, "deferred coordinated-handler extension receiver dereference"),
            ["TranslateYieldStatement"] = (1, "C# flow analysis proved the yielded value non-null"),
            ["TryBridgeTupleValue"] = (1, "nullable value-tuple unwrap before rebuilding elements"),
            ["TryBuildPositiveGuardHoist"] = (1, "value narrowed by the hoisted guard"),
            ["TryGetSharedRecordPatternTypeGuard"] = (
                3,
                "guarded pattern-temp capture and two receiver reads after the shared record type guard"
            ),
            ["TryTranslateAnalyzerMemberAccess"] = (1, "analyzer-API member-access receiver"),
            ["TryTranslateAnalyzerTypeNameSwitch"] = (1, "analyzer-API switch subject"),
            ["TryTranslateNullableEnumMethodGroup"] = (1, "nil receiver check at delegate creation")
        }

        private func IsAssertionConstruction(node SyntaxNode) bool -> switch node {
            case creation is ObjectCreationExpressionSyntax: RightmostName(
                creation.Type
            ) == "NonNullAssertionExpression"
            case invocation is InvocationExpressionSyntax: RightmostName(
                invocation.Expression
            ) == "EnsureNonNullAssertion"
            default: false
        }

        private func IsReportStoreBridgeArgument(site SyntaxNode) bool {
            for var node SyntaxNode? = site.Parent; node != nil && !(node is StatementSyntax); node = node!!.Parent {
                // The `!!` (or the core result) must be the funnel's third
                // argument, `bridged`: anywhere else the funnel reports nothing.
                if node is ArgumentSyntax argument &&
                    argument.Parent is ArgumentListSyntax list &&
                    list.Parent is InvocationExpressionSyntax invocation &&
                    (RightmostName(invocation.Expression) is "ReportStoreBridge" or "ReportForgivenStoreBridge") {
                    // The assertion or core call itself, not something wrapping it.
                    return list.Arguments.IndexOf(argument) == 2 && argument.Expression == site
                }
            }
            return false
        }

        // The identifier a (possibly qualified or `this.`-prefixed) name ends in.
        private func RightmostName(node SyntaxNode) string? -> switch node {
            case simple is SimpleNameSyntax: simple.Identifier.ValueText
            case qualified is QualifiedNameSyntax: qualified.Right.Identifier.ValueText
            case alias is AliasQualifiedNameSyntax: alias.Name.Identifier.ValueText
            case access is MemberAccessExpressionSyntax: access.Name.Identifier.ValueText
            default: default(string?)
        }

        private func EnclosingMemberName(site SyntaxNode) string {
            for node in site.Ancestors() {
                switch node {
                    case method is MethodDeclarationSyntax {
                        return method.Identifier.ValueText
                    }
                    case property is PropertyDeclarationSyntax {
                        return property.Identifier.ValueText
                    }
                    case constructor is ConstructorDeclarationSyntax {
                        return constructor.Identifier.ValueText
                    }
                }
            }
            return "<top level>"
        }

        private func DescendantsGSharp(node GSharpSyntaxNode) sequence[GSharpSyntaxNode] {
            yield node
            for child in node.GetChildren() {
                for descendant in DescendantsGSharp(child) {
                    yield descendant
                }
            }
        }

        private func IsGSharpAssertionConstruction(call GSharpCallExpressionSyntax) bool -> call
            .Identifier
            .Text is "NonNullAssertionExpression" or
            "EnsureNonNullAssertion"

        private func IsGSharpReportStoreBridgeArgument(site GSharpCallExpressionSyntax) bool {
            let expression GSharpSyntaxNode = if site.Parent is GSharpAccessorExpressionSyntax accessor &&
                accessor.RightPart == site {
                accessor
            } else {
                site
            }
            for var node GSharpSyntaxNode? = expression.Parent;
                node != nil && !(node is GSharpStatementSyntax);
                node = node!!.Parent {
                if node is GSharpCallExpressionSyntax invocation &&
                    (invocation.Identifier.Text is "ReportStoreBridge" or "ReportForgivenStoreBridge") {
                    return invocation.Arguments.Count > 2 && invocation.Arguments[2] == expression
                }
            }
            return false
        }

        private func EnclosingGSharpMemberName(site GSharpSyntaxNode) string {
            for var node GSharpSyntaxNode? = site.Parent; node != nil; node = node!!.Parent {
                switch node {
                    case function is GSharpFunctionDeclarationSyntax {
                        return function.Identifier.Text
                    }
                    case property is GSharpPropertyDeclarationSyntax {
                        return property.Identifier.Text
                    }
                }
            }
            return "<top level>"
        }
    }
}
