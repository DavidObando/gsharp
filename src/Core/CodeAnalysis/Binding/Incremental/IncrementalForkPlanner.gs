// <copyright file="IncrementalForkPlanner.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Compilation
import CompilationType = GSharp.Core.CodeAnalysis.Compilation.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Text

/// Planned non-retiring incremental fork state produced by (cref:IncrementalForkPlanner) (#6269, #6270).
internal class IncrementalForkPlan {
    internal init(
        report IncrementalReuseReport,
        forkGlobalScope BoundGlobalScope? = nil,
        overlay SymbolMemberOverlay? = nil,
        dirtyTrees ImmutableHashSet[SyntaxTree]? = nil,
        dirtyMembers ImmutableHashSet[FunctionSymbol]? = nil
    ) {
        Report = report
        ForkGlobalScope = forkGlobalScope
        Overlay = overlay
        DirtyTrees = dirtyTrees
        DirtyMembers = dirtyMembers
    }

    internal prop Succeeded bool -> Report.Reused && ForkGlobalScope != nil && Overlay != nil

    internal prop Report IncrementalReuseReport {
        get;
    }

    internal prop ForkGlobalScope BoundGlobalScope? {
        get;
    }

    internal prop Overlay SymbolMemberOverlay? {
        get;
    }

    internal prop DirtyTrees ImmutableHashSet[SyntaxTree]? {
        get;
    }

    internal prop DirtyMembers ImmutableHashSet[FunctionSymbol]? {
        get;
    }
}

/// Plans non-retiring incremental forks for body-only edits (#6269) and method/function-level
/// declaration edits (#6270) without mutating the base compilation or its symbols.
internal shared class IncrementalForkPlanner {
    private enum EventAccessorKind {
        Add,
        Remove,
        Raise
    }
    private const MemberBodyPlaceholder string = "\u0000\u0000GS_BODY\u0000\u0000"

    private let RestrictedNonPrivateNames HashSet[string] = HashSet[string](
        []string{
            "Main",
            "GetEnumerator",
            "GetAsyncEnumerator",
            "MoveNext",
            "Dispose",
            "DisposeAsync",
            "GetAwaiter",
            "Add",
            "Deconstruct",
            "Slice",
            "Equals",
            "GetHashCode",
            "ToString",
            "CompareTo",
            "TryFormat",
            "AppendLiteral",
            "AppendFormatted",
            "Clone",
            "PrintMembers"
        },
        StringComparer.Ordinal
    )

    private let RestrictedMethodAttributes HashSet[string] = HashSet[string](
        []string{
            "DllImport",
            "DllImportAttribute",
            "LibraryImport",
            "LibraryImportAttribute",
            "Conditional",
            "ConditionalAttribute",
            "ExtensionOwner",
            "ExtensionOwnerAttribute",
            "Obsolete",
            "ObsoleteAttribute",
            "ModuleInitializer",
            "ModuleInitializerAttribute"
        },
        StringComparer.Ordinal
    )

    /// Attempts to build a non-mutating incremental fork plan replacing [`oldTrees`](paramref) with
    /// [`newTrees`](paramref) over [`baseScope`](paramref).
    internal func TryPlan(
        baseCompilation CompilationType,
        baseScope BoundGlobalScope?,
        oldTrees ImmutableArray[SyntaxTree],
        newTrees ImmutableArray[SyntaxTree]
    ) IncrementalForkPlan {
        let changedTreeCount = oldTrees.Length
        if baseCompilation.Submission != nil {
            return Miss(
                IncrementalReuseMissReason.SubmissionCompilation,
                "Interactive submission compilations always bind from scratch.",
                changedTreeCount
            )
        }
        if baseScope == nil || baseScope.ConditionalCompilation == nil {
            return Miss(
                IncrementalReuseMissReason.BaseNotBound,
                "The base compilation has no bound global scope.",
                changedTreeCount
            )
        }
        if baseScope.Previous != nil || baseScope.HasNativeProtocols {
            return Miss(
                IncrementalReuseMissReason.NativeProtocolsPresent,
                "Compilations with native protocols bind from scratch.",
                changedTreeCount
            )
        }
        if changedTreeCount == 0 {
            let emptyOverlay = SymbolMemberOverlay(
                Dictionary[SyntaxNode, SyntaxNode](ReferenceEqualityComparer.Instance),
                Dictionary[PropertySymbol, (BlockStatementSyntax?, BlockStatementSyntax?)](
                    ReferenceEqualityComparer.Instance
                ),
                Dictionary[EventSymbol, (BlockStatementSyntax?, BlockStatementSyntax?, BlockStatementSyntax?)](
                    ReferenceEqualityComparer.Instance
                ),
                Dictionary[StructSymbol, StructMethodOverlay](ReferenceEqualityComparer.Instance)
            )
            let forkScope = baseScope.CreateForkCopy(baseScope.Diagnostics, baseScope.Functions, baseScope.FailedCalls)
            return IncrementalForkPlan(
                IncrementalReuseReport(
                    IncrementalReuseKind.BodyOnlyReuse,
                    IncrementalReuseMissReason.None,
                    missDetail: nil,
                    changedTreeCount: 0,
                    changedMemberCount: 0,
                    dependentBodyCount: 0
                ),
                forkScope,
                emptyOverlay,
                ImmutableHashSet[SyntaxTree].Empty,
                ImmutableHashSet[FunctionSymbol].Empty
            )
        }

        let effectiveRefs = baseCompilation.References ?? baseScope.References
        let treeIndex = baseScope.GetOrBuildTreeIndex()
        let hasSuspendingInBase = treeIndex.HasAnySuspendingFunction
        let checkSuspensionSyntax = hasSuspendingInBase ||
            (effectiveRefs != nil && ChannelRuntimeBinder(effectiveRefs).IsAvailable)

        let oldTreeSet = HashSet[SyntaxTree](ReferenceEqualityComparer.Instance)
        let treePairs = List[TreePair](changedTreeCount)
        var allBodyOnly = true
        var anyTopLevelStatements = false

        for var i = 0; i < changedTreeCount; i++ {
            let oldTree = oldTrees[i]
            let newTree = newTrees[i]
            if oldTree.Text == nil || newTree.Text == nil {
                return Miss(
                    IncrementalReuseMissReason.UnsupportedConstruct,
                    "An edited syntax tree has no source text.",
                    changedTreeCount
                )
            }
            let oldScan = SyntaxTreeDeclarationScan.Get(oldTree)
            let newScan = SyntaxTreeDeclarationScan.Get(newTree)
            oldScan.EnsureBodyFacts()
            newScan.EnsureBodyFacts()
            if oldScan.HasConditionalInclusion || newScan.HasConditionalInclusion {
                return Miss(
                    IncrementalReuseMissReason.ConditionalInclusionPresent,
                    "An edited syntax tree contains conditional inclusion annotations.",
                    changedTreeCount
                )
            }
            let ccDiag = DiagnosticBag()
            baseScope.ConditionalCompilation!!.Validate(newTree, ccDiag)
            if ccDiag.Any((d Diagnostic) -> d.IsError) {
                return Miss(
                    IncrementalReuseMissReason.ConditionalInclusionPresent,
                    "An edited syntax tree has conditional compilation errors.",
                    changedTreeCount
                )
            }
            if oldScan.HasRichAnonymous || newScan.HasRichAnonymous {
                return Miss(
                    IncrementalReuseMissReason.UnsupportedConstruct,
                    "An edited syntax tree contains rich anonymous objects.",
                    changedTreeCount
                )
            }
            if oldScan.HasTopLevelStatements || newScan.HasTopLevelStatements {
                anyTopLevelStatements = true
                if !CanReuseTopLevelStatements(treeIndex, oldTree, newTree, oldScan, newScan) {
                    return Miss(
                        IncrementalReuseMissReason.UnsupportedConstruct,
                        "An edited syntax tree contains top-level statements that cannot be reused incrementally.",
                        changedTreeCount
                    )
                }
            }
            if IncrementalGlobalScopeReuse.AreTopLevelCallEffectsAffectedByEdit(
                baseScope.TopLevelCallEffects,
                oldTree,
                newTree,
                oldScan,
                newScan
            ) {
                return Miss(
                    IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged,
                    "An edited syntax tree affects cross-body dependencies of top-level statements.",
                    changedTreeCount
                )
            }
            if checkSuspensionSyntax && (oldScan.HasSuspensionSyntax || newScan.HasSuspensionSyntax) {
                return Miss(
                    IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged,
                    "An edited syntax tree contains suspension constructs.",
                    changedTreeCount
                )
            }
            if oldScan.HasAsyncSequenceYieldFunction || newScan.HasAsyncSequenceYieldFunction {
                return Miss(
                    IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged,
                    "An edited syntax tree changes async-iterator yield classification.",
                    changedTreeCount
                )
            }
            let oldBodies = oldScan.OuterBodySpans
            let newBodies = newScan.OuterBodySpans
            if HasParseErrorOutsideBodies(oldTree, oldBodies) {
                return Miss(
                    IncrementalReuseMissReason.DeclarationErrorInEditedTree,
                    "The base syntax tree has parse errors.",
                    changedTreeCount
                )
            }
            if HasDeclarationErrorInScope(baseScope, oldTree) {
                return Miss(
                    IncrementalReuseMissReason.DeclarationErrorInEditedTree,
                    "The base syntax tree contributed a declaration-level error.",
                    changedTreeCount
                )
            }
            let oldSkeleton = IncrementalGlobalScopeReuse.BuildSkeleton(oldTree.Text, oldBodies)
            let newSkeleton = IncrementalGlobalScopeReuse.BuildSkeleton(newTree.Text, newBodies)
            let isBodyOnly = oldBodies.Count == newBodies.Count &&
                string.Equals(oldSkeleton, newSkeleton, StringComparison.Ordinal)
            if !isBodyOnly {
                allBodyOnly = false
                if HasParseErrorOutsideBodies(newTree, newBodies) {
                    return Miss(
                        IncrementalReuseMissReason.DeclarationErrorInEditedTree,
                        "The edited syntax tree has parse errors outside member bodies.",
                        changedTreeCount
                    )
                }
            }
            oldTreeSet.Add(oldTree)
            treePairs.Add(TreePair(oldTree, newTree, oldBodies, newBodies, isBodyOnly))
        }

        if allBodyOnly {
            return BuildBodyOnlyPlan(baseScope, treeIndex, treePairs)
        }
        if anyTopLevelStatements {
            return Miss(
                IncrementalReuseMissReason.UnsupportedConstruct,
                "Top-level statements support body-only incremental reuse only.",
                changedTreeCount
            )
        }
        return BuildMemberLevelPlan(baseCompilation, baseScope, effectiveRefs, oldTreeSet, treePairs)
    }

    /// Attempts a single-level body-only fork plan from an existing fork's unmutated origin scope (#6426).
    internal func TryPlanBodyOnlyFromOrigin(
        originScope BoundGlobalScope?,
        references ReferenceResolver?,
        oldTrees ImmutableArray[SyntaxTree],
        newTrees ImmutableArray[SyntaxTree]
    ) IncrementalForkPlan {
        let changedTreeCount = oldTrees.Length
        if originScope == nil || originScope.ConditionalCompilation == nil {
            return Miss(
                IncrementalReuseMissReason.BaseNotBound,
                "The base compilation has no bound global scope.",
                changedTreeCount
            )
        }
        if originScope.Previous != nil || originScope.HasNativeProtocols {
            return Miss(
                IncrementalReuseMissReason.NativeProtocolsPresent,
                "Compilations with native protocols bind from scratch.",
                changedTreeCount
            )
        }
        let effectiveRefs = references ?? originScope.References
        let treeIndex = originScope.GetOrBuildTreeIndex()
        let hasSuspendingInBase = treeIndex.HasAnySuspendingFunction
        let checkSuspensionSyntax = hasSuspendingInBase ||
            (effectiveRefs != nil && ChannelRuntimeBinder(effectiveRefs).IsAvailable)

        let treePairs = List[TreePair](changedTreeCount)
        for var i = 0; i < changedTreeCount; i++ {
            let oldTree = oldTrees[i]
            let newTree = newTrees[i]
            if oldTree.Text == nil || newTree.Text == nil {
                return Miss(
                    IncrementalReuseMissReason.UnsupportedConstruct,
                    "An edited syntax tree has no source text.",
                    changedTreeCount
                )
            }
            let oldScan = SyntaxTreeDeclarationScan.Get(oldTree)
            let newScan = SyntaxTreeDeclarationScan.Get(newTree)
            oldScan.EnsureBodyFacts()
            newScan.EnsureBodyFacts()
            if oldScan.HasConditionalInclusion || newScan.HasConditionalInclusion {
                return Miss(
                    IncrementalReuseMissReason.ConditionalInclusionPresent,
                    "An edited syntax tree contains conditional inclusion annotations.",
                    changedTreeCount
                )
            }
            let ccDiag = DiagnosticBag()
            originScope.ConditionalCompilation!!.Validate(newTree, ccDiag)
            if ccDiag.Any((d Diagnostic) -> d.IsError) {
                return Miss(
                    IncrementalReuseMissReason.ConditionalInclusionPresent,
                    "An edited syntax tree has conditional compilation errors.",
                    changedTreeCount
                )
            }
            if oldScan.HasRichAnonymous || newScan.HasRichAnonymous {
                return Miss(
                    IncrementalReuseMissReason.UnsupportedConstruct,
                    "An edited syntax tree contains rich anonymous objects.",
                    changedTreeCount
                )
            }
            if oldScan.HasTopLevelStatements || newScan.HasTopLevelStatements {
                if !CanReuseTopLevelStatements(treeIndex, oldTree, newTree, oldScan, newScan) {
                    return Miss(
                        IncrementalReuseMissReason.UnsupportedConstruct,
                        "An edited syntax tree contains top-level statements that cannot be reused incrementally.",
                        changedTreeCount
                    )
                }
            }
            if IncrementalGlobalScopeReuse.AreTopLevelCallEffectsAffectedByEdit(
                originScope.TopLevelCallEffects,
                oldTree,
                newTree,
                oldScan,
                newScan
            ) {
                return Miss(
                    IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged,
                    "An edited syntax tree affects cross-body dependencies of top-level statements.",
                    changedTreeCount
                )
            }
            if checkSuspensionSyntax && (oldScan.HasSuspensionSyntax || newScan.HasSuspensionSyntax) {
                return Miss(
                    IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged,
                    "An edited syntax tree contains suspension constructs.",
                    changedTreeCount
                )
            }
            if oldScan.HasAsyncSequenceYieldFunction || newScan.HasAsyncSequenceYieldFunction {
                return Miss(
                    IncrementalReuseMissReason.SuspensionOrCrossBodyEffectChanged,
                    "An edited syntax tree changes async-iterator yield classification.",
                    changedTreeCount
                )
            }
            let oldBodies = oldScan.OuterBodySpans
            let newBodies = newScan.OuterBodySpans
            if HasParseErrorOutsideBodies(oldTree, oldBodies) {
                return Miss(
                    IncrementalReuseMissReason.DeclarationErrorInEditedTree,
                    "The base syntax tree has parse errors.",
                    changedTreeCount
                )
            }
            if HasDeclarationErrorInScope(originScope, oldTree) {
                return Miss(
                    IncrementalReuseMissReason.DeclarationErrorInEditedTree,
                    "The base syntax tree contributed a declaration-level error.",
                    changedTreeCount
                )
            }
            let oldSkeleton = IncrementalGlobalScopeReuse.BuildSkeleton(oldTree.Text, oldBodies)
            let newSkeleton = IncrementalGlobalScopeReuse.BuildSkeleton(newTree.Text, newBodies)
            if oldBodies.Count != newBodies.Count ||
                !string.Equals(oldSkeleton, newSkeleton, StringComparison.Ordinal) {
                return Miss(
                    IncrementalReuseMissReason.OverlayMappingFailed,
                    "Declaration skeleton changed across chained fork replacement.",
                    changedTreeCount
                )
            }
            treePairs.Add(TreePair(oldTree, newTree, oldBodies, newBodies, isBodyOnly: true))
        }
        return BuildBodyOnlyPlan(originScope, treeIndex, treePairs)
    }

    // Call-site identities include the whole source text. Editing any body in a file can
    // therefore change an unchanged call's interception even if its own body was reused.
    private func EditedTreeHasInterceptorTarget(baseScope BoundGlobalScope, treePairs List[TreePair]) bool {
        let trees = List[SyntaxTree]()
        for pair in treePairs {
            trees.Add(pair.OldTree)
            trees.Add(pair.NewTree)
        }
        return TreesHaveInterceptorTarget(baseScope, trees)
    }

    /// PR #6864 review: the one decision both incremental paths take about an
    /// edited file and interception. The fork planner and the in-place
    /// body-only re-point of (cref:CompilationType.ReplaceSyntaxTree) must
    /// decline the same edits, because a call-site key hashes the whole file
    /// text: reusing an initializer or body tree that still points at the old
    /// text keeps a stale `@InterceptsLocation` matching.
    /// @param baseScope The declarations of the compilation being edited.
    /// @param trees The trees the edit replaces, old and new.
    /// @returns Whether one of those trees contains an interceptor target call.
    internal func TreesHaveInterceptorTarget(baseScope BoundGlobalScope, trees IEnumerable[SyntaxTree]) bool {
        // A bound scope already knows its interceptor index (nil when it has none); rebuild it
        // from the declarations only for a scope whose set is unknown.
        let targetKeys = if baseScope.InterceptorFunctions.IsDefault {
            CollectTargetIndex(baseScope)
        } else {
            baseScope.InterceptorIndex
        }
        if targetKeys == nil || targetKeys.Count == 0 {
            return false
        }
        for tree in trees {
            for call in tree.Root.DescendantNodesAndSelf().OfType[CallExpressionSyntax]() {
                if InvocationInterception.Key(call) is {} key && targetKeys.ContainsKey(key) {
                    return true
                }
            }
        }
        return false
    }

    private func CollectTargetIndex(baseScope BoundGlobalScope) Dictionary[string, InterceptorMapping] {
        let declared = List[FunctionSymbol](baseScope.Functions)
        for type in baseScope.Structs {
            declared.AddRange(type.Methods)
            declared.AddRange(type.StaticMethods)
        }
        for type in baseScope.Interfaces {
            declared.AddRange(type.Methods)
            declared.AddRange(type.StaticMethods)
            declared.AddRange(type.PrivateMethods)
            declared.AddRange(type.StaticPrivateMethods)
        }
        return InvocationInterceptorLowerer.TargetIndex(declared)
    }

    // ---- Path 1: Non-mutating body-only fork (#6269) ----
    private func BuildBodyOnlyPlan(
        baseScope BoundGlobalScope,
        treeIndex GlobalScopeTreeIndex,
        treePairs List[TreePair]
    ) IncrementalForkPlan {
        if EditedTreeHasInterceptorTarget(baseScope, treePairs) {
            return Miss(
                IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                "An edited source file changes interceptor call-site identities.",
                treePairs.Count
            )
        }
        let syntaxMap = Dictionary[SyntaxNode, SyntaxNode](ReferenceEqualityComparer.Instance)
        let propertyAccessors = Dictionary[
            PropertySymbol,
            (Getter BlockStatementSyntax?, Setter BlockStatementSyntax?)
        ](ReferenceEqualityComparer.Instance)
        let eventAccessors = Dictionary[
            EventSymbol,
            (Add BlockStatementSyntax?, Remove BlockStatementSyntax?, Raise BlockStatementSyntax?)
        ](ReferenceEqualityComparer.Instance)
        let partialStructUpdates = Dictionary[
            StructSymbol,
            List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]
        ](ReferenceEqualityComparer.Instance)
        let partialInterfaceUpdates = Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ](ReferenceEqualityComparer.Instance)
        let spanMapsByOldTree = Dictionary[SyntaxTree, BodyGapSpanMap](ReferenceEqualityComparer.Instance)
        let treeAliases = Dictionary[SyntaxTree, SyntaxTree](treePairs.Count, ReferenceEqualityComparer.Instance)

        var anyTopLevelWithDifferentText = false
        for pair in treePairs {
            let oldTree = pair.OldTree
            let newTree = pair.NewTree
            treeAliases[newTree] = oldTree
            let spanMap = BodyGapSpanMap(pair.OldBodies, pair.NewBodies)
            spanMapsByOldTree[oldTree] = spanMap

            let oldScan = SyntaxTreeDeclarationScan.Get(oldTree)
            let newScan = SyntaxTreeDeclarationScan.Get(newTree)
            if !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Imports, newScan.Imports, out var importMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Functions, newScan.Functions, out var functionMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Structs, newScan.Structs, out var structMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Interfaces, newScan.Interfaces, out var interfaceMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(
                    oldScan.Constructors,
                    newScan.Constructors,
                    out var constructorMap
                ) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Deinits, newScan.Deinits, out var deinitMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Fields, newScan.Fields, out var fieldMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Properties, newScan.Properties, out var propertyMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Events, newScan.Events, out var eventMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Enums, newScan.Enums, out var enumMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.Delegates, newScan.Delegates, out var delegateMap) ||
                !SyntaxTreeDeclarationScan.TryBuildMap(oldScan.TypeAliases, newScan.TypeAliases, out var typeAliasMap) {
                return Miss(
                    IncrementalReuseMissReason.OverlayMappingFailed,
                    "Declaration counts differed across body-only trees.",
                    treePairs.Count
                )
            }

            if !MapBodyOnlyTreeSymbols(
                treeIndex,
                oldTree,
                importMap,
                functionMap,
                structMap,
                interfaceMap,
                constructorMap,
                deinitMap,
                fieldMap,
                propertyMap,
                eventMap,
                enumMap,
                delegateMap,
                typeAliasMap,
                syntaxMap,
                propertyAccessors,
                eventAccessors,
                partialStructUpdates,
                partialInterfaceUpdates
            ) {
                return Miss(
                    IncrementalReuseMissReason.OverlayMappingFailed,
                    "Could not map every edited symbol declaration onto the new tree.",
                    treePairs.Count
                )
            }
            if oldScan.HasTopLevelStatements {
                if !MapTopLevelGlobalsForOverlay(treeIndex, oldTree, newTree, spanMap, syntaxMap) {
                    return Miss(
                        IncrementalReuseMissReason.OverlayMappingFailed,
                        "Could not map top-level global variable declarations onto the new tree.",
                        treePairs.Count
                    )
                }
                if !object.ReferenceEquals(oldTree.Text, newTree.Text) {
                    anyTopLevelWithDifferentText = true
                }
            }
        }

        ApplyPartialStructDeclarationOverlays(partialStructUpdates, syntaxMap)
        ApplyPartialInterfaceDeclarationOverlays(partialInterfaceUpdates, syntaxMap)

        if !TryRelocateBodyOnlyDiagnostics(
            baseScope.Diagnostics,
            treePairs,
            spanMapsByOldTree,
            out var relocatedDiags
        ) {
            return Miss(
                IncrementalReuseMissReason.DeclarationErrorInEditedTree,
                "Could not relocate a declaration diagnostic across the edited tree.",
                treePairs.Count
            )
        }

        let repointedTrees = ImmutableArray.CreateBuilder[(OldTree SyntaxTree, NewTree SyntaxTree)](treePairs.Count)
        for pair in treePairs {
            repointedTrees.Add((pair.OldTree, pair.NewTree))
        }
        let topLevelRelocator = if anyTopLevelWithDifferentText {
            BuildTopLevelDiagnosticRelocator(treePairs, spanMapsByOldTree)
        } else {
            default(((Diagnostic) -> Diagnostic?)?)
        }
        let overlay = SymbolMemberOverlay(
            syntaxMap,
            propertyAccessors,
            eventAccessors,
            Dictionary[StructSymbol, StructMethodOverlay](ReferenceEqualityComparer.Instance),
            repointedTrees.MoveToImmutable(),
            topLevelRelocator
        )
        let forkScope = baseScope.CreateForkCopy(relocatedDiags, baseScope.Functions, baseScope.FailedCalls)
        forkScope.AttachSharedTreeIndex(treeIndex, treeAliases)
        forkScope.ShareCachedBodyParentScopeFrom(baseScope)
        let dirtyTrees = ImmutableHashSet.CreateRange[SyntaxTree](
            ReferenceEqualityComparer.Instance,
            treePairs.Select((p TreePair) -> p.NewTree)
        )
        return IncrementalForkPlan(
            IncrementalReuseReport(
                IncrementalReuseKind.BodyOnlyReuse,
                IncrementalReuseMissReason.None,
                missDetail: nil,
                changedTreeCount: treePairs.Count,
                changedMemberCount: 0,
                dependentBodyCount: 0
            ),
            forkScope,
            overlay,
            dirtyTrees,
            ImmutableHashSet[FunctionSymbol].Empty
        )
    }

    private func CanReuseTopLevelStatements(
        treeIndex GlobalScopeTreeIndex,
        oldTree SyntaxTree,
        newTree SyntaxTree,
        oldScan SyntaxTreeDeclarationScan,
        newScan SyntaxTreeDeclarationScan
    ) bool {
        if !oldScan.HasTopLevelStatements || !newScan.HasTopLevelStatements {
            return false
        }
        if treeIndex.HasAnySuspendingFunction || treeIndex.HasAnyReturnTypeInferred {
            return false
        }
        if oldScan.HasSuspensionSyntax ||
            newScan.HasSuspensionSyntax ||
            oldScan.HasYieldStatement ||
            newScan.HasYieldStatement ||
            oldScan.HasAsyncSequenceYieldFunction ||
            newScan.HasAsyncSequenceYieldFunction ||
            oldScan.HasInferredAnonymousReturn ||
            newScan.HasInferredAnonymousReturn {
            return false
        }
        let oldPrefix = oldTree.Prefix
        let newPrefix = newTree.Prefix
        if oldPrefix == nil && newPrefix == nil {
            return true
        }
        if oldPrefix == nil && newPrefix != nil {
            return IncrementalGlobalScopeReuse.KeepsEveryLaterDeclaration(newTree)
        }
        if oldPrefix != nil && newPrefix != nil {
            if IncrementalGlobalScopeReuse.KeepsEveryLaterDeclaration(oldTree) &&
                IncrementalGlobalScopeReuse.KeepsEveryLaterDeclaration(newTree) {
                return true
            }
            return IncrementalGlobalScopeReuse.IsNothingInOpenMemberAfterGlobals(oldTree, oldScan) &&
                IncrementalGlobalScopeReuse.IsNothingInOpenMemberAfterGlobals(newTree, newScan) &&
                oldScan.OpenMemberBodyStart == newScan.OpenMemberBodyStart
        }
        return false
    }

    private func MapTopLevelGlobalsForOverlay(
        treeIndex GlobalScopeTreeIndex,
        oldTree SyntaxTree,
        newTree SyntaxTree,
        spanMap BodyGapSpanMap,
        syntaxMap Dictionary[SyntaxNode, SyntaxNode]
    ) bool {
        let oldGlobalNodes = IncrementalGlobalScopeReuse.GlobalStatementNodes(oldTree)
        let newGlobalNodes = IncrementalGlobalScopeReuse.GlobalStatementNodes(newTree)
        if oldGlobalNodes.Count != newGlobalNodes.Count {
            return false
        }
        if oldGlobalNodes.Count == 0 {
            return true
        }
        let globalMap = Dictionary[SyntaxNode, SyntaxNode](oldGlobalNodes.Count, ReferenceEqualityComparer.Instance)
        for var i = 0; i < oldGlobalNodes.Count; i++ {
            let before = oldGlobalNodes[i]
            let after = newGlobalNodes[i]
            if before.Kind != after.Kind ||
                !spanMap.TryMapSpan(before.Span, out var expectedSpan) ||
                expectedSpan.Start != after.Span.Start ||
                expectedSpan.Length != after.Span.Length {
                return false
            }
            globalMap[before] = after
        }
        let members = treeIndex.GetMembers(oldTree)
        for variable in members.Variables {
            if variable.RawDeclaringSyntax is not{} rawDecl || !object.ReferenceEquals(rawDecl.SyntaxTree, oldTree) {
                continue
            }
            if !globalMap.TryGetValue(rawDecl, out var updatedDecl) {
                return false
            }
            syntaxMap[rawDecl] = updatedDecl
        }
        return true
    }

    private func BuildTopLevelDiagnosticRelocator(
        treePairs List[TreePair],
        spanMapsByOldTree Dictionary[SyntaxTree, BodyGapSpanMap]
    )(Diagnostic) -> Diagnostic? {
        let pairByOldText = Dictionary[SourceText, TreePair](ReferenceEqualityComparer.Instance)
        let pairByFileName = Dictionary[string, TreePair](StringComparer.OrdinalIgnoreCase)
        for pair in treePairs {
            pairByOldText[pair.OldTree.Text] = pair
            if !string.IsNullOrEmpty(pair.OldTree.Text.FileName) {
                pairByFileName[pair.OldTree.Text.FileName] = pair
            }
        }
        return (diagnostic Diagnostic) -> {
            let pair = FindPairForLocation(diagnostic.Location, pairByOldText, pairByFileName)
            if pair == nil {
                if TryRelocateAdditionalOnly(
                    diagnostic,
                    pairByOldText,
                    pairByFileName,
                    spanMapsByOldTree,
                    out var movedAdditional
                ) {
                    return movedAdditional
                }
                return diagnostic
            }
            let spanMap = spanMapsByOldTree[pair.OldTree]
            if TryRelocateDiagnostic(
                diagnostic,
                pair.OldTree.Text,
                pair.NewTree.Text,
                (span TextSpan) -> if spanMap.TryMapSpan(span, out var mapped) { mapped } else { default(TextSpan?) },
                out var movedDiag
            ) {
                return movedDiag
            }
            return diagnostic
        }
    }

    // #6765: a member-level fork can add, replace or remove an interceptor, so it recomputes the set
    // from its own declarations instead of carrying the base's. A default result keeps the meaning
    // "unknown", which only a scope that was never bound can have.
    private func ForkInterceptors(
        baseScope BoundGlobalScope,
        topLevelFunctions ImmutableArray[FunctionSymbol],
        structMethodOverlays Dictionary[StructSymbol, StructMethodOverlay],
        removed HashSet[FunctionSymbol]
    ) ImmutableArray[FunctionSymbol] {
        if baseScope.InterceptorFunctions.IsDefault {
            return default(ImmutableArray[FunctionSymbol])
        }
        let visible = List[FunctionSymbol](topLevelFunctions)
        for type in baseScope.Structs {
            if structMethodOverlays.TryGetValue(type, out var overlay) {
                visible.AddRange(overlay.InstanceMethods)
                visible.AddRange(overlay.StaticMethods)
            } else {
                visible.AddRange(type.GetDeclaredInstanceMethods())
                visible.AddRange(type.StaticMethods)
            }
            for constructor in type.ExplicitConstructors {
                visible.Add(constructor.Function)
            }
        }
        for type in baseScope.Interfaces {
            visible.AddRange(type.Methods)
            visible.AddRange(type.StaticMethods)
            visible.AddRange(type.PrivateMethods)
            visible.AddRange(type.StaticPrivateMethods)
        }
        return InvocationInterceptorLowerer
            .CandidateFunctions(visible.Where((function FunctionSymbol) -> !removed.Contains(function)))
            .OrderBy((function FunctionSymbol) -> function, SymbolSourceOrderComparer.Instance)
            .ToImmutableArray()
    }

    // ---- Path 2: Non-mutating member-level reuse (#6270) ----
    private func BuildMemberLevelPlan(
        baseCompilation CompilationType,
        baseScope BoundGlobalScope,
        references ReferenceResolver?,
        oldTreeSet HashSet[SyntaxTree],
        treePairs List[TreePair]
    ) IncrementalForkPlan {
        let syntaxMap = Dictionary[SyntaxNode, SyntaxNode](ReferenceEqualityComparer.Instance)
        let propertyAccessors = Dictionary[
            PropertySymbol,
            (Getter BlockStatementSyntax?, Setter BlockStatementSyntax?)
        ](ReferenceEqualityComparer.Instance)
        let eventAccessors = Dictionary[
            EventSymbol,
            (Add BlockStatementSyntax?, Remove BlockStatementSyntax?, Raise BlockStatementSyntax?)
        ](ReferenceEqualityComparer.Instance)
        let partialStructUpdates = Dictionary[
            StructSymbol,
            List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]
        ](ReferenceEqualityComparer.Instance)
        let partialInterfaceUpdates = Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ](ReferenceEqualityComparer.Instance)

        let structLookup = BuildStructPartLookup(baseCompilation.SyntaxTrees, baseScope)
        let interfaceLookup = BuildInterfacePartLookup(baseCompilation.SyntaxTrees, baseScope)
        let packagesByName = Dictionary[string, PackageSymbol](StringComparer.Ordinal)
        for pkg in baseScope.Packages {
            packagesByName.TryAdd(pkg.Name, pkg)
        }

        let pendingStructEdits = Dictionary[StructSymbol, PendingStructMethodEdits](ReferenceEqualityComparer.Instance)
        let pendingTopLevelEdits = List[PendingTopLevelFunctionEdit]()
        let removedMethodSpansByTree = Dictionary[SyntaxTree, List[TextSpan]](ReferenceEqualityComparer.Instance)
        let matchedDeclAnchorsByTree = Dictionary[SyntaxTree, List[DeclAnchorPair]](ReferenceEqualityComparer.Instance)

        let changedPrivateByStruct = Dictionary[StructSymbol, HashSet[string]](ReferenceEqualityComparer.Instance)
        let changedNonPrivateNames = HashSet[string](StringComparer.Ordinal)
        var totalChangedMembers = 0

        for pair in treePairs {
            let oldTree = pair.OldTree
            let newTree = pair.NewTree
            let removedSpans = List[TextSpan]()
            let anchors = List[DeclAnchorPair]()
            removedMethodSpansByTree[oldTree] = removedSpans
            matchedDeclAnchorsByTree[oldTree] = anchors

            if !TryDiffTreeForMemberReuse(
                baseScope,
                oldTree,
                newTree,
                structLookup,
                interfaceLookup,
                packagesByName,
                syntaxMap,
                propertyAccessors,
                eventAccessors,
                partialStructUpdates,
                partialInterfaceUpdates,
                pendingStructEdits,
                pendingTopLevelEdits,
                removedSpans,
                anchors,
                changedPrivateByStruct,
                changedNonPrivateNames,
                &totalChangedMembers,
                out var missReason,
                out var missDetail
            ) {
                return Miss(missReason, missDetail, treePairs.Count)
            }
        }

        // Check if any changed member (private or non-private) is referenced by a declaration-phase
        // expression (field/const initializer, parameter default, base constructor argument, or static
        // initializer), including in edited trees and sibling partial parts (#6270).
        for kv in changedPrivateByStruct {
            if HasDeclarationExpressionReferenceInTypeOrNested(baseScope, kv.Key, kv.Value) {
                return Miss(
                    IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                    "A changed private member on '${kv.Key.Name}' is referenced by a declaration initializer.",
                    treePairs.Count
                )
            }
        }
        var identifierIndex IdentifierBodyIndex? = nil
        if changedNonPrivateNames.Count > 0 {
            let builtIndex = baseCompilation.GetOrBuildIdentifierBodyIndex(baseScope)
            identifierIndex = builtIndex
            for name in changedNonPrivateNames {
                if builtIndex.IsUsedInAnyDeclarationExpression(name) {
                    return Miss(
                        IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                        "Changed member '${name}' is referenced by a declaration initializer.",
                        treePairs.Count
                    )
                }
            }
        }

        ApplyPartialStructDeclarationOverlays(partialStructUpdates, syntaxMap)
        ApplyPartialInterfaceDeclarationOverlays(partialInterfaceUpdates, syntaxMap)

        // Build intermediate overlay so newly bound method declarations see repointed imports/types.
        let structMethodOverlays = Dictionary[StructSymbol, StructMethodOverlay](ReferenceEqualityComparer.Instance)
        let bindingOverlay = SymbolMemberOverlay(syntaxMap, propertyAccessors, eventAccessors, structMethodOverlays)

        let addedDiagnostics = ImmutableArray.CreateBuilder[Diagnostic]()
        let addedFailedCalls = ImmutableArray.CreateBuilder[BoundErrorExpression]()
        let removedFunctionSymbols = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
        // Carry synthesized signature delegates (e.g. `(ref int32) -> void`) into the fork's own
        // cache and declaration table so emitted PE metadata includes their TypeDefs (#6270).
        let baseSynthDelegateCount = baseScope.RefDelegateCache?.Symbols.Count ?? 0
        let forkRefDelegateCache = baseScope.RefDelegateCache?.CreateSpeculativeCopy() ?? SynthesizedRefDelegateCache()
        var membersQueryingRefDelegates = 0

        // Bind newly added/changed struct methods and build per-struct overlays.
        for kv in pendingStructEdits {
            let structSym = kv.Key
            let edit = kv.Value
            let pkg = if packagesByName.TryGetValue(structSym.PackageName, out var foundPkg) {
                foundPkg
            } else {
                baseScope.Package
            }

            for removed in edit.RemovedInstanceSymbols {
                removedFunctionSymbols.Add(removed)
            }
            for removed in edit.RemovedStaticSymbols {
                removedFunctionSymbols.Add(removed)
            }

            let newInstanceMethods = BuildUpdatedStructMethodList(
                baseScope,
                references,
                structSym,
                pkg,
                isStatic: false,
                structSym.Methods,
                edit.RemovedInstanceSymbols,
                edit.AddedInstanceByTree,
                oldTreeSet,
                bindingOverlay,
                forkRefDelegateCache,
                &membersQueryingRefDelegates,
                addedDiagnostics,
                addedFailedCalls
            )
            let newStaticMethods = BuildUpdatedStructMethodList(
                baseScope,
                references,
                structSym,
                pkg,
                isStatic: true,
                structSym.StaticMethods,
                edit.RemovedStaticSymbols,
                edit.AddedStaticByTree,
                oldTreeSet,
                bindingOverlay,
                forkRefDelegateCache,
                &membersQueryingRefDelegates,
                addedDiagnostics,
                addedFailedCalls
            )
            structMethodOverlays[structSym] = StructMethodOverlay(newInstanceMethods, newStaticMethods)
        }

        // Bind newly added/changed top-level functions and build updated Functions list.
        var updatedTopLevelFunctions = baseScope.Functions
        if pendingTopLevelEdits.Count > 0 {
            let removedTopLevel = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
            for edit in pendingTopLevelEdits {
                for removed in edit.RemovedFunctions {
                    removedTopLevel.Add(removed)
                    removedFunctionSymbols.Add(removed)
                }
            }
            let surviving = ImmutableArray.CreateBuilder[FunctionSymbol]()
            for fn in baseScope.Functions {
                if !removedTopLevel.Contains(fn) {
                    surviving.Add(fn)
                }
            }
            var currentFunctions = surviving.ToImmutable()
            let addedByTree = Dictionary[SyntaxTree, List[FunctionSymbol]](ReferenceEqualityComparer.Instance)
            for edit in pendingTopLevelEdits {
                let boundList = List[FunctionSymbol]()
                for addedDecl in edit.AddedDeclarations {
                    let queriesBefore = forkRefDelegateCache.QueryCount
                    let result = Binder.BindIncrementalTopLevelFunction(
                        baseScope,
                        references,
                        edit.Package,
                        addedDecl,
                        currentFunctions,
                        bindingOverlay,
                        forkRefDelegateCache
                    )
                    if forkRefDelegateCache.QueryCount > queriesBefore {
                        membersQueryingRefDelegates++
                    }
                    addedDiagnostics.AddRange(result.Diagnostics)
                    addedFailedCalls.AddRange(result.FailedCalls)
                    if result.Symbol is {} boundFn {
                        currentFunctions = currentFunctions.Add(boundFn)
                        boundList.Add(boundFn)
                    }
                }
                addedByTree[edit.NewTree] = boundList
            }
            updatedTopLevelFunctions = AssembleTopLevelFunctionsInSourceOrder(
                baseScope.Functions,
                removedTopLevel,
                pendingTopLevelEdits,
                addedByTree
            )
        }

        // Fall back if incremental signature binding could assign ref-kind delegate ordinals in a
        // different order than a fresh declaration pass (#6270).
        if membersQueryingRefDelegates > 0 &&
            forkRefDelegateCache.Symbols.Count > 1 &&
            (baseSynthDelegateCount > 0 || membersQueryingRefDelegates > 1) {
            return Miss(
                IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                "Added or changed signatures may reorder declaration-synthesized ref-kind delegates.",
                treePairs.Count
            )
        }

        // If any removed method/function signature depended on a declaration-synthesized ref delegate,
        // fall back so obsolete synthesized delegates are not left in metadata.
        if HasRemovedSynthesizedDelegateDependency(removedFunctionSymbols, baseScope) {
            return Miss(
                IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                "A removed member signature referenced a synthesized ref-kind delegate.",
                treePairs.Count
            )
        }

        var updatedDelegates = baseScope.Delegates
        if forkRefDelegateCache.Symbols.Count > 0 {
            let existingDelegates = HashSet[DelegateTypeSymbol](baseScope.Delegates, ReferenceEqualityComparer.Instance)
            var delBuilder ImmutableArray[DelegateTypeSymbol].Builder? = nil
            for synthesized in forkRefDelegateCache.Symbols {
                if existingDelegates.Add(synthesized) {
                    delBuilder ??= updatedDelegates.ToBuilder()
                    delBuilder.Add(synthesized)
                }
            }
            if delBuilder != nil {
                updatedDelegates = delBuilder.ToImmutable()
            }
        }

        // Relocate surviving declaration-level warnings from edited trees and append new declaration diagnostics.
        if !TryRelocateMemberLevelDiagnostics(
            baseScope.Diagnostics,
            treePairs,
            removedMethodSpansByTree,
            matchedDeclAnchorsByTree,
            addedDiagnostics.ToImmutable(),
            out var finalDeclDiagnostics
        ) {
            return Miss(
                IncrementalReuseMissReason.DeclarationErrorInEditedTree,
                "Could not relocate a declaration diagnostic across a member-level edit.",
                treePairs.Count
            )
        }

        // Compute dependent bodies outside the edited trees.
        let dirtyMembersBuilder = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
        let dirtyTrees = ImmutableHashSet.CreateRange[SyntaxTree](
            ReferenceEqualityComparer.Instance,
            treePairs.Select((p TreePair) -> p.NewTree)
        )

        // 1. Private member edits: check only sibling partial parts and nested types of the owning struct.
        for kv in changedPrivateByStruct {
            let owner = kv.Key
            let names = kv.Value
            if names.Count == 0 {
                continue
            }
            CollectPrivateDependentBodies(
                baseScope,
                owner,
                names,
                oldTreeSet,
                removedFunctionSymbols,
                dirtyMembersBuilder
            )
        }

        // 2. Non-private member edits: consult the shared inverted identifier index.
        if changedNonPrivateNames.Count > 0 && identifierIndex is {} resolvedIndex {
            for name in changedNonPrivateNames {
                for bodyFn in resolvedIndex.GetBodiesReferencing(name) {
                    if removedFunctionSymbols.Contains(bodyFn) {
                        continue
                    }
                    let declTree = bodyFn.Declaration?.SyntaxTree
                    if declTree != nil && oldTreeSet.Contains(declTree) {
                        continue
                    }
                    dirtyMembersBuilder.Add(bodyFn)
                }
            }
        }

        // Interceptor attributes name a source location, not the method's identifier. Track both
        // old and new targets, including unmatched sites and duplicate mappings.
        let editedInterceptorFunctions = List[FunctionSymbol](removedFunctionSymbols)
        for entry in structMethodOverlays {
            editedInterceptorFunctions.AddRange(entry.Value.InstanceMethods)
            editedInterceptorFunctions.AddRange(entry.Value.StaticMethods)
        }
        for function in updatedTopLevelFunctions {
            if !baseScope.Functions.Contains(function) {
                editedInterceptorFunctions.Add(function)
            }
        }
        let changedInterceptorKeys = InvocationInterceptorLowerer.TargetIndex(editedInterceptorFunctions)
        if changedInterceptorKeys.Count > 0 {
            // Declaration initializer lambdas can depend transitively on an intercepted
            // call without contributing their effects to the member-body snapshot.
            for tree in baseCompilation.SyntaxTrees {
                if tree
                    .Root
                    .DescendantNodesAndSelf()
                    .Any(
                        (node SyntaxNode) -> (node is FieldDeclarationSyntax field && field.Initializer != nil) ||
                            (node is ConstructorDeclarationSyntax constructor && constructor.HasBaseInitializer) ||
                            (node is StructDeclarationSyntax aggregate && aggregate.HasBaseConstructorArguments)
                    ) {
                    return Miss(
                        IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                        "Interceptor mapping changed while declaration initializers exist.",
                        treePairs.Count
                    )
                }
            }
            let baseProgram = baseCompilation.PublishedBoundProgram
            if baseProgram == nil {
                return Miss(
                    IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                    "Interceptor use-site dependencies are unavailable.",
                    treePairs.Count
                )
            }
            // The mapping changes effects in the targeted body without changing its syntax.
            // Rebind fully when any narrowing summary could depend on that body.
            if baseProgram.DeltaSnapshot?.CallEffects.IsEmpty != true || baseScope.TopLevelCallEffects != nil {
                return Miss(
                    IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                    "Interceptor mapping changed while call-effect dependencies exist.",
                    treePairs.Count
                )
            }
            let sites = baseProgram.InterceptionUseSites
            let coveredKeys = HashSet[string](StringComparer.Ordinal)
            if sites != nil {
                for entry in sites {
                    for site in entry.Value {
                        if changedInterceptorKeys.ContainsKey(site.Key) ||
                            (site.Target != nil && removedFunctionSymbols.Contains(site.Target)) {
                            coveredKeys.Add(site.Key)
                            if !removedFunctionSymbols.Contains(entry.Key) {
                                dirtyMembersBuilder.Add(entry.Key)
                            }
                        }
                    }
                }
            }
            // Declaration initializers and otherwise unrecorded calls are not member bodies.
            // Rebind from scratch rather than reuse their potentially stale diagnostics.
            for tree in baseCompilation.SyntaxTrees {
                for call in tree.Root.DescendantNodesAndSelf().OfType[CallExpressionSyntax]() {
                    if InvocationInterception.Key(call) is {} key &&
                        changedInterceptorKeys.ContainsKey(key) &&
                        !coveredKeys.Contains(key) {
                        if sites == nil {
                            for entry in baseProgram.Functions {
                                let declaration = entry.Key.Declaration
                                if declaration?.Body is {} body &&
                                    object.ReferenceEquals(declaration.SyntaxTree, tree) &&
                                    body.Span.Start <= call.Span.Start &&
                                    body.Span.End >= call.Span.End {
                                    coveredKeys.Add(key)
                                    if !removedFunctionSymbols.Contains(entry.Key) {
                                        dirtyMembersBuilder.Add(entry.Key)
                                    }
                                }
                            }
                            if coveredKeys.Contains(key) {
                                continue
                            }
                        }
                        return Miss(
                            IncrementalReuseMissReason.MemberChangeRequiresFullRebind,
                            "An interceptor targets a call outside recorded member bodies.",
                            treePairs.Count
                        )
                    }
                }
            }
        }

        let finalOverlay = SymbolMemberOverlay(syntaxMap, propertyAccessors, eventAccessors, structMethodOverlays)
        let combinedFailedCalls = if addedFailedCalls.Count == 0 {
            baseScope.FailedCalls
        } else {
            baseScope.FailedCalls.AddRange(addedFailedCalls.ToImmutable())
        }
        let forkScope = baseScope.CreateForkCopy(
            finalDeclDiagnostics,
            updatedTopLevelFunctions,
            combinedFailedCalls,
            updatedDelegates,
            forkRefDelegateCache,
            ForkInterceptors(baseScope, updatedTopLevelFunctions, structMethodOverlays, removedFunctionSymbols)
        )
        let dirtyMembers = if dirtyMembersBuilder.Count == 0 {
            ImmutableHashSet[FunctionSymbol].Empty.WithComparer(ReferenceEqualityComparer.Instance)
        } else {
            ImmutableHashSet.CreateRange[FunctionSymbol](ReferenceEqualityComparer.Instance, dirtyMembersBuilder)
        }
        let reportKind = if totalChangedMembers == 0 {
            IncrementalReuseKind.BodyOnlyReuse
        } else {
            IncrementalReuseKind.MemberLevelReuse
        }
        return IncrementalForkPlan(
            IncrementalReuseReport(
                reportKind,
                IncrementalReuseMissReason.None,
                missDetail: nil,
                changedTreeCount: treePairs.Count,
                changedMemberCount: totalChangedMembers,
                dependentBodyCount: dirtyMembers.Count
            ),
            forkScope,
            finalOverlay,
            dirtyTrees,
            dirtyMembers
        )
    }

    // ---- Structured tree diffing for MemberLevelReuse ----
    private func TryDiffTreeForMemberReuse(
        baseScope BoundGlobalScope,
        oldTree SyntaxTree,
        newTree SyntaxTree,
        structLookup Dictionary[StructDeclarationSyntax, StructSymbol],
        interfaceLookup Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol],
        packagesByName Dictionary[string, PackageSymbol],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        propertyAccessors Dictionary[PropertySymbol, (BlockStatementSyntax?, BlockStatementSyntax?)],
        eventAccessors Dictionary[EventSymbol, (BlockStatementSyntax?, BlockStatementSyntax?, BlockStatementSyntax?)],
        partialStructUpdates Dictionary[
            StructSymbol,
            List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]
        ],
        partialInterfaceUpdates Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ],
        pendingStructEdits Dictionary[StructSymbol, PendingStructMethodEdits],
        pendingTopLevelEdits List[PendingTopLevelFunctionEdit],
        removedSpans List[TextSpan],
        anchors List[DeclAnchorPair],
        changedPrivateByStruct Dictionary[StructSymbol, HashSet[string]],
        changedNonPrivateNames HashSet[string],
        ref totalChangedMembers int32,
        out missReason IncrementalReuseMissReason,
        out missDetail string?
    ) bool {
        missReason = IncrementalReuseMissReason.None
        missDetail = nil

        // File-level attributes must match verbatim.
        if !SameNodeListSkeletons(oldTree.Root.FileAttributes, newTree.Root.FileAttributes) {
            missReason = IncrementalReuseMissReason.PackageOrImportChanged
            missDetail = "File-level assembly or module annotations changed."
            return false
        }

        // Partition root members by kind.
        let oldPackages = oldTree.Root.Members.OfType[PackageSyntax]().ToList()
        let newPackages = newTree.Root.Members.OfType[PackageSyntax]().ToList()
        if !SameNodeListSkeletons(oldPackages, newPackages) {
            missReason = IncrementalReuseMissReason.PackageOrImportChanged
            missDetail = "Package declaration changed."
            return false
        }
        for var i = 0; i < oldPackages.Count; i++ {
            anchors.Add(DeclAnchorPair(oldPackages[i], newPackages[i]))
        }

        let oldImports = oldTree.Root.Members.OfType[ImportSyntax]().ToList()
        let newImports = newTree.Root.Members.OfType[ImportSyntax]().ToList()
        if !SameNodeListSkeletons(oldImports, newImports) {
            missReason = IncrementalReuseMissReason.PackageOrImportChanged
            missDetail = "Import directives changed."
            return false
        }
        let importMap = Dictionary[ImportSyntax, ImportSyntax](ReferenceEqualityComparer.Instance)
        for var i = 0; i < oldImports.Count; i++ {
            importMap[oldImports[i]] = newImports[i]
            anchors.Add(DeclAnchorPair(oldImports[i], newImports[i]))
        }
        for imp in baseScope.Imports {
            if imp.Declaration is {} impDecl && object.ReferenceEquals(impDecl.SyntaxTree, oldTree) {
                if !importMap.TryGetValue(impDecl, out var mappedImp) {
                    missReason = IncrementalReuseMissReason.OverlayMappingFailed
                    missDetail = "Could not map an import declaration."
                    return false
                }
                syntaxMap[impDecl] = mappedImp
            }
        }

        // Top-level enums, delegates, type aliases, and interfaces must match 1-to-1 with unchanged skeletons.
        let oldEnums = oldTree.Root.Members.OfType[EnumDeclarationSyntax]().ToList()
        let newEnums = newTree.Root.Members.OfType[EnumDeclarationSyntax]().ToList()
        if !SameNodeListSkeletons(oldEnums, newEnums) {
            missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
            missDetail = "Top-level enum declarations changed."
            return false
        }
        let enumMap = Dictionary[EnumDeclarationSyntax, EnumDeclarationSyntax](ReferenceEqualityComparer.Instance)
        for var i = 0; i < oldEnums.Count; i++ {
            enumMap[oldEnums[i]] = newEnums[i]
            anchors.Add(DeclAnchorPair(oldEnums[i], newEnums[i]))
        }

        let oldDelegates = oldTree.Root.Members.OfType[DelegateDeclarationSyntax]().ToList()
        let newDelegates = newTree.Root.Members.OfType[DelegateDeclarationSyntax]().ToList()
        if !SameNodeListSkeletons(oldDelegates, newDelegates) {
            missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
            missDetail = "Top-level delegate declarations changed."
            return false
        }
        let delegateMap = Dictionary[DelegateDeclarationSyntax, DelegateDeclarationSyntax](
            ReferenceEqualityComparer.Instance
        )
        for var i = 0; i < oldDelegates.Count; i++ {
            delegateMap[oldDelegates[i]] = newDelegates[i]
            anchors.Add(DeclAnchorPair(oldDelegates[i], newDelegates[i]))
        }

        let oldAliases = oldTree.Root.Members.OfType[TypeAliasDeclarationSyntax]().ToList()
        let newAliases = newTree.Root.Members.OfType[TypeAliasDeclarationSyntax]().ToList()
        if !SameNodeListSkeletons(oldAliases, newAliases) {
            missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
            missDetail = "Top-level type alias declarations changed."
            return false
        }
        let aliasMap = Dictionary[TypeAliasDeclarationSyntax, TypeAliasDeclarationSyntax](
            ReferenceEqualityComparer.Instance
        )
        for var i = 0; i < oldAliases.Count; i++ {
            aliasMap[oldAliases[i]] = newAliases[i]
            anchors.Add(DeclAnchorPair(oldAliases[i], newAliases[i]))
        }

        let oldInterfaces = oldTree.Root.Members.OfType[InterfaceDeclarationSyntax]().ToList()
        let newInterfaces = newTree.Root.Members.OfType[InterfaceDeclarationSyntax]().ToList()
        if !SameNodeListSkeletons(oldInterfaces, newInterfaces) {
            missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
            missDetail = "Top-level interface declarations changed."
            return false
        }
        let interfaceMap = Dictionary[InterfaceDeclarationSyntax, InterfaceDeclarationSyntax](
            ReferenceEqualityComparer.Instance
        )
        for var i = 0; i < oldInterfaces.Count; i++ {
            interfaceMap[oldInterfaces[i]] = newInterfaces[i]
            anchors.Add(DeclAnchorPair(oldInterfaces[i], newInterfaces[i]))
        }

        // Check for any other unrecognized top-level member kinds.
        let oldStructs = oldTree.Root.Members.OfType[StructDeclarationSyntax]().ToList()
        let newStructs = newTree.Root.Members.OfType[StructDeclarationSyntax]().ToList()
        let oldFunctions = oldTree.Root.Members.OfType[FunctionDeclarationSyntax]().ToList()
        let newFunctions = newTree.Root.Members.OfType[FunctionDeclarationSyntax]().ToList()
        let accountedOld = oldPackages.Count +
            oldImports.Count +
            oldEnums.Count +
            oldDelegates.Count +
            oldAliases.Count +
            oldInterfaces.Count +
            oldStructs.Count +
            oldFunctions.Count
        let accountedNew = newPackages.Count +
            newImports.Count +
            newEnums.Count +
            newDelegates.Count +
            newAliases.Count +
            newInterfaces.Count +
            newStructs.Count +
            newFunctions.Count
        if accountedOld != oldTree.Root.Members.Length || accountedNew != newTree.Root.Members.Length {
            missReason = IncrementalReuseMissReason.UnsupportedConstruct
            missDetail = "Edited tree contains unsupported top-level member declarations."
            return false
        }

        if oldStructs.Count != newStructs.Count {
            missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
            missDetail = "A top-level class or struct declaration was added or removed."
            return false
        }

        // Map top-level enums, delegates, aliases, interfaces onto syntaxMap.
        MapNonStructTopLevelSymbols(
            baseScope,
            oldTree,
            enumMap,
            delegateMap,
            aliasMap,
            interfaceMap,
            interfaceLookup,
            syntaxMap,
            propertyAccessors,
            eventAccessors,
            partialInterfaceUpdates
        )

        // Recursively match and diff top-level structs/classes (including nested types).
        for var i = 0; i < oldStructs.Count; i++ {
            if !TryDiffStructDeclaration(
                baseScope,
                oldTree,
                newTree,
                oldStructs[i],
                newStructs[i],
                structLookup,
                interfaceLookup,
                syntaxMap,
                propertyAccessors,
                eventAccessors,
                partialStructUpdates,
                partialInterfaceUpdates,
                pendingStructEdits,
                removedSpans,
                anchors,
                changedPrivateByStruct,
                changedNonPrivateNames,
                &totalChangedMembers,
                out missReason,
                out missDetail
            ) {
                return false
            }
        }

        // Diff top-level package functions.
        let packageName = Binder.PackageNameOfTree(oldTree, "Default")
        let pkg = if packagesByName.TryGetValue(packageName, out var foundPkg) { foundPkg } else { baseScope.Package }
        let baseTreeFunctions = Dictionary[FunctionDeclarationSyntax, FunctionSymbol](
            ReferenceEqualityComparer.Instance
        )
        for fn in baseScope.Functions {
            if fn.Declaration is {} fnDecl && object.ReferenceEquals(fnDecl.SyntaxTree, oldTree) {
                baseTreeFunctions[fnDecl] = fn
            }
        }
        let baseTreeOutOfBodyMethods = Dictionary[FunctionDeclarationSyntax, FunctionSymbol](
            ReferenceEqualityComparer.Instance
        )
        for st in baseScope.Structs {
            for m in st.Methods {
                if m.Declaration is {} mDecl && object.ReferenceEquals(mDecl.SyntaxTree, oldTree) {
                    baseTreeOutOfBodyMethods[mDecl] = m
                }
            }
            for m in st.StaticMethods {
                if m.Declaration is {} mDecl && object.ReferenceEquals(mDecl.SyntaxTree, oldTree) {
                    baseTreeOutOfBodyMethods[mDecl] = m
                }
            }
        }
        let (matchedFns, removedFns, addedFns) = DiffFunctionDeclarations(oldFunctions, newFunctions)
        for (oldFn, newFn) in matchedFns {
            syntaxMap[oldFn] = newFn
            anchors.Add(DeclAnchorPair(oldFn, newFn))
            if baseTreeFunctions.TryGetValue(oldFn, out var fnSym) {
                MapParameterSyntaxes(fnSym.Parameters, newFn.Parameters, newFn.Receiver, syntaxMap)
            } else if baseTreeOutOfBodyMethods.TryGetValue(oldFn, out var attachedSym) {
                MapParameterSyntaxes(attachedSym.Parameters, newFn.Parameters, newFn.Receiver, syntaxMap)
            }
        }
        if removedFns.Count > 0 || addedFns.Count > 0 {
            let removedSymbols = List[FunctionSymbol]()
            for oldFn in removedFns {
                if !IsAllowedIncrementalFunction(oldFn, isStructMethod: false, out var rejectReason) {
                    missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
                    missDetail = rejectReason
                    return false
                }
                if !baseTreeFunctions.TryGetValue(oldFn, out var fnSym) {
                    missReason = IncrementalReuseMissReason.OverlayMappingFailed
                    missDetail = "Could not locate removed top-level function symbol."
                    return false
                }
                removedSymbols.Add(fnSym)
                removedSpans.Add(oldFn.Span)
                changedNonPrivateNames.Add(fnSym.Name)
                totalChangedMembers++
            }
            for newFn in addedFns {
                if !IsAllowedIncrementalFunction(newFn, isStructMethod: false, out var rejectReason) {
                    missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
                    missDetail = rejectReason
                    return false
                }
                changedNonPrivateNames.Add(newFn.Identifier.ValueText)
                totalChangedMembers++
            }
            pendingTopLevelEdits.Add(
                PendingTopLevelFunctionEdit(oldTree, newTree, pkg, removedSymbols, addedFns, newFunctions)
            )
        }
        return true
    }

    private func TryDiffStructDeclaration(
        baseScope BoundGlobalScope,
        oldTree SyntaxTree,
        newTree SyntaxTree,
        oldRaw StructDeclarationSyntax,
        newRaw StructDeclarationSyntax,
        structLookup Dictionary[StructDeclarationSyntax, StructSymbol],
        interfaceLookup Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        propertyAccessors Dictionary[PropertySymbol, (BlockStatementSyntax?, BlockStatementSyntax?)],
        eventAccessors Dictionary[EventSymbol, (BlockStatementSyntax?, BlockStatementSyntax?, BlockStatementSyntax?)],
        partialStructUpdates Dictionary[
            StructSymbol,
            List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]
        ],
        partialInterfaceUpdates Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ],
        pendingStructEdits Dictionary[StructSymbol, PendingStructMethodEdits],
        removedSpans List[TextSpan],
        anchors List[DeclAnchorPair],
        changedPrivateByStruct Dictionary[StructSymbol, HashSet[string]],
        changedNonPrivateNames HashSet[string],
        ref totalChangedMembers int32,
        out missReason IncrementalReuseMissReason,
        out missDetail string?
    ) bool {
        missReason = IncrementalReuseMissReason.None
        missDetail = nil

        if !structLookup.TryGetValue(oldRaw, out var structSym) {
            missReason = IncrementalReuseMissReason.OverlayMappingFailed
            missDetail = "Could not locate base struct or class symbol."
            return false
        }

        // Compare struct/class header verbatim (everything before the opening brace).
        if !SameStructHeader(oldRaw, newRaw) {
            missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
            missDetail = "Type header, modifiers, type parameters, or base clause changed on '${structSym.Name}'."
            return false
        }

        // Normalize `shared class` identically on both sides so methods live in SharedBlock.
        let oldNorm = NormalizeStructIfShared(oldRaw)
        let newNorm = NormalizeStructIfShared(newRaw)
        if oldNorm == nil || newNorm == nil {
            missReason = IncrementalReuseMissReason.OverlayMappingFailed
            missDetail = "Shared class normalization failed on '${structSym.Name}'."
            return false
        }

        // Non-method members (fields, properties, events, ctors, deinits, static initializers) must keep identical skeletons.
        if !SameNodeListSkeletons(oldNorm.Fields, newNorm.Fields) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Instance fields changed on '${structSym.Name}'."
            return false
        }
        if !SameNodeListSkeletons(oldNorm.Properties, newNorm.Properties) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Instance properties changed on '${structSym.Name}'."
            return false
        }
        if !SameNodeListSkeletons(oldNorm.Events, newNorm.Events) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Instance events changed on '${structSym.Name}'."
            return false
        }
        if !SameNodeListSkeletons(oldNorm.Constructors, newNorm.Constructors) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Constructors changed on '${structSym.Name}'."
            return false
        }
        if !SameOptionalNodeSkeleton(oldNorm.Deinitializer, newNorm.Deinitializer) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Deinitializer changed on '${structSym.Name}'."
            return false
        }
        if !SameNodeListSkeletons(oldNorm.SharedInitializers, newNorm.SharedInitializers) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Static initializers changed on '${structSym.Name}'."
            return false
        }
        let oldShared = oldNorm.SharedBlock
        let newShared = newNorm.SharedBlock
        let oldSharedFields = oldShared?.Fields ?? ImmutableArray[FieldDeclarationSyntax].Empty
        let newSharedFields = newShared?.Fields ?? ImmutableArray[FieldDeclarationSyntax].Empty
        if !SameNodeListSkeletons(oldSharedFields, newSharedFields) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Static fields changed on '${structSym.Name}'."
            return false
        }
        let oldSharedProps = oldShared?.Properties ?? ImmutableArray[PropertyDeclarationSyntax].Empty
        let newSharedProps = newShared?.Properties ?? ImmutableArray[PropertyDeclarationSyntax].Empty
        if !SameNodeListSkeletons(oldSharedProps, newSharedProps) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Static properties changed on '${structSym.Name}'."
            return false
        }
        let oldSharedEvents = oldShared?.Events ?? ImmutableArray[EventDeclarationSyntax].Empty
        let newSharedEvents = newShared?.Events ?? ImmutableArray[EventDeclarationSyntax].Empty
        if !SameNodeListSkeletons(oldSharedEvents, newSharedEvents) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Static events changed on '${structSym.Name}'."
            return false
        }
        let oldSharedInits = oldShared?.InitBlocks ?? ImmutableArray[StaticInitializerBlockSyntax].Empty
        let newSharedInits = newShared?.InitBlocks ?? ImmutableArray[StaticInitializerBlockSyntax].Empty
        if !SameNodeListSkeletons(oldSharedInits, newSharedInits) {
            missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
            missDetail = "Shared static initializer blocks changed on '${structSym.Name}'."
            return false
        }

        // Check nested types (must have same kinds and counts; nested structs can also have member edits).
        if oldNorm.NestedTypes.Length != newNorm.NestedTypes.Length {
            missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
            missDetail = "Nested types changed on '${structSym.Name}'."
            return false
        }
        for var i = 0; i < oldNorm.NestedTypes.Length; i++ {
            let oldNested = oldNorm.NestedTypes[i]
            let newNested = newNorm.NestedTypes[i]
            if oldNested.Kind != newNested.Kind {
                missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
                missDetail = "Nested type kind changed on '${structSym.Name}'."
                return false
            }
            if oldNested is StructDeclarationSyntax oldNestedStruct &&
                newNested is StructDeclarationSyntax newNestedStruct {
                if !TryDiffStructDeclaration(
                    baseScope,
                    oldTree,
                    newTree,
                    oldNestedStruct,
                    newNestedStruct,
                    structLookup,
                    interfaceLookup,
                    syntaxMap,
                    propertyAccessors,
                    eventAccessors,
                    partialStructUpdates,
                    partialInterfaceUpdates,
                    pendingStructEdits,
                    removedSpans,
                    anchors,
                    changedPrivateByStruct,
                    changedNonPrivateNames,
                    &totalChangedMembers,
                    out missReason,
                    out missDetail
                ) {
                    return false
                }
            } else {
                if !SameNodeSkeleton(oldNested, newNested) {
                    missReason = IncrementalReuseMissReason.TypeHierarchyOrTopLevelTypeChanged
                    missDetail = "Nested type declaration changed on '${structSym.Name}'."
                    return false
                }
                anchors.Add(DeclAnchorPair(oldNested, newNested))
                MapNestedNonStructSymbol(
                    baseScope,
                    oldNested,
                    newNested,
                    interfaceLookup,
                    syntaxMap,
                    propertyAccessors,
                    eventAccessors,
                    partialInterfaceUpdates
                )
            }
        }

        // Map struct declaration itself (partial vs non-partial) and its non-method members.
        if structSym.Declaration is {} baseDecl {
            if baseDecl.PartialPartLocations.Length > 1 {
                if !partialStructUpdates.TryGetValue(structSym, out var partList) {
                    partList = List[(StructDeclarationSyntax, StructDeclarationSyntax)]()
                    partialStructUpdates.Add(structSym, partList)
                }
                partList.Add((oldRaw, newRaw))
            } else if object.ReferenceEquals(baseDecl.SyntaxTree, oldTree) {
                syntaxMap[baseDecl] = newNorm
            }
            if newRaw.PrimaryConstructorParameters is {} newPrimaryParams {
                MapParameterSyntaxes(structSym.PrimaryConstructorParameters, newPrimaryParams, nil, syntaxMap)
            }
        }
        anchors.Add(DeclAnchorPair(oldRaw, newRaw, headerOnly: true))

        // Map fields, properties, events, constructors, deinit.
        MapStructNonMethodMembers(
            structSym,
            oldTree,
            oldNorm,
            newNorm,
            syntaxMap,
            propertyAccessors,
            eventAccessors,
            anchors
        )

        // Diff instance methods and static methods.
        let oldInstanceMethods = oldNorm.Methods.ToList()
        let newInstanceMethods = newNorm.Methods.ToList()
        if !TryDiffStructMethodList(
            baseScope,
            structSym,
            oldTree,
            newTree,
            isStatic: false,
            oldInstanceMethods,
            newInstanceMethods,
            structSym.Methods,
            syntaxMap,
            pendingStructEdits,
            removedSpans,
            anchors,
            changedPrivateByStruct,
            changedNonPrivateNames,
            &totalChangedMembers,
            out missReason,
            out missDetail
        ) {
            return false
        }

        let oldStaticMethods = (oldShared?.Methods ?? ImmutableArray[FunctionDeclarationSyntax].Empty).ToList()
        let newStaticMethods = (newShared?.Methods ?? ImmutableArray[FunctionDeclarationSyntax].Empty).ToList()
        if !TryDiffStructMethodList(
            baseScope,
            structSym,
            oldTree,
            newTree,
            isStatic: true,
            oldStaticMethods,
            newStaticMethods,
            structSym.StaticMethods,
            syntaxMap,
            pendingStructEdits,
            removedSpans,
            anchors,
            changedPrivateByStruct,
            changedNonPrivateNames,
            &totalChangedMembers,
            out missReason,
            out missDetail
        ) {
            return false
        }

        return true
    }

    private func TryDiffStructMethodList(
        baseScope BoundGlobalScope,
        structSym StructSymbol,
        oldTree SyntaxTree,
        newTree SyntaxTree,
        isStatic bool,
        oldDecls List[FunctionDeclarationSyntax],
        newDecls List[FunctionDeclarationSyntax],
        baseSymbols ImmutableArray[FunctionSymbol],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        pendingStructEdits Dictionary[StructSymbol, PendingStructMethodEdits],
        removedSpans List[TextSpan],
        anchors List[DeclAnchorPair],
        changedPrivateByStruct Dictionary[StructSymbol, HashSet[string]],
        changedNonPrivateNames HashSet[string],
        ref totalChangedMembers int32,
        out missReason IncrementalReuseMissReason,
        out missDetail string?
    ) bool {
        missReason = IncrementalReuseMissReason.None
        missDetail = nil

        let baseByDecl = Dictionary[FunctionDeclarationSyntax, FunctionSymbol](ReferenceEqualityComparer.Instance)
        if !baseSymbols.IsDefaultOrEmpty {
            for sym in baseSymbols {
                if !sym.IsExtension && sym.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                    baseByDecl[decl] = sym
                }
            }
        }

        let (matched, removed, added) = DiffFunctionDeclarations(oldDecls, newDecls)
        for (oldDecl, newDecl) in matched {
            syntaxMap[oldDecl] = newDecl
            anchors.Add(DeclAnchorPair(oldDecl, newDecl))
            if baseByDecl.TryGetValue(oldDecl, out var sym) {
                MapParameterSyntaxes(sym.Parameters, newDecl.Parameters, newDecl.Receiver, syntaxMap)
            }
        }

        if removed.Count == 0 && added.Count == 0 {
            return true
        }

        if !pendingStructEdits.TryGetValue(structSym, out var structEdit) {
            structEdit = PendingStructMethodEdits()
            pendingStructEdits.Add(structSym, structEdit)
        }

        for oldDecl in removed {
            if !IsAllowedIncrementalFunction(oldDecl, isStructMethod: true, out var rejectReason) {
                missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
                missDetail = rejectReason
                return false
            }
            if !baseByDecl.TryGetValue(oldDecl, out var sym) {
                missReason = IncrementalReuseMissReason.OverlayMappingFailed
                missDetail = "Could not locate removed method symbol on '${structSym.Name}'."
                return false
            }
            let isPrivate = sym.Accessibility == Accessibility.Private
            if !isPrivate && !IsSafeNonPrivateStructMethodChange(baseScope, structSym, sym.Name, out var safetyDetail) {
                missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
                missDetail = safetyDetail
                return false
            }
            if isStatic {
                structEdit.RemovedStaticSymbols.Add(sym)
            } else {
                structEdit.RemovedInstanceSymbols.Add(sym)
            }
            removedSpans.Add(oldDecl.Span)
            RecordChangedMemberVisibility(
                structSym,
                sym.Name,
                isPrivate,
                changedPrivateByStruct,
                changedNonPrivateNames
            )
            totalChangedMembers++
        }

        let addedOrdered = List[FunctionDeclarationSyntax]()
        for newDecl in added {
            if !IsAllowedIncrementalFunction(newDecl, isStructMethod: true, out var rejectReason) {
                missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
                missDetail = rejectReason
                return false
            }
            let isPrivate = newDecl.AccessibilityModifier?.Kind == SyntaxKind.PrivateKeyword
            let name = newDecl.Identifier.ValueText
            if !isPrivate && !IsSafeNonPrivateStructMethodChange(baseScope, structSym, name, out var safetyDetail) {
                missReason = IncrementalReuseMissReason.MemberChangeRequiresFullRebind
                missDetail = safetyDetail
                return false
            }
            addedOrdered.Add(newDecl)
            RecordChangedMemberVisibility(structSym, name, isPrivate, changedPrivateByStruct, changedNonPrivateNames)
            totalChangedMembers++
        }

        if addedOrdered.Count > 0 {
            let targetMap = if isStatic { structEdit.AddedStaticByTree } else { structEdit.AddedInstanceByTree }
            targetMap[oldTree] = TreeMethodOrder(newTree, newDecls, addedOrdered)
        }
        return true
    }

    private func RecordChangedMemberVisibility(
        structSym StructSymbol,
        name string,
        isPrivate bool,
        changedPrivateByStruct Dictionary[StructSymbol, HashSet[string]],
        changedNonPrivateNames HashSet[string]
    ) {
        if isPrivate {
            if !changedPrivateByStruct.TryGetValue(structSym, out var set) {
                set = HashSet[string](StringComparer.Ordinal)
                changedPrivateByStruct.Add(structSym, set)
            }
            set.Add(name)
        } else {
            changedNonPrivateNames.Add(name)
        }
    }

    private func IsAllowedIncrementalFunction(
        decl FunctionDeclarationSyntax,
        isStructMethod bool,
        out reason string?
    ) bool {
        reason = nil
        if decl.IsOpen || decl.IsOverride || decl.IsPartial || decl.HasExplicitInterfaceClause {
            reason = "Method '${decl.Identifier.ValueText}' uses open, override, partial, or explicit interface modifiers."
            return false
        }
        if decl.IsExtension || decl.Receiver != nil {
            reason = "Extension method '${decl.Identifier.ValueText}' requires a full rebind."
            return false
        }
        if decl.IsConversionOperator || decl.Identifier.ValueText.StartsWith("op_", StringComparison.Ordinal) {
            reason = "Operator '${decl.Identifier.ValueText}' requires a full rebind."
            return false
        }
        if decl.IsSuspend {
            reason = "Suspending method '${decl.Identifier.ValueText}' requires a full rebind."
            return false
        }
        if decl.Type == nil && decl.Body is {} body && ContainsAnonymousClassExpression(body) {
            reason = "Inferred anonymous return on '${decl.Identifier.ValueText}' requires a full rebind."
            return false
        }
        if decl.Body is {} yieldBody && ContainsYieldNode(yieldBody) {
            reason = "Iterator method '${decl.Identifier.ValueText}' requires a full rebind."
            return false
        }
        let name = decl.Identifier.ValueText
        if name == "Main" {
            reason = "Entry-point candidate 'Main' requires a full rebind."
            return false
        }
        let isPrivate = isStructMethod && decl.AccessibilityModifier?.Kind == SyntaxKind.PrivateKeyword
        if !isPrivate && RestrictedNonPrivateNames.Contains(name) {
            reason = "Well-known member '${name}' requires a full rebind."
            return false
        }
        if !decl.Annotations.IsDefaultOrEmpty {
            for annotation in decl.Annotations {
                let rawName = annotation.SyntaxTree.Text?.ToString(annotation.Span) ?? string.Empty
                for restricted in RestrictedMethodAttributes {
                    if rawName.Contains(restricted, StringComparison.Ordinal) {
                        reason = "Attribute '${restricted}' on '${name}' requires a full rebind."
                        return false
                    }
                }
            }
        }
        return true
    }

    private func IsSafeNonPrivateStructMethodChange(
        baseScope BoundGlobalScope,
        structSym StructSymbol,
        name string,
        out reason string?
    ) bool {
        reason = nil
        if RestrictedNonPrivateNames.Contains(name) {
            reason = "Well-known member '${name}' requires a full rebind."
            return false
        }
        // Check implemented source interfaces.
        if !structSym.Interfaces.IsDefaultOrEmpty {
            for iface in structSym.Interfaces {
                if InterfaceDeclaresMethodName(iface, name) {
                    reason = "Method '${name}' matches implemented interface '${iface.Name}'."
                    return false
                }
            }
        }
        // Check implemented CLR interfaces.
        if !structSym.ImplementedClrInterfaces.IsDefaultOrEmpty {
            for clrIface in structSym.ImplementedClrInterfaces {
                if BindingAuxHandleQueries.ImportedInterfaceDeclaresMember(clrIface, name) {
                    reason = "Method '${name}' matches implemented CLR interface '${clrIface.Name}'."
                    return false
                }
            }
        }
        // Check base class virtual/abstract methods.
        for ancestor in structSym.GetHierarchy() {
            if object.ReferenceEquals(ancestor, structSym) {
                continue
            }
            if !ancestor.GetMethods(name).IsDefaultOrEmpty {
                reason = "Method '${name}' interacts with base class '${ancestor.Name}'."
                return false
            }
        }
        // If this class is open, check derived classes declaring the same method name.
        if structSym.IsOpen {
            for candidate in baseScope.Structs {
                if object.ReferenceEquals(candidate, structSym) {
                    continue
                }
                if InheritsFrom(candidate, structSym) && !candidate.GetMethods(name).IsDefaultOrEmpty {
                    reason = "Method '${name}' on open class '${structSym.Name}' interacts with derived class '${candidate.Name}'."
                    return false
                }
            }
        }
        return true
    }

    private func InterfaceDeclaresMethodName(iface InterfaceSymbol, name string) bool {
        let def = iface.Definition ?? iface
        if !def.Methods.IsDefaultOrEmpty && def.Methods.Any((m FunctionSymbol) -> m?.Name == name) {
            return true
        }
        if !def.StaticMethods.IsDefaultOrEmpty && def.StaticMethods.Any((m FunctionSymbol) -> m?.Name == name) {
            return true
        }
        if !def.BaseInterfaces.IsDefaultOrEmpty {
            for parent in def.BaseInterfaces {
                if InterfaceDeclaresMethodName(parent, name) {
                    return true
                }
            }
        }
        return false
    }

    private func InheritsFrom(derived StructSymbol, ancestor StructSymbol) bool {
        for candidate in derived.GetHierarchy() {
            if object.ReferenceEquals(candidate, derived) {
                continue
            }
            let def = candidate.Definition ?? candidate
            if object.ReferenceEquals(def, ancestor) {
                return true
            }
        }
        return false
    }

    private func HasRemovedSynthesizedDelegateDependency(
        removedFunctions HashSet[FunctionSymbol],
        baseScope BoundGlobalScope
    ) bool {
        if removedFunctions.Count == 0 || baseScope.RefDelegateCache is not{} refCache || refCache.Symbols.Count == 0 {
            return false
        }
        let synth = HashSet[DelegateTypeSymbol](refCache.Symbols, ReferenceEqualityComparer.Instance)
        for fn in removedFunctions {
            if ContainsSynthesizedDelegate(fn.Type, synth) {
                return true
            }
            for param in fn.Parameters {
                if ContainsSynthesizedDelegate(param.Type, synth) {
                    return true
                }
            }
        }
        return false
    }

    private func ContainsSynthesizedDelegate(type TypeSymbol?, synth HashSet[DelegateTypeSymbol]) bool {
        if type == nil {
            return false
        }
        if type is DelegateTypeSymbol del && synth.Contains(del.Definition ?? del) {
            return true
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return ContainsSynthesizedDelegate(nullableUnderlying, synth)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return ContainsSynthesizedDelegate(platformUnderlying, synth)
        }
        switch type {
            case s is SliceTypeSymbol {
                return ContainsSynthesizedDelegate(s.ElementType, synth)
            }
            case a is ArrayTypeSymbol {
                return ContainsSynthesizedDelegate(a.ElementType, synth)
            }
            case r is RectangularArrayTypeSymbol {
                return ContainsSynthesizedDelegate(r.ElementType, synth)
            }
            case ptr is PointerTypeSymbol {
                return ContainsSynthesizedDelegate(ptr.PointeeType, synth)
            }
            case br is ByRefTypeSymbol {
                return ContainsSynthesizedDelegate(br.PointeeType, synth)
            }
            case seq is SequenceTypeSymbol {
                return ContainsSynthesizedDelegate(seq.ElementType, synth)
            }
            case aseq is AsyncSequenceTypeSymbol {
                return ContainsSynthesizedDelegate(aseq.ElementType, synth)
            }
            case ch is ChannelTypeSymbol {
                return ContainsSynthesizedDelegate(ch.ElementType, synth)
            }
            case m is MapTypeSymbol {
                return ContainsSynthesizedDelegate(m.KeyType, synth) || ContainsSynthesizedDelegate(m.ValueType, synth)
            }
            case t is TupleTypeSymbol {
                for elem in t.ElementTypes {
                    if ContainsSynthesizedDelegate(elem, synth) {
                        return true
                    }
                }
                return false
            }
            case fn is FunctionTypeSymbol {
                if ContainsSynthesizedDelegate(fn.ReturnType, synth) {
                    return true
                }
                for param in fn.ParameterTypes {
                    if ContainsSynthesizedDelegate(param, synth) {
                        return true
                    }
                }
                return false
            }
            case st is StructSymbol when !st.TypeArguments.IsDefaultOrEmpty {
                for arg in st.TypeArguments {
                    if ContainsSynthesizedDelegate(arg, synth) {
                        return true
                    }
                }
                return false
            }
            case iface is InterfaceSymbol when !iface.TypeArguments.IsDefaultOrEmpty {
                for arg in iface.TypeArguments {
                    if ContainsSynthesizedDelegate(arg, synth) {
                        return true
                    }
                }
                return false
            }
            default {
                return false
            }
        }
    }

    private func BuildUpdatedStructMethodList(
        baseScope BoundGlobalScope,
        references ReferenceResolver?,
        structSym StructSymbol,
        $package PackageSymbol,
        isStatic bool,
        baseMethods ImmutableArray[FunctionSymbol],
        removedSymbols HashSet[FunctionSymbol],
        addedByOldTree Dictionary[SyntaxTree, TreeMethodOrder],
        oldTreeSet HashSet[SyntaxTree],
        overlay SymbolMemberOverlay,
        forkRefDelegateCache SynthesizedRefDelegateCache,
        ref membersQueryingRefDelegates int32,
        addedDiagnostics ImmutableArray[Diagnostic].Builder,
        addedFailedCalls ImmutableArray[BoundErrorExpression].Builder
    ) ImmutableArray[FunctionSymbol] {
        let surviving = List[FunctionSymbol]()
        if !baseMethods.IsDefaultOrEmpty {
            for sym in baseMethods {
                if !removedSymbols.Contains(sym) {
                    surviving.Add(sym)
                }
            }
        }
        if addedByOldTree.Count == 0 {
            return surviving.ToImmutableArray()
        }

        let boundByNewDecl = Dictionary[FunctionDeclarationSyntax, FunctionSymbol](ReferenceEqualityComparer.Instance)
        let workingExisting = List[FunctionSymbol](surviving)
        for kv in addedByOldTree {
            for addedDecl in kv.Value.AddedDecls {
                let queriesBefore = forkRefDelegateCache.QueryCount
                let result = Binder.BindIncrementalStructMethod(
                    baseScope,
                    references,
                    structSym,
                    $package,
                    addedDecl,
                    isStatic,
                    workingExisting,
                    overlay,
                    forkRefDelegateCache
                )
                if forkRefDelegateCache.QueryCount > queriesBefore {
                    membersQueryingRefDelegates++
                }
                addedDiagnostics.AddRange(result.Diagnostics)
                addedFailedCalls.AddRange(result.FailedCalls)
                if result.Symbol is {} boundMethod {
                    workingExisting.Add(boundMethod)
                    boundByNewDecl[addedDecl] = boundMethod
                }
            }
        }

        // Assemble in deterministic source order: preserve untouched trees' order and replace edited trees' slices.
        let ordered = ImmutableArray.CreateBuilder[FunctionSymbol](workingExisting.Count)
        let emittedTrees = HashSet[SyntaxTree](ReferenceEqualityComparer.Instance)
        let emittedSymbols = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)

        let emitTreeMethods = func(oldTree SyntaxTree) {
            if !emittedTrees.Add(oldTree) {
                return
            }
            if addedByOldTree.TryGetValue(oldTree, out var order) {
                // Build reverse map newDecl -> surviving base symbol for matched methods in this tree.
                let matchedByNewDecl = Dictionary[FunctionDeclarationSyntax, FunctionSymbol](
                    ReferenceEqualityComparer.Instance
                )
                for sym in surviving {
                    if sym.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                        let mapped = overlay.ResolveSyntax(decl)
                        if mapped != nil {
                            matchedByNewDecl[mapped] = sym
                        }
                    }
                }
                for decl in order.AllNewDecls {
                    if matchedByNewDecl.TryGetValue(decl, out var existingSym) {
                        if emittedSymbols.Add(existingSym) {
                            ordered.Add(existingSym)
                        }
                    } else if boundByNewDecl.TryGetValue(decl, out var addedSym) {
                        if emittedSymbols.Add(addedSym) {
                            ordered.Add(addedSym)
                        }
                    }
                }
            } else {
                for sym in surviving {
                    if sym.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                        if emittedSymbols.Add(sym) {
                            ordered.Add(sym)
                        }
                    }
                }
            }
        }

        if !baseMethods.IsDefaultOrEmpty {
            for sym in baseMethods {
                let declTree = sym.Declaration?.SyntaxTree
                if declTree != nil && oldTreeSet.Contains(declTree) {
                    emitTreeMethods(declTree)
                } else if !removedSymbols.Contains(sym) && emittedSymbols.Add(sym) {
                    ordered.Add(sym)
                }
            }
        }
        // Emit any tree whose old part had zero methods before the edit.
        for kv in addedByOldTree {
            emitTreeMethods(kv.Key)
        }
        // Keep surviving out-of-body or synthetic methods (e.g. receiver operators) attached to the type.
        for sym in surviving {
            if emittedSymbols.Add(sym) {
                ordered.Add(sym)
            }
        }
        return ordered.ToImmutable()
    }

    private func AssembleTopLevelFunctionsInSourceOrder(
        baseFunctions ImmutableArray[FunctionSymbol],
        removedTopLevel HashSet[FunctionSymbol],
        edits List[PendingTopLevelFunctionEdit],
        addedByNewTree Dictionary[SyntaxTree, List[FunctionSymbol]]
    ) ImmutableArray[FunctionSymbol] {
        let editByOldTree = Dictionary[SyntaxTree, PendingTopLevelFunctionEdit](ReferenceEqualityComparer.Instance)
        for edit in edits {
            editByOldTree[edit.OldTree] = edit
        }
        let ordered = ImmutableArray.CreateBuilder[FunctionSymbol]()
        let emittedTrees = HashSet[SyntaxTree](ReferenceEqualityComparer.Instance)
        let emittedSymbols = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)

        let emitEditTree = func(edit PendingTopLevelFunctionEdit) {
            if !emittedTrees.Add(edit.OldTree) {
                return
            }
            for fn in baseFunctions {
                if !removedTopLevel.Contains(fn) &&
                    fn.Declaration is {} decl &&
                    object.ReferenceEquals(decl.SyntaxTree, edit.OldTree) &&
                    emittedSymbols.Add(fn) {
                    ordered.Add(fn)
                }
            }
            if addedByNewTree.TryGetValue(edit.NewTree, out var added) {
                for fn in added {
                    if emittedSymbols.Add(fn) {
                        ordered.Add(fn)
                    }
                }
            }
        }

        for fn in baseFunctions {
            if fn.Declaration is {} decl && editByOldTree.TryGetValue(decl.SyntaxTree, out var edit) {
                emitEditTree(edit)
            } else if !removedTopLevel.Contains(fn) && emittedSymbols.Add(fn) {
                ordered.Add(fn)
            }
        }
        for edit in edits {
            emitEditTree(edit)
        }
        return ordered.ToImmutable()
    }

    private func HasDeclarationExpressionReferenceInTypeOrNested(
        baseScope BoundGlobalScope,
        owner StructSymbol,
        names HashSet[string]
    ) bool {
        if names.Count == 0 {
            return false
        }
        let relevantTypes = List[StructSymbol]()
        relevantTypes.Add(owner)
        for candidate in baseScope.Structs {
            if IsNestedInside(candidate, owner) {
                relevantTypes.Add(candidate)
            }
        }
        for structSym in relevantTypes {
            for field in structSym.Fields.Concat(structSym.StaticFields).Concat(structSym.ConstFields) {
                if field.Declaration is FieldDeclarationSyntax fieldDecl &&
                    IdentifierBodyIndex.ContainsAnyIdentifier(fieldDecl.Initializer, names) {
                    return true
                }
            }
            if !structSym.Methods.IsDefaultOrEmpty {
                for method in structSym.Methods {
                    if method.Declaration is {} decl && HasParameterDefaultMatching(decl.Parameters, names) {
                        return true
                    }
                }
            }
            if !structSym.StaticMethods.IsDefaultOrEmpty {
                for method in structSym.StaticMethods {
                    if !method.IsExtension &&
                        method.Declaration is {} decl &&
                        HasParameterDefaultMatching(decl.Parameters, names) {
                        return true
                    }
                }
            }
            if !structSym.ExplicitConstructors.IsDefaultOrEmpty {
                for ctor in structSym.ExplicitConstructors {
                    if ctor.Declaration is {} decl {
                        if HasParameterDefaultMatching(decl.Parameters, names) {
                            return true
                        }
                        if decl.BaseArguments.Count > 0 {
                            for arg in decl.BaseArguments {
                                if IdentifierBodyIndex.ContainsAnyIdentifier(arg, names) {
                                    return true
                                }
                            }
                        }
                    }
                }
            }
            for prop in EnumerateStructProperties(structSym) {
                if prop.Declaration is {} propDecl && HasParameterDefaultMatching(propDecl.Parameters, names) {
                    return true
                }
            }
            if structSym.Declaration is {} structDecl {
                if structDecl.PrimaryConstructorParameters is {} primaryParams &&
                    HasParameterDefaultMatching(primaryParams, names) {
                    return true
                }
                if structDecl.BaseConstructorArguments is {} baseArgs {
                    for arg in baseArgs {
                        if IdentifierBodyIndex.ContainsAnyIdentifier(arg, names) {
                            return true
                        }
                    }
                }
                if structDecl.SharedBlock is {} sharedBlock {
                    for initBlock in sharedBlock.InitBlocks {
                        if IdentifierBodyIndex.ContainsAnyIdentifier(initBlock.Body, names) {
                            return true
                        }
                    }
                }
            }
        }
        return false
    }

    private func HasParameterDefaultMatching(
        parameters SeparatedSyntaxList[ParameterSyntax],
        names HashSet[string]
    ) bool {
        for param in parameters {
            if param.DefaultValue != nil && IdentifierBodyIndex.ContainsAnyIdentifier(param.DefaultValue, names) {
                return true
            }
        }
        return false
    }

    private func CollectPrivateDependentBodies(
        baseScope BoundGlobalScope,
        owner StructSymbol,
        names HashSet[string],
        oldTreeSet HashSet[SyntaxTree],
        removedSymbols HashSet[FunctionSymbol],
        dirtyMembers HashSet[FunctionSymbol]
    ) {
        let relevantTypes = List[StructSymbol]()
        relevantTypes.Add(owner)
        for candidate in baseScope.Structs {
            if IsNestedInside(candidate, owner) {
                relevantTypes.Add(candidate)
            }
        }
        for structSym in relevantTypes {
            if !structSym.Methods.IsDefaultOrEmpty {
                for method in structSym.Methods {
                    MaybeAddDirtyMember(
                        method,
                        method.Declaration?.Body,
                        names,
                        oldTreeSet,
                        removedSymbols,
                        dirtyMembers
                    )
                }
            }
            if !structSym.StaticMethods.IsDefaultOrEmpty {
                for method in structSym.StaticMethods {
                    if !method.IsExtension {
                        MaybeAddDirtyMember(
                            method,
                            method.Declaration?.Body,
                            names,
                            oldTreeSet,
                            removedSymbols,
                            dirtyMembers
                        )
                    }
                }
            }
            if !structSym.ExplicitConstructors.IsDefaultOrEmpty {
                for ctor in structSym.ExplicitConstructors {
                    MaybeAddDirtyMember(
                        ctor.Function,
                        ctor.Declaration?.Body,
                        names,
                        oldTreeSet,
                        removedSymbols,
                        dirtyMembers
                    )
                }
            }
            if structSym.Deinitializer is {Declaration: {} deinitDecl} deinit {
                MaybeAddDirtyMember(deinit.Function, deinitDecl.Body, names, oldTreeSet, removedSymbols, dirtyMembers)
            }
            for prop in EnumerateStructProperties(structSym) {
                MaybeAddDirtyMember(
                    prop.GetterSymbol,
                    prop.GetterBodySyntax,
                    names,
                    oldTreeSet,
                    removedSymbols,
                    dirtyMembers
                )
                MaybeAddDirtyMember(
                    prop.SetterSymbol,
                    prop.SetterBodySyntax,
                    names,
                    oldTreeSet,
                    removedSymbols,
                    dirtyMembers
                )
            }
            for ev in EnumerateStructEvents(structSym) {
                MaybeAddDirtyMember(
                    ev.AddMethodSymbol,
                    ev.AddBodySyntax,
                    names,
                    oldTreeSet,
                    removedSymbols,
                    dirtyMembers
                )
                MaybeAddDirtyMember(
                    ev.RemoveMethodSymbol,
                    ev.RemoveBodySyntax,
                    names,
                    oldTreeSet,
                    removedSymbols,
                    dirtyMembers
                )
                MaybeAddDirtyMember(
                    ev.RaiseMethodSymbol,
                    ev.RaiseBodySyntax,
                    names,
                    oldTreeSet,
                    removedSymbols,
                    dirtyMembers
                )
            }
        }
    }

    private func MaybeAddDirtyMember(
        member FunctionSymbol?,
        body SyntaxNode?,
        names HashSet[string],
        oldTreeSet HashSet[SyntaxTree],
        removedSymbols HashSet[FunctionSymbol],
        dirtyMembers HashSet[FunctionSymbol]
    ) {
        if member == nil || body == nil || removedSymbols.Contains(member) {
            return
        }
        if body.SyntaxTree != nil && oldTreeSet.Contains(body.SyntaxTree) {
            return
        }
        if IdentifierBodyIndex.ContainsAnyIdentifier(body, names) {
            dirtyMembers.Add(member)
        }
    }

    private func IsNestedInside(candidate StructSymbol, ancestor StructSymbol) bool {
        var current = candidate.ContainingType
        var depth = 0
        while current != nil && depth < 32 {
            if object.ReferenceEquals(current, ancestor) {
                return true
            }
            current = current.ContainingType
            depth++
        }
        return false
    }

    // ---- Body-only symbol mapping helpers ----
    private func MapBodyOnlyTreeSymbols(
        treeIndex GlobalScopeTreeIndex,
        oldTree SyntaxTree,
        importMap Dictionary[ImportSyntax, ImportSyntax],
        functionMap Dictionary[FunctionDeclarationSyntax, FunctionDeclarationSyntax],
        structMap Dictionary[StructDeclarationSyntax, StructDeclarationSyntax],
        interfaceMap Dictionary[InterfaceDeclarationSyntax, InterfaceDeclarationSyntax],
        constructorMap Dictionary[ConstructorDeclarationSyntax, ConstructorDeclarationSyntax],
        deinitMap Dictionary[DeinitDeclarationSyntax, DeinitDeclarationSyntax],
        fieldMap Dictionary[FieldDeclarationSyntax, FieldDeclarationSyntax],
        propertyMap Dictionary[PropertyDeclarationSyntax, PropertyDeclarationSyntax],
        eventMap Dictionary[EventDeclarationSyntax, EventDeclarationSyntax],
        enumMap Dictionary[EnumDeclarationSyntax, EnumDeclarationSyntax],
        delegateMap Dictionary[DelegateDeclarationSyntax, DelegateDeclarationSyntax],
        typeAliasMap Dictionary[TypeAliasDeclarationSyntax, TypeAliasDeclarationSyntax],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        propertyAccessors Dictionary[PropertySymbol, (BlockStatementSyntax?, BlockStatementSyntax?)],
        eventAccessors Dictionary[EventSymbol, (BlockStatementSyntax?, BlockStatementSyntax?, BlockStatementSyntax?)],
        partialStructUpdates Dictionary[
            StructSymbol,
            List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]
        ],
        partialInterfaceUpdates Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ]
    ) bool {
        let members = treeIndex.GetMembers(oldTree)
        for imp in members.Imports {
            if imp.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                if !importMap.TryGetValue(decl, out var updated) {
                    return false
                }
                syntaxMap[decl] = updated
            }
        }
        for fn in members.Functions {
            if fn.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                if !functionMap.TryGetValue(decl, out var updated) {
                    return false
                }
                syntaxMap[decl] = updated
                MapParameterSyntaxes(fn.Parameters, updated.Parameters, updated.Receiver, syntaxMap)
            }
        }
        for pair in structMap {
            let oldPart = pair.Key
            let newPart = pair.Value
            if !treeIndex.TryGetStructForPart(oldPart, out var structSym) || structSym == nil {
                continue
            }
            if structSym.Declaration is {} baseDecl {
                if baseDecl.PartialPartLocations.Length > 1 {
                    if !partialStructUpdates.TryGetValue(structSym, out var partList) {
                        partList = List[(StructDeclarationSyntax, StructDeclarationSyntax)]()
                        partialStructUpdates.Add(structSym, partList)
                    }
                    partList.Add((oldPart, newPart))
                } else if object.ReferenceEquals(baseDecl.SyntaxTree, oldTree) {
                    let updatedStruct = NormalizeStructForOverlay(baseDecl, oldPart, newPart)
                    if updatedStruct == nil {
                        return false
                    }
                    syntaxMap[baseDecl] = updatedStruct
                }
                if newPart.PrimaryConstructorParameters is {} newPrimaryParams {
                    MapParameterSyntaxes(structSym.PrimaryConstructorParameters, newPrimaryParams, nil, syntaxMap)
                }
            }
        }
        for pair in interfaceMap {
            let oldPart = pair.Key
            let newPart = pair.Value
            if !treeIndex.TryGetInterfaceForPart(oldPart, out var ifaceSym) || ifaceSym == nil {
                continue
            }
            if ifaceSym.Declaration.PartialPartLocations.Length > 1 {
                if !partialInterfaceUpdates.TryGetValue(ifaceSym, out var partList) {
                    partList = List[(InterfaceDeclarationSyntax, InterfaceDeclarationSyntax)]()
                    partialInterfaceUpdates.Add(ifaceSym, partList)
                }
                partList.Add((oldPart, newPart))
            } else if object.ReferenceEquals(ifaceSym.Declaration.SyntaxTree, oldTree) {
                syntaxMap[ifaceSym.Declaration] = newPart
            }
        }
        for enumSym in members.Enums {
            if object.ReferenceEquals(enumSym.Declaration.SyntaxTree, oldTree) {
                if !enumMap.TryGetValue(enumSym.Declaration, out var updated) {
                    return false
                }
                syntaxMap[enumSym.Declaration] = updated
            }
        }
        for delSym in members.Delegates {
            if delSym.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                if !delegateMap.TryGetValue(decl, out var updated) {
                    return false
                }
                syntaxMap[decl] = updated
                MapParameterSyntaxes(delSym.Parameters, updated.Parameters, nil, syntaxMap)
            }
        }
        for aliasSym in members.TypeAliases {
            if aliasSym.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                if !typeAliasMap.TryGetValue(decl, out var updated) {
                    return false
                }
                syntaxMap[decl] = updated
            }
        }
        for structSym in members.MemberBearingStructs {
            for field in structSym.Fields.Concat(structSym.StaticFields).Concat(structSym.ConstFields) {
                let decl SyntaxNode? = field.Declaration
                if decl == nil || !object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                    continue
                }
                if decl is FieldDeclarationSyntax fieldDecl {
                    if !fieldMap.TryGetValue(fieldDecl, out var updatedField) {
                        return false
                    }
                    syntaxMap[fieldDecl] = updatedField
                } else if decl is ParameterSyntax oldParam {
                    if !TryMapPrimaryCtorParam(oldParam, structMap, out var updatedParam) {
                        return false
                    }
                    syntaxMap[oldParam] = updatedParam
                }
            }
            if !structSym.ExplicitConstructors.IsDefaultOrEmpty {
                for ctor in structSym.ExplicitConstructors {
                    if ctor.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                        if !constructorMap.TryGetValue(decl, out var updated) {
                            return false
                        }
                        syntaxMap[decl] = updated
                        MapParameterSyntaxes(ctor.Parameters, updated.Parameters, nil, syntaxMap)
                    }
                }
            }
            if structSym.Deinitializer is {Declaration: {} decl} && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                if !deinitMap.TryGetValue(decl, out var updated) {
                    return false
                }
                syntaxMap[decl] = updated
            }
            for prop in EnumerateStructProperties(structSym) {
                if prop.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                    if !propertyMap.TryGetValue(decl, out var updated) {
                        return false
                    }
                    let newGetter = GetPropertyAccessorBody(updated, isGetter: true)
                    let newSetter = GetPropertyAccessorBody(updated, isGetter: false)
                    if (prop.GetterBodySyntax != nil) != (newGetter != nil) ||
                        (prop.SetterBodySyntax != nil) != (newSetter != nil) {
                        return false
                    }
                    syntaxMap[decl] = updated
                    propertyAccessors[prop] = (newGetter, newSetter)
                    MapParameterSyntaxes(prop.Parameters, updated.Parameters, nil, syntaxMap)
                }
            }
            for ev in EnumerateStructEvents(structSym) {
                if ev.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                    if !eventMap.TryGetValue(decl, out var updated) {
                        return false
                    }
                    let newAdd = GetEventAccessorBody(updated, EventAccessorKind.Add)
                    let newRemove = GetEventAccessorBody(updated, EventAccessorKind.Remove)
                    let newRaise = GetEventAccessorBody(updated, EventAccessorKind.Raise)
                    if (ev.AddBodySyntax != nil) != (newAdd != nil) ||
                        (ev.RemoveBodySyntax != nil) != (newRemove != nil) ||
                        (ev.RaiseBodySyntax != nil) != (newRaise != nil) {
                        return false
                    }
                    syntaxMap[decl] = updated
                    eventAccessors[ev] = (newAdd, newRemove, newRaise)
                }
            }
        }
        for ifaceSym in members.MemberBearingInterfaces {
            for field in ifaceSym.StaticFields.Concat(ifaceSym.ConstFields) {
                if field.Declaration is FieldDeclarationSyntax fieldDecl &&
                    object.ReferenceEquals(fieldDecl.SyntaxTree, oldTree) {
                    if !fieldMap.TryGetValue(fieldDecl, out var updatedField) {
                        return false
                    }
                    syntaxMap[fieldDecl] = updatedField
                }
            }
            if !ifaceSym.Properties.IsDefaultOrEmpty {
                for prop in ifaceSym.Properties {
                    if prop.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                        if !propertyMap.TryGetValue(decl, out var updated) {
                            return false
                        }
                        let newGetter = GetPropertyAccessorBody(updated, isGetter: true)
                        let newSetter = GetPropertyAccessorBody(updated, isGetter: false)
                        if (prop.GetterBodySyntax != nil) != (newGetter != nil) ||
                            (prop.SetterBodySyntax != nil) != (newSetter != nil) {
                            return false
                        }
                        syntaxMap[decl] = updated
                        propertyAccessors[prop] = (newGetter, newSetter)
                        MapParameterSyntaxes(prop.Parameters, updated.Parameters, nil, syntaxMap)
                    }
                }
            }
            if !ifaceSym.Events.IsDefaultOrEmpty {
                for ev in ifaceSym.Events {
                    if ev.Declaration is {} decl && object.ReferenceEquals(decl.SyntaxTree, oldTree) {
                        if !eventMap.TryGetValue(decl, out var updated) {
                            return false
                        }
                        let newAdd = GetEventAccessorBody(updated, EventAccessorKind.Add)
                        let newRemove = GetEventAccessorBody(updated, EventAccessorKind.Remove)
                        let newRaise = GetEventAccessorBody(updated, EventAccessorKind.Raise)
                        if (ev.AddBodySyntax != nil) != (newAdd != nil) ||
                            (ev.RemoveBodySyntax != nil) != (newRemove != nil) ||
                            (ev.RaiseBodySyntax != nil) != (newRaise != nil) {
                            return false
                        }
                        syntaxMap[decl] = updated
                        eventAccessors[ev] = (newAdd, newRemove, newRaise)
                    }
                }
            }
        }
        return true
    }

    private func MapStructNonMethodMembers(
        structSym StructSymbol,
        oldTree SyntaxTree,
        oldNorm StructDeclarationSyntax,
        newNorm StructDeclarationSyntax,
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        propertyAccessors Dictionary[PropertySymbol, (BlockStatementSyntax?, BlockStatementSyntax?)],
        eventAccessors Dictionary[EventSymbol, (BlockStatementSyntax?, BlockStatementSyntax?, BlockStatementSyntax?)],
        anchors List[DeclAnchorPair]
    ) {
        let fieldMap = Dictionary[FieldDeclarationSyntax, FieldDeclarationSyntax](ReferenceEqualityComparer.Instance)
        for var i = 0; i < oldNorm.Fields.Length; i++ {
            fieldMap[oldNorm.Fields[i]] = newNorm.Fields[i]
            anchors.Add(DeclAnchorPair(oldNorm.Fields[i], newNorm.Fields[i]))
        }
        if oldNorm.SharedBlock is {} oldShared && newNorm.SharedBlock is {} newShared {
            for var i = 0; i < oldShared.Fields.Length; i++ {
                fieldMap[oldShared.Fields[i]] = newShared.Fields[i]
                anchors.Add(DeclAnchorPair(oldShared.Fields[i], newShared.Fields[i]))
            }
        }
        for field in structSym.Fields.Concat(structSym.StaticFields).Concat(structSym.ConstFields) {
            if field.Declaration is FieldDeclarationSyntax fieldDecl &&
                object.ReferenceEquals(fieldDecl.SyntaxTree, oldTree) &&
                fieldMap.TryGetValue(fieldDecl, out var mappedField) {
                syntaxMap[fieldDecl] = mappedField
            } else if field.Declaration is ParameterSyntax oldParam &&
                object.ReferenceEquals(oldParam.SyntaxTree, oldTree) &&
                newNorm.PrimaryConstructorParameters is {} newPrimaryParams {
                let mappedParam = newPrimaryParams.FirstOrDefault(
                    (p ParameterSyntax) -> p.Identifier?.ValueText == field.Name
                )
                if mappedParam != nil {
                    syntaxMap[oldParam] = mappedParam
                }
            }
        }

        let ctorMap = Dictionary[ConstructorDeclarationSyntax, ConstructorDeclarationSyntax](
            ReferenceEqualityComparer.Instance
        )
        for var i = 0; i < oldNorm.Constructors.Length; i++ {
            ctorMap[oldNorm.Constructors[i]] = newNorm.Constructors[i]
            anchors.Add(DeclAnchorPair(oldNorm.Constructors[i], newNorm.Constructors[i]))
        }
        if !structSym.ExplicitConstructors.IsDefaultOrEmpty {
            for ctor in structSym.ExplicitConstructors {
                if ctor.Declaration is {} decl && ctorMap.TryGetValue(decl, out var mappedCtor) {
                    syntaxMap[decl] = mappedCtor
                    MapParameterSyntaxes(ctor.Parameters, mappedCtor.Parameters, nil, syntaxMap)
                }
            }
        }

        if oldNorm.Deinitializer is {} oldDeinit && newNorm.Deinitializer is {} newDeinit {
            syntaxMap[oldDeinit] = newDeinit
            anchors.Add(DeclAnchorPair(oldDeinit, newDeinit))
        }

        let propMap = Dictionary[PropertyDeclarationSyntax, PropertyDeclarationSyntax](
            ReferenceEqualityComparer.Instance
        )
        for var i = 0; i < oldNorm.Properties.Length; i++ {
            propMap[oldNorm.Properties[i]] = newNorm.Properties[i]
            anchors.Add(DeclAnchorPair(oldNorm.Properties[i], newNorm.Properties[i]))
        }
        if oldNorm.SharedBlock is {} oldSharedP && newNorm.SharedBlock is {} newSharedP {
            for var i = 0; i < oldSharedP.Properties.Length; i++ {
                propMap[oldSharedP.Properties[i]] = newSharedP.Properties[i]
                anchors.Add(DeclAnchorPair(oldSharedP.Properties[i], newSharedP.Properties[i]))
            }
        }
        for prop in EnumerateStructProperties(structSym) {
            if prop.Declaration is {} decl && propMap.TryGetValue(decl, out var mappedProp) {
                syntaxMap[decl] = mappedProp
                propertyAccessors[prop] = (
                    GetPropertyAccessorBody(mappedProp, isGetter: true),
                    GetPropertyAccessorBody(mappedProp, isGetter: false)
                )
                MapParameterSyntaxes(prop.Parameters, mappedProp.Parameters, nil, syntaxMap)
            }
        }

        let eventMap = Dictionary[EventDeclarationSyntax, EventDeclarationSyntax](ReferenceEqualityComparer.Instance)
        for var i = 0; i < oldNorm.Events.Length; i++ {
            eventMap[oldNorm.Events[i]] = newNorm.Events[i]
            anchors.Add(DeclAnchorPair(oldNorm.Events[i], newNorm.Events[i]))
        }
        if oldNorm.SharedBlock is {} oldSharedE && newNorm.SharedBlock is {} newSharedE {
            for var i = 0; i < oldSharedE.Events.Length; i++ {
                eventMap[oldSharedE.Events[i]] = newSharedE.Events[i]
                anchors.Add(DeclAnchorPair(oldSharedE.Events[i], newSharedE.Events[i]))
            }
        }
        for ev in EnumerateStructEvents(structSym) {
            if ev.Declaration is {} decl && eventMap.TryGetValue(decl, out var mappedEvent) {
                syntaxMap[decl] = mappedEvent
                eventAccessors[ev] = (
                    GetEventAccessorBody(mappedEvent, EventAccessorKind.Add),
                    GetEventAccessorBody(mappedEvent, EventAccessorKind.Remove),
                    GetEventAccessorBody(mappedEvent, EventAccessorKind.Raise)
                )
            }
        }
    }

    private func MapNonStructTopLevelSymbols(
        baseScope BoundGlobalScope,
        oldTree SyntaxTree,
        enumMap Dictionary[EnumDeclarationSyntax, EnumDeclarationSyntax],
        delegateMap Dictionary[DelegateDeclarationSyntax, DelegateDeclarationSyntax],
        aliasMap Dictionary[TypeAliasDeclarationSyntax, TypeAliasDeclarationSyntax],
        interfaceMap Dictionary[InterfaceDeclarationSyntax, InterfaceDeclarationSyntax],
        interfaceLookup Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        propertyAccessors Dictionary[PropertySymbol, (BlockStatementSyntax?, BlockStatementSyntax?)],
        eventAccessors Dictionary[EventSymbol, (BlockStatementSyntax?, BlockStatementSyntax?, BlockStatementSyntax?)],
        partialInterfaceUpdates Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ]
    ) {
        for enumSym in baseScope.Enums {
            if enumMap.TryGetValue(enumSym.Declaration, out var mapped) {
                syntaxMap[enumSym.Declaration] = mapped
            }
        }
        for delSym in baseScope.Delegates {
            if delSym.Declaration is {} decl && delegateMap.TryGetValue(decl, out var mapped) {
                syntaxMap[decl] = mapped
                MapParameterSyntaxes(delSym.Parameters, mapped.Parameters, nil, syntaxMap)
            }
        }
        for aliasSym in baseScope.DeclaredTypeAliases {
            if aliasSym.Declaration is {} decl && aliasMap.TryGetValue(decl, out var mapped) {
                syntaxMap[decl] = mapped
            }
        }
        for pair in interfaceMap {
            MapInterfacePartAndMembers(
                pair.Key,
                pair.Value,
                interfaceLookup,
                syntaxMap,
                propertyAccessors,
                eventAccessors,
                partialInterfaceUpdates
            )
        }
    }

    private func MapNestedNonStructSymbol(
        baseScope BoundGlobalScope,
        oldNested MemberSyntax,
        newNested MemberSyntax,
        interfaceLookup Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        propertyAccessors Dictionary[PropertySymbol, (BlockStatementSyntax?, BlockStatementSyntax?)],
        eventAccessors Dictionary[EventSymbol, (BlockStatementSyntax?, BlockStatementSyntax?, BlockStatementSyntax?)],
        partialInterfaceUpdates Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ]
    ) {
        if oldNested is EnumDeclarationSyntax oldEnum && newNested is EnumDeclarationSyntax newEnum {
            syntaxMap[oldEnum] = newEnum
        } else if oldNested is DelegateDeclarationSyntax oldDel && newNested is DelegateDeclarationSyntax newDel {
            syntaxMap[oldDel] = newDel
            for delSym in baseScope.Delegates {
                if object.ReferenceEquals(delSym.Declaration, oldDel) {
                    MapParameterSyntaxes(delSym.Parameters, newDel.Parameters, nil, syntaxMap)
                }
            }
        } else if oldNested is InterfaceDeclarationSyntax oldIface && newNested is InterfaceDeclarationSyntax newIface {
            MapInterfacePartAndMembers(
                oldIface,
                newIface,
                interfaceLookup,
                syntaxMap,
                propertyAccessors,
                eventAccessors,
                partialInterfaceUpdates
            )
        }
    }

    private func MapInterfacePartAndMembers(
        oldIface InterfaceDeclarationSyntax,
        newIface InterfaceDeclarationSyntax,
        interfaceLookup Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        propertyAccessors Dictionary[PropertySymbol, (BlockStatementSyntax?, BlockStatementSyntax?)],
        eventAccessors Dictionary[EventSymbol, (BlockStatementSyntax?, BlockStatementSyntax?, BlockStatementSyntax?)],
        partialInterfaceUpdates Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ]
    ) {
        if !interfaceLookup.TryGetValue(oldIface, out var ifaceSym) {
            return
        }
        if ifaceSym.Declaration.PartialPartLocations.Length > 1 {
            if !partialInterfaceUpdates.TryGetValue(ifaceSym, out var partList) {
                partList = List[(InterfaceDeclarationSyntax, InterfaceDeclarationSyntax)]()
                partialInterfaceUpdates.Add(ifaceSym, partList)
            }
            partList.Add((oldIface, newIface))
        } else {
            syntaxMap[ifaceSym.Declaration] = newIface
        }
        let oldMethods = oldIface
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .OrderBy((n FunctionDeclarationSyntax) -> n.Span.Start)
            .ToList()
        let newMethods = newIface
            .DescendantNodes()
            .OfType[FunctionDeclarationSyntax]()
            .OrderBy((n FunctionDeclarationSyntax) -> n.Span.Start)
            .ToList()
        if oldMethods.Count == newMethods.Count {
            let fnMap = Dictionary[FunctionDeclarationSyntax, FunctionDeclarationSyntax](
                ReferenceEqualityComparer.Instance
            )
            for var i = 0; i < oldMethods.Count; i++ {
                fnMap[oldMethods[i]] = newMethods[i]
                syntaxMap[oldMethods[i]] = newMethods[i]
            }
            for m in EnumerateInterfaceMethods(ifaceSym) {
                if m.Declaration is {} decl && fnMap.TryGetValue(decl, out var mapped) {
                    MapParameterSyntaxes(m.Parameters, mapped.Parameters, mapped.Receiver, syntaxMap)
                }
            }
        }
        let oldProps = oldIface
            .DescendantNodes()
            .OfType[PropertyDeclarationSyntax]()
            .OrderBy((n PropertyDeclarationSyntax) -> n.Span.Start)
            .ToList()
        let newProps = newIface
            .DescendantNodes()
            .OfType[PropertyDeclarationSyntax]()
            .OrderBy((n PropertyDeclarationSyntax) -> n.Span.Start)
            .ToList()
        if oldProps.Count == newProps.Count {
            let propMap = Dictionary[PropertyDeclarationSyntax, PropertyDeclarationSyntax](
                ReferenceEqualityComparer.Instance
            )
            for var i = 0; i < oldProps.Count; i++ {
                propMap[oldProps[i]] = newProps[i]
                syntaxMap[oldProps[i]] = newProps[i]
            }
            if !ifaceSym.Properties.IsDefaultOrEmpty {
                for prop in ifaceSym.Properties {
                    if prop.Declaration is {} decl && propMap.TryGetValue(decl, out var mapped) {
                        propertyAccessors[prop] = (
                            GetPropertyAccessorBody(mapped, isGetter: true),
                            GetPropertyAccessorBody(mapped, isGetter: false)
                        )
                        MapParameterSyntaxes(prop.Parameters, mapped.Parameters, nil, syntaxMap)
                    }
                }
            }
        }
        let oldEvents = oldIface
            .DescendantNodes()
            .OfType[EventDeclarationSyntax]()
            .OrderBy((n EventDeclarationSyntax) -> n.Span.Start)
            .ToList()
        let newEvents = newIface
            .DescendantNodes()
            .OfType[EventDeclarationSyntax]()
            .OrderBy((n EventDeclarationSyntax) -> n.Span.Start)
            .ToList()
        if oldEvents.Count == newEvents.Count {
            let evMap = Dictionary[EventDeclarationSyntax, EventDeclarationSyntax](ReferenceEqualityComparer.Instance)
            for var i = 0; i < oldEvents.Count; i++ {
                evMap[oldEvents[i]] = newEvents[i]
                syntaxMap[oldEvents[i]] = newEvents[i]
            }
            if !ifaceSym.Events.IsDefaultOrEmpty {
                for ev in ifaceSym.Events {
                    if ev.Declaration is {} decl && evMap.TryGetValue(decl, out var mapped) {
                        eventAccessors[ev] = (
                            GetEventAccessorBody(mapped, EventAccessorKind.Add),
                            GetEventAccessorBody(mapped, EventAccessorKind.Remove),
                            GetEventAccessorBody(mapped, EventAccessorKind.Raise)
                        )
                    }
                }
            }
        }
    }

    // ---- Partial declaration overlays (non-mutating) ----
    private func ApplyPartialStructDeclarationOverlays(
        updates Dictionary[StructSymbol, List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode]
    ) {
        for kv in updates {
            let structSym = kv.Key
            let parts = kv.Value
            if structSym.Declaration is not{} oldMerged || parts.Count == 0 {
                continue
            }
            syntaxMap[oldMerged] = BuildUpdatedPartialStructDeclaration(oldMerged, parts)
        }
    }

    internal func BuildUpdatedPartialStructDeclaration(
        oldMerged StructDeclarationSyntax,
        parts List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]
    ) StructDeclarationSyntax {
        let byOldPart = Dictionary[StructDeclarationSyntax, StructDeclarationSyntax](ReferenceEqualityComparer.Instance)
        let byOldLoc = Dictionary[(string, int32), (NewIdLoc TextLocation, NewExtent TextLocation)]()
        for (oldPart, newPart) in parts {
            byOldPart[oldPart] = newPart
            if oldPart.Identifier is {} oldId && newPart.Identifier is {} newId {
                let key = (oldId.Location.FileName ?? string.Empty, oldId.Span.Start)
                byOldLoc[key] = (newId.Location, newPart.Location)
            }
        }
        var newPrimaryTree = oldMerged.SyntaxTree
        var newPrimaryIdentifier = oldMerged.Identifier
        for (oldPart, newPart) in parts {
            if object.ReferenceEquals(oldMerged.SyntaxTree, oldPart.SyntaxTree) &&
                oldMerged.Identifier is {} mergedId &&
                oldPart.Identifier is {} partId &&
                mergedId.Span.Start == partId.Span.Start {
                newPrimaryTree = newPart.SyntaxTree
                newPrimaryIdentifier = newPart.Identifier
                break
            }
        }
        let updatedPartLocations = ImmutableArray.CreateBuilder[TextLocation](oldMerged.PartialPartLocations.Length)
        let updatedPartExtents = ImmutableArray.CreateBuilder[TextLocation](oldMerged.PartialPartExtents.Length)
        for var i = 0; i < oldMerged.PartialPartLocations.Length; i++ {
            let loc = oldMerged.PartialPartLocations[i]
            let key = (loc.FileName ?? string.Empty, loc.Span.Start)
            if byOldLoc.TryGetValue(key, out var replacement) {
                updatedPartLocations.Add(replacement.NewIdLoc)
                if i < oldMerged.PartialPartExtents.Length {
                    updatedPartExtents.Add(replacement.NewExtent)
                }
            } else {
                updatedPartLocations.Add(loc)
                if i < oldMerged.PartialPartExtents.Length {
                    updatedPartExtents.Add(oldMerged.PartialPartExtents[i])
                }
            }
        }
        let updatedDocSource = if oldMerged.DocumentationSource is {} docSource &&
            byOldPart.TryGetValue(docSource, out var newDocSource) {
            newDocSource
        } else {
            oldMerged.DocumentationSource
        }
        let updatedSharedBlock = UpdateMergedSharedBlock(oldMerged.SharedBlock, parts)
        var updatedPrimaryCtorOpen = oldMerged.PrimaryConstructorOpenParenthesisToken
        var updatedPrimaryCtorParams = oldMerged.PrimaryConstructorParameters
        var updatedPrimaryCtorClose = oldMerged.PrimaryConstructorCloseParenthesisToken
        if oldMerged.PrimaryConstructorParameters != nil {
            for (oldPart, newPart) in parts {
                if oldPart.PrimaryConstructorParameters != nil &&
                    newPart.PrimaryConstructorParameters != nil &&
                    (
                        object.ReferenceEquals(
                            oldPart.PrimaryConstructorParameters,
                            oldMerged.PrimaryConstructorParameters
                        ) ||
                            object.ReferenceEquals(
                                oldPart.PrimaryConstructorOpenParenthesisToken,
                                oldMerged.PrimaryConstructorOpenParenthesisToken
                            )
                    ) {
                    updatedPrimaryCtorOpen = newPart.PrimaryConstructorOpenParenthesisToken
                    updatedPrimaryCtorParams = newPart.PrimaryConstructorParameters
                    updatedPrimaryCtorClose = newPart.PrimaryConstructorCloseParenthesisToken
                    break
                }
            }
        }
        let updatedMerged = StructDeclarationSyntax(
            newPrimaryTree,
            oldMerged.AccessibilityModifier,
            oldMerged.TypeKeyword,
            newPrimaryIdentifier,
            oldMerged.DataKeyword,
            oldMerged.InlineKeyword,
            oldMerged.OpenModifier,
            oldMerged.StructKeyword,
            updatedPrimaryCtorOpen,
            updatedPrimaryCtorParams,
            updatedPrimaryCtorClose,
            oldMerged.BaseColonToken,
            oldMerged.BaseTypeIdentifier,
            oldMerged.AdditionalBaseTypeIdentifiers,
            oldMerged.OpenBraceToken,
            oldMerged.Fields,
            oldMerged.Properties,
            oldMerged.Events,
            oldMerged.Methods,
            oldMerged.CloseBraceToken
        ){
            BaseTypeClauses = oldMerged.BaseTypeClauses,
            SharedBlock = updatedSharedBlock,
            BaseConstructorOpenParenthesisToken = oldMerged.BaseConstructorOpenParenthesisToken,
            BaseConstructorArguments = oldMerged.BaseConstructorArguments,
            BaseConstructorCloseParenthesisToken = oldMerged.BaseConstructorCloseParenthesisToken,
            Constructors = oldMerged.Constructors,
            Deinitializer = oldMerged.Deinitializer,
            NestedTypes = oldMerged.NestedTypes,
            TypeParameterList = oldMerged.TypeParameterList,
            RefModifier = oldMerged.RefModifier,
            AbstractModifier = oldMerged.AbstractModifier,
            SharedModifier = oldMerged.SharedModifier,
            SharedInitializers = oldMerged.SharedInitializers,
            UnsafeModifier = oldMerged.UnsafeModifier,
            PartialModifier = oldMerged.PartialModifier,
            SealedKeyword = oldMerged.SealedKeyword,
            PartialPartLocations = updatedPartLocations.MoveToImmutable(),
            PartialPartExtents = updatedPartExtents.ToImmutable(),
            PartialTypeParameterLists = oldMerged.PartialTypeParameterLists,
            DocumentationSource = updatedDocSource
        }
        updatedMerged.WithAnnotations(oldMerged.Annotations)
        return updatedMerged
    }

    private func UpdateMergedSharedBlock(
        oldMergedShared SharedBlockSyntax?,
        parts List[(OldPart StructDeclarationSyntax, NewPart StructDeclarationSyntax)]
    ) SharedBlockSyntax? {
        if oldMergedShared == nil || oldMergedShared.InitBlocks.IsDefaultOrEmpty {
            return oldMergedShared
        }
        let initMap = Dictionary[StaticInitializerBlockSyntax, StaticInitializerBlockSyntax](
            ReferenceEqualityComparer.Instance
        )
        for (oldPart, newPart) in parts {
            let oldInits = oldPart.SharedBlock?.InitBlocks ?? ImmutableArray[StaticInitializerBlockSyntax].Empty
            let newInits = newPart.SharedBlock?.InitBlocks ?? ImmutableArray[StaticInitializerBlockSyntax].Empty
            if oldInits.Length == newInits.Length {
                for var i = 0; i < oldInits.Length; i++ {
                    initMap[oldInits[i]] = newInits[i]
                }
            }
        }
        if initMap.Count == 0 {
            return oldMergedShared
        }
        let updatedInits = ImmutableArray.CreateBuilder[StaticInitializerBlockSyntax](oldMergedShared.InitBlocks.Length)
        for block in oldMergedShared.InitBlocks {
            updatedInits.Add(if initMap.TryGetValue(block, out var replacement) { replacement } else { block })
        }
        return SharedBlockSyntax(
            oldMergedShared.SyntaxTree,
            oldMergedShared.SharedKeyword,
            oldMergedShared.OpenBraceToken,
            oldMergedShared.Fields,
            oldMergedShared.Properties,
            oldMergedShared.Events,
            oldMergedShared.Methods,
            updatedInits.MoveToImmutable(),
            oldMergedShared.CloseBraceToken
        )
    }

    private func ApplyPartialInterfaceDeclarationOverlays(
        updates Dictionary[
            InterfaceSymbol,
            List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
        ],
        syntaxMap Dictionary[SyntaxNode, SyntaxNode]
    ) {
        for kv in updates {
            let ifaceSym = kv.Key
            let parts = kv.Value
            let oldMerged = ifaceSym.Declaration
            if parts.Count == 0 {
                continue
            }
            syntaxMap[oldMerged] = BuildUpdatedPartialInterfaceDeclaration(oldMerged, parts)
        }
    }

    internal func BuildUpdatedPartialInterfaceDeclaration(
        oldMerged InterfaceDeclarationSyntax,
        parts List[(OldPart InterfaceDeclarationSyntax, NewPart InterfaceDeclarationSyntax)]
    ) InterfaceDeclarationSyntax {
        let byOldPart = Dictionary[InterfaceDeclarationSyntax, InterfaceDeclarationSyntax](
            ReferenceEqualityComparer.Instance
        )
        let byOldLoc = Dictionary[(string, int32), (NewIdLoc TextLocation, NewExtent TextLocation)]()
        for (oldPart, newPart) in parts {
            byOldPart[oldPart] = newPart
            let key = (oldPart.Identifier.Location.FileName ?? string.Empty, oldPart.Identifier.Span.Start)
            byOldLoc[key] = (newPart.Identifier.Location, newPart.Location)
        }
        var newPrimaryTree = oldMerged.SyntaxTree
        var newPrimaryIdentifier = oldMerged.Identifier
        for (oldPart, newPart) in parts {
            if object.ReferenceEquals(oldMerged.SyntaxTree, oldPart.SyntaxTree) &&
                oldMerged.Identifier.Span.Start == oldPart.Identifier.Span.Start {
                newPrimaryTree = newPart.SyntaxTree
                newPrimaryIdentifier = newPart.Identifier
                break
            }
        }
        let updatedPartLocations = ImmutableArray.CreateBuilder[TextLocation](oldMerged.PartialPartLocations.Length)
        let updatedPartExtents = ImmutableArray.CreateBuilder[TextLocation](oldMerged.PartialPartExtents.Length)
        for var i = 0; i < oldMerged.PartialPartLocations.Length; i++ {
            let loc = oldMerged.PartialPartLocations[i]
            let key = (loc.FileName ?? string.Empty, loc.Span.Start)
            if byOldLoc.TryGetValue(key, out var replacement) {
                updatedPartLocations.Add(replacement.NewIdLoc)
                if i < oldMerged.PartialPartExtents.Length {
                    updatedPartExtents.Add(replacement.NewExtent)
                }
            } else {
                updatedPartLocations.Add(loc)
                if i < oldMerged.PartialPartExtents.Length {
                    updatedPartExtents.Add(oldMerged.PartialPartExtents[i])
                }
            }
        }
        let updatedDocSource = if oldMerged.DocumentationSource is {} docSource &&
            byOldPart.TryGetValue(docSource, out var newDocSource) {
            newDocSource
        } else {
            oldMerged.DocumentationSource
        }
        let updatedMerged = InterfaceDeclarationSyntax(
            newPrimaryTree,
            oldMerged.AccessibilityModifier,
            oldMerged.TypeKeyword,
            newPrimaryIdentifier,
            oldMerged.TypeParameterList,
            oldMerged.SealedKeyword,
            oldMerged.InterfaceKeyword,
            oldMerged.OpenBraceToken,
            oldMerged.Properties,
            oldMerged.Events,
            oldMerged.Methods,
            oldMerged.CloseBraceToken
        ){
            BaseColonToken = oldMerged.BaseColonToken,
            BaseTypeClauses = oldMerged.BaseTypeClauses,
            StaticFields = oldMerged.StaticFields,
            PartialModifier = oldMerged.PartialModifier,
            PartialPartLocations = updatedPartLocations.MoveToImmutable(),
            PartialPartExtents = updatedPartExtents.ToImmutable(),
            PartialTypeParameterLists = oldMerged.PartialTypeParameterLists,
            DocumentationSource = updatedDocSource
        }
        updatedMerged.WithAnnotations(oldMerged.Annotations)
        return updatedMerged
    }

    // ---- Diagnostic relocation for declaration-level warnings (#6269) ----
    private func TryRelocateBodyOnlyDiagnostics(
        baseDiagnostics ImmutableArray[Diagnostic],
        treePairs List[TreePair],
        spanMapsByOldTree Dictionary[SyntaxTree, BodyGapSpanMap],
        out relocated ImmutableArray[Diagnostic]
    ) bool {
        if baseDiagnostics.IsDefaultOrEmpty {
            relocated = ImmutableArray[Diagnostic].Empty
            return true
        }
        let pairByOldText = Dictionary[SourceText, TreePair](ReferenceEqualityComparer.Instance)
        let pairByFileName = Dictionary[string, TreePair](StringComparer.OrdinalIgnoreCase)
        for pair in treePairs {
            pairByOldText[pair.OldTree.Text] = pair
            if !string.IsNullOrEmpty(pair.OldTree.Text.FileName) {
                pairByFileName[pair.OldTree.Text.FileName] = pair
            }
        }
        let builder = ImmutableArray.CreateBuilder[Diagnostic](baseDiagnostics.Length)
        for diagnostic in baseDiagnostics {
            let pair = FindPairForLocation(diagnostic.Location, pairByOldText, pairByFileName)
            if pair == nil {
                // Also relocate any AdditionalLocations that point into an edited tree.
                if !TryRelocateAdditionalOnly(
                    diagnostic,
                    pairByOldText,
                    pairByFileName,
                    spanMapsByOldTree,
                    out var moved
                ) {
                    relocated = ImmutableArray[Diagnostic].Empty
                    return false
                }
                builder.Add(moved!!)
                continue
            }
            if diagnostic.IsError {
                relocated = ImmutableArray[Diagnostic].Empty
                return false
            }
            let spanMap = spanMapsByOldTree[pair.OldTree]
            if !TryRelocateDiagnostic(
                diagnostic,
                pair.OldTree.Text,
                pair.NewTree.Text,
                (span TextSpan) -> if spanMap.TryMapSpan(span, out var mapped) { mapped } else { default(TextSpan?) },
                out var movedDiag
            ) {
                relocated = ImmutableArray[Diagnostic].Empty
                return false
            }
            builder.Add(movedDiag!!)
        }
        relocated = builder.MoveToImmutable()
        return true
    }

    private func TryRelocateMemberLevelDiagnostics(
        baseDiagnostics ImmutableArray[Diagnostic],
        treePairs List[TreePair],
        removedSpansByTree Dictionary[SyntaxTree, List[TextSpan]],
        anchorsByTree Dictionary[SyntaxTree, List[DeclAnchorPair]],
        addedDiagnostics ImmutableArray[Diagnostic],
        out relocated ImmutableArray[Diagnostic]
    ) bool {
        let pairByOldText = Dictionary[SourceText, TreePair](ReferenceEqualityComparer.Instance)
        let pairByFileName = Dictionary[string, TreePair](StringComparer.OrdinalIgnoreCase)
        for pair in treePairs {
            pairByOldText[pair.OldTree.Text] = pair
            if !string.IsNullOrEmpty(pair.OldTree.Text.FileName) {
                pairByFileName[pair.OldTree.Text.FileName] = pair
            }
        }
        let builder = ImmutableArray.CreateBuilder[Diagnostic](baseDiagnostics.Length + addedDiagnostics.Length)
        for diagnostic in baseDiagnostics {
            let pair = FindPairForLocation(diagnostic.Location, pairByOldText, pairByFileName)
            if pair == nil {
                builder.Add(diagnostic)
                continue
            }
            if diagnostic.IsError {
                relocated = ImmutableArray[Diagnostic].Empty
                return false
            }
            let removedSpans = removedSpansByTree[pair.OldTree]
            var inRemoved = false
            for span in removedSpans {
                if diagnostic.Location.Span.Start >= span.Start && diagnostic.Location.Span.End <= span.End {
                    inRemoved = true
                    break
                }
            }
            if inRemoved {
                continue
            }
            let anchors = anchorsByTree[pair.OldTree]
            if !TryRelocateDiagnostic(
                diagnostic,
                pair.OldTree.Text,
                pair.NewTree.Text,
                (span TextSpan) -> if TryMapSpanThroughAnchors(span, anchors, out var mapped) {
                    mapped
                } else {
                    default(TextSpan?)
                },
                out var movedDiag
            ) {
                relocated = ImmutableArray[Diagnostic].Empty
                return false
            }
            builder.Add(movedDiag!!)
        }
        for d in addedDiagnostics {
            builder.Add(d)
        }
        relocated = builder.ToImmutable()
        return true
    }

    private func TryRelocateAdditionalOnly(
        diagnostic Diagnostic,
        pairByOldText Dictionary[SourceText, TreePair],
        pairByFileName Dictionary[string, TreePair],
        spanMapsByOldTree Dictionary[SyntaxTree, BodyGapSpanMap],
        out moved Diagnostic?
    ) bool {
        moved = diagnostic
        if diagnostic.AdditionalLocations.IsDefaultOrEmpty {
            return true
        }
        var changed = false
        let additional = ImmutableArray.CreateBuilder[TextLocation](diagnostic.AdditionalLocations.Length)
        for extra in diagnostic.AdditionalLocations {
            let pair = FindPairForLocation(extra, pairByOldText, pairByFileName)
            if pair == nil {
                additional.Add(extra)
                continue
            }
            let spanMap = spanMapsByOldTree[pair.OldTree]
            if !spanMap.TryMapSpan(extra.Span, out var mappedSpan) {
                return false
            }
            additional.Add(TextLocation(pair.NewTree.Text, mappedSpan))
            changed = true
        }
        if changed {
            moved = diagnostic.WithLocations(
                diagnostic.Location,
                additional.MoveToImmutable(),
                diagnostic.Suggestions,
                diagnostic.Properties
            )
        }
        return true
    }

    internal func TryRelocateDiagnostic(
        d Diagnostic,
        oldText SourceText,
        newText SourceText,
        mapSpan(TextSpan) -> TextSpan?,
        out moved Diagnostic?
    ) bool {
        moved = d
        var changed = false
        var location = d.Location
        if MatchesText(location.Text, oldText) {
            if mapSpan(location.Span) is not{} mapped {
                return false
            }
            location = TextLocation(newText, mapped)
            changed = true
        }
        let additional = ImmutableArray.CreateBuilder[TextLocation](d.AdditionalLocations.Length)
        for extra in d.AdditionalLocations {
            if MatchesText(extra.Text, oldText) {
                if mapSpan(extra.Span) is not{} mapped {
                    return false
                }
                additional.Add(TextLocation(newText, mapped))
                changed = true
            } else {
                additional.Add(extra)
            }
        }
        var suggestions = d.Suggestions
        if MatchesText(d.Location.Text, oldText) && !d.Suggestions.IsDefaultOrEmpty {
            let builder = ImmutableArray.CreateBuilder[DiagnosticSuggestion](d.Suggestions.Length)
            for suggestion in d.Suggestions {
                let edits = ImmutableArray.CreateBuilder[TextChange](suggestion.Changes.Length)
                for edit in suggestion.Changes {
                    if mapSpan(edit.Span) is not{} mapped {
                        return false
                    }
                    edits.Add(TextChange(mapped, edit.NewText))
                }
                builder.Add(
                    DiagnosticSuggestion(
                        suggestion.Message,
                        suggestion.EquivalenceKey,
                        suggestion.Applicability,
                        edits.MoveToImmutable()
                    )
                )
            }
            suggestions = builder.MoveToImmutable()
        }
        var properties = d.Properties
        if MatchesText(d.Location.Text, oldText) && d.Properties.Count > 0 {
            var propBuilder ImmutableDictionary[string, string?].Builder? = nil
            if d.Properties.TryGetValue(DiagnosticPropertyKeys.ReceiverSpanStart, out var startText) &&
                d.Properties.TryGetValue(DiagnosticPropertyKeys.ReceiverSpanLength, out var lengthText) &&
                int32.TryParse(startText, NumberStyles.Integer, CultureInfo.InvariantCulture, out var receiverStart) &&
                int32.TryParse(
                    lengthText,
                    NumberStyles.Integer,
                    CultureInfo.InvariantCulture,
                    out var receiverLength
                ) &&
                receiverStart >= 0 &&
                receiverLength >= 0 {
                if mapSpan(TextSpan(receiverStart, receiverLength)) is not{} mappedSpan {
                    return false
                }
                if mappedSpan.Start != receiverStart || mappedSpan.Length != receiverLength {
                    propBuilder ??= d.Properties.ToBuilder()
                    propBuilder[DiagnosticPropertyKeys.ReceiverSpanStart] = mappedSpan.Start.ToString(
                        CultureInfo.InvariantCulture
                    )
                    propBuilder[DiagnosticPropertyKeys.ReceiverSpanLength] = mappedSpan.Length.ToString(
                        CultureInfo.InvariantCulture
                    )
                    changed = true
                }
            }
            if d.Properties.TryGetValue(DiagnosticPropertyKeys.LookupPosition, out var posText) &&
                int32.TryParse(posText, NumberStyles.Integer, CultureInfo.InvariantCulture, out var lookupPos) &&
                lookupPos >= 0 {
                if mapSpan(TextSpan(lookupPos, 0)) is not{} mappedSpan {
                    return false
                }
                if mappedSpan.Start != lookupPos {
                    propBuilder ??= d.Properties.ToBuilder()
                    propBuilder[DiagnosticPropertyKeys.LookupPosition] = mappedSpan.Start.ToString(
                        CultureInfo.InvariantCulture
                    )
                    changed = true
                }
            }
            if propBuilder != nil {
                properties = propBuilder.ToImmutable()
            }
        }
        if changed {
            moved = d.WithLocations(location, additional.MoveToImmutable(), suggestions, properties)
        }
        return true
    }

    private func TryMapSpanThroughAnchors(span TextSpan, anchors List[DeclAnchorPair], out mapped TextSpan) bool {
        var best DeclAnchorPair? = nil
        for anchor in anchors {
            let oldSpan = anchor.OldEffectiveSpan
            if span.Start >= oldSpan.Start && span.End <= oldSpan.End {
                if best == nil || oldSpan.Length < best.OldEffectiveSpan.Length {
                    best = anchor
                }
            }
        }
        if best == nil {
            mapped = default(TextSpan)
            return false
        }
        return best.TryMapSpan(span, out mapped)
    }

    // ---- Diff and skeleton utility helpers ----
    private func DiffFunctionDeclarations(
        oldDecls List[FunctionDeclarationSyntax],
        newDecls List[FunctionDeclarationSyntax]
    )(
        Matched List[(OldDecl FunctionDeclarationSyntax, NewDecl FunctionDeclarationSyntax)],
        Removed List[FunctionDeclarationSyntax],
        Added List[FunctionDeclarationSyntax]
    ) {
        let matched = List[(FunctionDeclarationSyntax, FunctionDeclarationSyntax)]()
        let removed = List[FunctionDeclarationSyntax]()
        let added = List[FunctionDeclarationSyntax]()
        let availableNewByKey = Dictionary[string, Queue[FunctionDeclarationSyntax]](StringComparer.Ordinal)
        for decl in newDecls {
            let key = BuildNodeSkeleton(decl)
            if !availableNewByKey.TryGetValue(key, out var queue) {
                queue = Queue[FunctionDeclarationSyntax]()
                availableNewByKey.Add(key, queue)
            }
            queue.Enqueue(decl)
        }
        let usedNew = HashSet[FunctionDeclarationSyntax](ReferenceEqualityComparer.Instance)
        for oldDecl in oldDecls {
            let key = BuildNodeSkeleton(oldDecl)
            if availableNewByKey.TryGetValue(key, out var queue) && queue.Count > 0 {
                let newDecl = queue.Dequeue()
                usedNew.Add(newDecl)
                matched.Add((oldDecl, newDecl))
            } else {
                removed.Add(oldDecl)
            }
        }
        for newDecl in newDecls {
            if !usedNew.Contains(newDecl) {
                added.Add(newDecl)
            }
        }
        return (matched, removed, added)
    }

    private func SameStructHeader(oldStruct StructDeclarationSyntax, newStruct StructDeclarationSyntax) bool {
        let oldText = oldStruct.SyntaxTree.Text
        let newText = newStruct.SyntaxTree.Text
        if oldText == nil || newText == nil {
            return false
        }
        let oldHeaderEnd = oldStruct.OpenBraceToken.Span.Start
        let newHeaderEnd = newStruct.OpenBraceToken.Span.Start
        if oldHeaderEnd < oldStruct.Span.Start || newHeaderEnd < newStruct.Span.Start {
            return false
        }
        let oldHeader = oldText.ToString(TextSpan.FromBounds(oldStruct.Span.Start, oldHeaderEnd))
        let newHeader = newText.ToString(TextSpan.FromBounds(newStruct.Span.Start, newHeaderEnd))
        return string.Equals(oldHeader, newHeader, StringComparison.Ordinal)
    }

    private func SameNodeListSkeletons[TNode SyntaxNode](
        oldNodes IReadOnlyList[TNode],
        newNodes IReadOnlyList[TNode]
    ) bool {
        if oldNodes.Count != newNodes.Count {
            return false
        }
        for var i = 0; i < oldNodes.Count; i++ {
            if !SameNodeSkeleton(oldNodes[i], newNodes[i]) {
                return false
            }
        }
        return true
    }

    private func SameOptionalNodeSkeleton(oldNode SyntaxNode?, newNode SyntaxNode?) bool {
        if oldNode == nil || newNode == nil {
            return oldNode == nil && newNode == nil
        }
        return SameNodeSkeleton(oldNode, newNode)
    }

    private func SameNodeSkeleton(oldNode SyntaxNode, newNode SyntaxNode) bool -> string.Equals(
        BuildNodeSkeleton(oldNode),
        BuildNodeSkeleton(newNode),
        StringComparison.Ordinal
    )

    private func BuildNodeSkeleton(node SyntaxNode) string {
        let text = node.SyntaxTree.Text
        if text == nil {
            return string.Empty
        }
        let bodySpans = CollectOuterBodySpansInNode(node)
        if bodySpans.Count == 0 {
            return text.ToString(node.Span)
        }
        let builder = StringBuilder()
        var position = node.Span.Start
        let end = node.Span.End
        for span in bodySpans {
            if span.Start < position || span.End > end {
                continue
            }
            builder.Append(text.ToString(TextSpan.FromBounds(position, span.Start)))
            builder.Append(MemberBodyPlaceholder)
            position = span.End
        }
        builder.Append(text.ToString(TextSpan.FromBounds(position, end)))
        return builder.ToString()
    }

    private func CollectOuterBodySpansInNode(root SyntaxNode) List[TextSpan] {
        let raw = List[TextSpan]()
        for node in root.DescendantNodesAndSelf() {
            switch node {
                case fn is FunctionDeclarationSyntax when fn.Body != nil {
                    raw.Add(fn.Body.Span)
                }
                case ctor is ConstructorDeclarationSyntax when ctor.Body != nil {
                    raw.Add(ctor.Body.Span)
                }
                case deinit is DeinitDeclarationSyntax when deinit.Body != nil {
                    raw.Add(deinit.Body.Span)
                }
                case propAccessor is PropertyAccessorSyntax when propAccessor.Body != nil {
                    raw.Add(propAccessor.Body.Span)
                }
                case eventAccessor is EventAccessorSyntax when eventAccessor.Body != nil {
                    raw.Add(eventAccessor.Body.Span)
                }
                case staticInit is StaticInitializerBlockSyntax when staticInit.Body != nil {
                    raw.Add(staticInit.Body.Span)
                }
            }
        }
        // ADR-0225 D6.6 / #6426: the open body of a prefix tree ends at the cut. Extend its span across
        // the text removed after the cut so successive cuts in one body produce identical skeletons.
        if root.SyntaxTree.Prefix is {} prefixCut {
            let removedEnd = if prefixCut.Remainder == PrefixRemainder.Nothing || !prefixCut.HasKeptText {
                root.SyntaxTree.Text.Length
            } else {
                prefixCut.KeptStart
            }
            for var i = 0; i < raw.Count; i++ {
                if raw[i].End == prefixCut.Cut && removedEnd > prefixCut.Cut {
                    raw[i] = TextSpan.FromBounds(raw[i].Start, removedEnd)
                }
            }
        }
        return MergeOuterSpans(raw)
    }

    private func MergeOuterSpans(spans List[TextSpan]) List[TextSpan] {
        if spans.Count <= 1 {
            return spans
        }
        spans.Sort((a TextSpan, b TextSpan) -> a.Start.CompareTo(b.Start))
        let outer = List[TextSpan](spans.Count)
        var lastEnd = -1
        for span in spans {
            if span.Start < lastEnd {
                continue
            }
            outer.Add(span)
            lastEnd = span.End
        }
        return outer
    }

    private func NormalizeStructIfShared(decl StructDeclarationSyntax) StructDeclarationSyntax? {
        if !decl.IsShared {
            return decl
        }
        let scratch = DiagnosticBag()
        return SharedClassNormalizer.Normalize(decl, scratch)
    }

    private func NormalizeStructForOverlay(
        baseDecl StructDeclarationSyntax,
        oldRaw StructDeclarationSyntax,
        newRaw StructDeclarationSyntax
    ) StructDeclarationSyntax? {
        let source = baseDecl.DocumentationSource ?? baseDecl
        if object.ReferenceEquals(source, baseDecl) {
            return newRaw
        }
        if !object.ReferenceEquals(source, oldRaw) {
            return nil
        }
        let scratch = DiagnosticBag()
        return SharedClassNormalizer.Normalize(newRaw, scratch)
    }

    private func BuildStructPartLookup(baseTrees ImmutableArray[SyntaxTree], baseScope BoundGlobalScope) Dictionary[
        StructDeclarationSyntax,
        StructSymbol
    ] {
        let byNode = Dictionary[StructDeclarationSyntax, StructSymbol](ReferenceEqualityComparer.Instance)
        let partialByKey = Dictionary[(string, int32), StructSymbol]()
        for structSym in baseScope.Structs {
            if structSym.Declaration is not{} decl {
                continue
            }
            byNode[decl] = structSym
            if decl.DocumentationSource is {} docSource {
                byNode[docSource] = structSym
            }
            if decl.PartialPartLocations.Length > 1 {
                for loc in decl.PartialPartLocations {
                    let key = (loc.FileName ?? string.Empty, loc.Span.Start)
                    partialByKey[key] = structSym
                }
            }
        }
        if partialByKey.Count > 0 {
            for tree in baseTrees {
                for node in tree.Root.DescendantNodes().OfType[StructDeclarationSyntax]() {
                    if node.Identifier is {} id {
                        let key = (id.Location.FileName ?? string.Empty, id.Span.Start)
                        if partialByKey.TryGetValue(key, out var sym) {
                            byNode[node] = sym
                        }
                    }
                }
            }
        }
        return byNode
    }

    private func BuildInterfacePartLookup(baseTrees ImmutableArray[SyntaxTree], baseScope BoundGlobalScope) Dictionary[
        InterfaceDeclarationSyntax,
        InterfaceSymbol
    ] {
        let byNode = Dictionary[InterfaceDeclarationSyntax, InterfaceSymbol](ReferenceEqualityComparer.Instance)
        let partialByKey = Dictionary[(string, int32), InterfaceSymbol]()
        for ifaceSym in baseScope.Interfaces {
            let decl = ifaceSym.Declaration
            byNode[decl] = ifaceSym
            if decl.DocumentationSource is {} docSource {
                byNode[docSource] = ifaceSym
            }
            if decl.PartialPartLocations.Length > 1 {
                for loc in decl.PartialPartLocations {
                    let key = (loc.FileName ?? string.Empty, loc.Span.Start)
                    partialByKey[key] = ifaceSym
                }
            }
        }
        if partialByKey.Count > 0 {
            for tree in baseTrees {
                for node in tree.Root.DescendantNodes().OfType[InterfaceDeclarationSyntax]() {
                    let key = (node.Identifier.Location.FileName ?? string.Empty, node.Identifier.Span.Start)
                    if partialByKey.TryGetValue(key, out var sym) {
                        byNode[node] = sym
                    }
                }
            }
        }
        return byNode
    }

    private func MapParameterSyntaxes(
        parameters ImmutableArray[ParameterSymbol],
        syntaxParameters SeparatedSyntaxList[ParameterSyntax],
        receiver ParameterSyntax?,
        syntaxMap Dictionary[SyntaxNode, SyntaxNode]
    ) {
        if parameters.IsDefaultOrEmpty {
            return
        }
        let seenNames = HashSet[string](StringComparer.Ordinal)
        var index = 0
        if receiver != nil {
            if receiver.Identifier is {IsMissing: false} receiverId {
                seenNames.Add(receiverId.ValueText)
            }
            if index < parameters.Length && parameters[index].DeclaringSyntax is {} oldSyntax {
                let target SyntaxNode? = if oldSyntax is SyntaxToken { receiver.Identifier } else { receiver }
                if target != nil {
                    syntaxMap[oldSyntax] = target
                }
                index++
            }
        }
        for syntaxParam in syntaxParameters {
            if syntaxParam.Identifier is not{} identifier {
                continue
            }
            let name = identifier.ValueText
            if identifier.Kind != SyntaxKind.UnderscoreKeyword && !seenNames.Add(name) {
                continue
            }
            if index < parameters.Length {
                if parameters[index].DeclaringSyntax is {} oldSyntax {
                    let target SyntaxNode = if oldSyntax is ParameterSyntax { syntaxParam } else { identifier }
                    syntaxMap[oldSyntax] = target
                }
                index++
            }
        }
    }

    private func TryMapPrimaryCtorParam(
        oldParam ParameterSyntax,
        structMap Dictionary[StructDeclarationSyntax, StructDeclarationSyntax],
        out updated ParameterSyntax
    ) bool {
        for pair in structMap {
            if pair.Key.PrimaryConstructorParameters is {} oldParams &&
                pair.Value.PrimaryConstructorParameters is {} newParams {
                for var i = 0; i < oldParams.Count && i < newParams.Count; i++ {
                    if object.ReferenceEquals(oldParams[i], oldParam) {
                        updated = newParams[i]
                        return true
                    }
                }
            }
        }
        updated = oldParam
        return false
    }

    private func TryBuildPositionalMap[TNode SyntaxNode](
        previousTree SyntaxTree,
        updatedTree SyntaxTree,
        out $map Dictionary[TNode, TNode]
    ) bool {
        let previous = previousTree
            .Root
            .DescendantNodesAndSelf()
            .OfType[TNode]()
            .OrderBy((d TNode) -> d.Span.Start)
            .ToList()
        let updated = updatedTree
            .Root
            .DescendantNodesAndSelf()
            .OfType[TNode]()
            .OrderBy((d TNode) -> d.Span.Start)
            .ToList()
        if previous.Count != updated.Count {
            $map = Dictionary[TNode, TNode]()
            return false
        }
        $map = Dictionary[TNode, TNode](previous.Count, ReferenceEqualityComparer.Instance)
        for var i = 0; i < previous.Count; i++ {
            $map[previous[i]] = updated[i]
        }
        return true
    }

    private func HasDeclarationErrorInScope(baseScope BoundGlobalScope, oldTree SyntaxTree) bool {
        let oldText = oldTree.Text
        let oldFileName = oldText?.FileName
        for diagnostic in baseScope.Diagnostics {
            if !diagnostic.IsError {
                continue
            }
            let diagText = diagnostic.Location.Text
            if object.ReferenceEquals(diagText, oldText) ||
                SourcePathIdentity.AreSame(diagText?.FileName, oldFileName) {
                return true
            }
        }
        return false
    }

    private func HasParseErrorOutsideBodies(tree SyntaxTree, bodies List[TextSpan]) bool {
        for diagnostic in tree.Diagnostics {
            if !diagnostic.IsError {
                continue
            }
            var insideBody = false
            for bodySpan in bodies {
                if diagnostic.Location.Span.Start >= bodySpan.Start && diagnostic.Location.Span.End <= bodySpan.End {
                    insideBody = true
                    break
                }
            }
            if !insideBody {
                return true
            }
        }
        return false
    }

    private func HasConditionalInclusion(tree SyntaxTree) bool {
        for node in tree.Root.DescendantNodesAndSelf() {
            if node is AnnotationSyntax annotation && ConditionalCompilationMap.IsIf(annotation) {
                return true
            }
        }
        return false
    }

    private func ContainsTopLevelStatementsOrRichAnonymous(tree SyntaxTree) bool {
        for node in tree.Root.DescendantNodes() {
            if node is GlobalStatementSyntax {
                return true
            }
            if node is AnonymousClassExpressionSyntax anonymous {
                if anonymous.HasBaseType {
                    return true
                }
                for member in anonymous.Members {
                    if member is FunctionDeclarationSyntax || member is EventDeclarationSyntax {
                        return true
                    }
                }
            }
        }
        return false
    }

    private func HasAnySuspendingFunction(baseScope BoundGlobalScope) bool {
        for fn in EnumerateAllFunctions(baseScope) {
            if fn.IsSuspending {
                return true
            }
        }
        return false
    }

    private func ContainsSuspensionSyntax(tree SyntaxTree) bool {
        for node in tree.Root.DescendantNodes() {
            if node.Kind == SyntaxKind.GoStatement ||
                node.Kind == SyntaxKind.ChannelReceiveExpression ||
                node.Kind == SyntaxKind.ChannelSendStatement ||
                node.Kind == SyntaxKind.SelectStatement ||
                node.Kind == SyntaxKind.SuspendKeyword {
                return true
            }
        }
        return false
    }

    private func ChangesAsyncIteratorYieldClassification(oldTree SyntaxTree, newTree SyntaxTree) bool {
        return HasAsyncSequenceYieldFunction(oldTree) || HasAsyncSequenceYieldFunction(newTree)
    }

    private func HasAsyncSequenceYieldFunction(tree SyntaxTree) bool {
        for node in tree.Root.DescendantNodes() {
            if node is FunctionDeclarationSyntax{Type: {IsAsyncSequence: true}, Body: {} body} &&
                ContainsYieldNode(body) {
                return true
            }
        }
        return false
    }

    private func ContainsAnonymousClassExpression(node SyntaxNode) bool {
        for child in node.DescendantNodesAndSelf() {
            if child is AnonymousClassExpressionSyntax {
                return true
            }
        }
        return false
    }

    private func ContainsYieldNode(node SyntaxNode) bool {
        for child in node.DescendantNodesAndSelf() {
            if child.Kind == SyntaxKind.YieldStatement {
                return true
            }
        }
        return false
    }

    private func GetPropertyAccessorBody(property PropertyDeclarationSyntax, isGetter bool) BlockStatementSyntax? {
        for accessor in property.Accessors {
            let matches = if isGetter { accessor.IsGetter } else { accessor.IsSetter }
            if matches {
                return accessor.Body
            }
        }
        return nil
    }

    private func GetEventAccessorBody(ev EventDeclarationSyntax, kind EventAccessorKind) BlockStatementSyntax? {
        for accessor in ev.Accessors {
            let matches = switch kind {
                case EventAccessorKind.Add: accessor.IsAdd
                case EventAccessorKind.Remove: accessor.IsRemove
                case EventAccessorKind.Raise: accessor.IsRaise
                default: false
            }
            if matches {
                return accessor.Body
            }
        }
        return nil
    }

    private func EnumerateAllFunctions($scope BoundGlobalScope) sequence[FunctionSymbol] {
        let seen = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
        for fn in $scope.Functions {
            if seen.Add(fn) {
                yield fn
            }
        }
        for s in $scope.Structs {
            if !s.Methods.IsDefaultOrEmpty {
                for m in s.Methods {
                    if seen.Add(m) {
                        yield m
                    }
                }
            }
            if !s.StaticMethods.IsDefaultOrEmpty {
                for m in s.StaticMethods {
                    if seen.Add(m) {
                        yield m
                    }
                }
            }
        }
        for i in $scope.Interfaces {
            for m in EnumerateInterfaceMethods(i) {
                if seen.Add(m) {
                    yield m
                }
            }
        }
    }

    private func EnumerateInterfaceMethods(iface InterfaceSymbol) sequence[FunctionSymbol] {
        if !iface.Methods.IsDefaultOrEmpty {
            for m in iface.Methods {
                if m != nil {
                    yield m
                }
            }
        }
        if !iface.StaticMethods.IsDefaultOrEmpty {
            for m in iface.StaticMethods {
                if m != nil {
                    yield m
                }
            }
        }
        if !iface.PrivateMethods.IsDefaultOrEmpty {
            for m in iface.PrivateMethods {
                if m != nil {
                    yield m
                }
            }
        }
        if !iface.StaticPrivateMethods.IsDefaultOrEmpty {
            for m in iface.StaticPrivateMethods {
                if m != nil {
                    yield m
                }
            }
        }
    }

    private func EnumerateStructProperties(s StructSymbol) sequence[PropertySymbol] {
        if !s.Properties.IsDefaultOrEmpty {
            for p in s.Properties {
                yield p
            }
        }
        if !s.StaticProperties.IsDefaultOrEmpty {
            for p in s.StaticProperties {
                yield p
            }
        }
    }

    private func EnumerateStructEvents(s StructSymbol) sequence[EventSymbol] {
        if !s.Events.IsDefaultOrEmpty {
            for e in s.Events {
                yield e
            }
        }
        if !s.StaticEvents.IsDefaultOrEmpty {
            for e in s.StaticEvents {
                yield e
            }
        }
    }

    private func FindPairForLocation(
        location TextLocation,
        pairByOldText Dictionary[SourceText, TreePair],
        pairByFileName Dictionary[string, TreePair]
    ) TreePair? {
        if location.Text is {} text {
            if pairByOldText.TryGetValue(text, out var byText) {
                return byText
            }
            if !string.IsNullOrEmpty(text.FileName) && pairByFileName.TryGetValue(text.FileName, out var byFile) {
                return byFile
            }
        }
        return nil
    }

    private func MatchesText(locationText SourceText?, targetText SourceText) bool ->
    object.ReferenceEquals(locationText, targetText) ||
        SourcePathIdentity.AreSame(locationText?.FileName, targetText.FileName)

    private func Miss(
        reason IncrementalReuseMissReason,
        detail string?,
        changedTreeCount int32
    ) IncrementalForkPlan -> IncrementalForkPlan(
        IncrementalReuseReport(
            IncrementalReuseKind.FullRebind,
            reason,
            detail,
            changedTreeCount,
            changedMemberCount: 0,
            dependentBodyCount: 0
        )
    )

    private class TreePair {
        init(
            oldTree SyntaxTree,
            newTree SyntaxTree,
            oldBodies List[TextSpan],
            newBodies List[TextSpan],
            isBodyOnly bool
        ) {
            OldTree = oldTree
            NewTree = newTree
            OldBodies = oldBodies
            NewBodies = newBodies
            IsBodyOnly = isBodyOnly
        }

        prop OldTree SyntaxTree {
            get;
        }

        prop NewTree SyntaxTree {
            get;
        }

        prop OldBodies List[TextSpan] {
            get;
        }

        prop NewBodies List[TextSpan] {
            get;
        }

        prop IsBodyOnly bool {
            get;
        }
    }

    private class BodyGapSpanMap {
        private let oldBodies List[TextSpan]
        private let newBodies List[TextSpan]

        init(oldBodies List[TextSpan], newBodies List[TextSpan]) {
            this.oldBodies = oldBodies
            this.newBodies = newBodies
        }

        func TryMapSpan(span TextSpan, out mapped TextSpan) bool {
            var delta = 0
            for var i = 0; i < oldBodies.Count && i < newBodies.Count; i++ {
                let oldBody = oldBodies[i]
                let newBody = newBodies[i]
                if span.End <= oldBody.Start {
                    break
                }
                if span.Start >= oldBody.End {
                    delta += newBody.Length - oldBody.Length
                    continue
                }
                // Diagnostic overlaps an edited body span.
                mapped = default(TextSpan)
                return false
            }
            mapped = TextSpan(span.Start + delta, span.Length)
            return true
        }
    }

    private class DeclAnchorPair {
        private let oldBodies List[TextSpan]
        private let newBodies List[TextSpan]
        private let headerOnly bool

        init(oldNode SyntaxNode, newNode SyntaxNode, headerOnly bool = false) {
            OldNode = oldNode
            NewNode = newNode
            this.headerOnly = headerOnly
            if headerOnly && oldNode is StructDeclarationSyntax oldS && newNode is StructDeclarationSyntax newS {
                OldEffectiveSpan = TextSpan.FromBounds(oldS.Span.Start, oldS.OpenBraceToken.Span.Start)
                NewEffectiveSpan = TextSpan.FromBounds(newS.Span.Start, newS.OpenBraceToken.Span.Start)
                oldBodies = List[TextSpan]()
                newBodies = List[TextSpan]()
            } else {
                OldEffectiveSpan = oldNode.Span
                NewEffectiveSpan = newNode.Span
                oldBodies = IncrementalForkPlanner.CollectOuterBodySpansInNode(oldNode)
                newBodies = IncrementalForkPlanner.CollectOuterBodySpansInNode(newNode)
            }
        }

        prop OldNode SyntaxNode {
            get;
        }

        prop NewNode SyntaxNode {
            get;
        }

        prop OldEffectiveSpan TextSpan {
            get;
        }

        prop NewEffectiveSpan TextSpan {
            get;
        }

        func TryMapSpan(span TextSpan, out mapped TextSpan) bool {
            if span.Start < OldEffectiveSpan.Start || span.End > OldEffectiveSpan.End {
                mapped = default(TextSpan)
                return false
            }
            let baseOffset = NewEffectiveSpan.Start - OldEffectiveSpan.Start
            if headerOnly || oldBodies.Count == 0 {
                mapped = TextSpan(span.Start + baseOffset, span.Length)
                return true
            }
            if oldBodies.Count != newBodies.Count {
                mapped = default(TextSpan)
                return false
            }
            var delta = baseOffset
            for var i = 0; i < oldBodies.Count; i++ {
                let oldBody = oldBodies[i]
                let newBody = newBodies[i]
                if span.End <= oldBody.Start {
                    break
                }
                if span.Start >= oldBody.End {
                    delta += newBody.Length - oldBody.Length
                    continue
                }
                mapped = default(TextSpan)
                return false
            }
            mapped = TextSpan(span.Start + delta, span.Length)
            return true
        }
    }

    private class TreeMethodOrder {
        init(
            newTree SyntaxTree,
            allNewDecls List[FunctionDeclarationSyntax],
            addedDecls List[FunctionDeclarationSyntax]
        ) {
            NewTree = newTree
            AllNewDecls = allNewDecls
            AddedDecls = addedDecls
        }

        prop NewTree SyntaxTree {
            get;
        }

        prop AllNewDecls List[FunctionDeclarationSyntax] {
            get;
        }

        prop AddedDecls List[FunctionDeclarationSyntax] {
            get;
        }
    }

    private class PendingStructMethodEdits {
        let RemovedInstanceSymbols HashSet[FunctionSymbol] = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)

        let RemovedStaticSymbols HashSet[FunctionSymbol] = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)

        let AddedInstanceByTree Dictionary[SyntaxTree, TreeMethodOrder] = Dictionary[SyntaxTree, TreeMethodOrder](
            ReferenceEqualityComparer.Instance
        )

        let AddedStaticByTree Dictionary[SyntaxTree, TreeMethodOrder] = Dictionary[SyntaxTree, TreeMethodOrder](
            ReferenceEqualityComparer.Instance
        )
    }

    private class PendingTopLevelFunctionEdit {
        init(
            oldTree SyntaxTree,
            newTree SyntaxTree,
            $package PackageSymbol,
            removedFunctions List[FunctionSymbol],
            addedDeclarations List[FunctionDeclarationSyntax],
            allNewDeclarations List[FunctionDeclarationSyntax]
        ) {
            OldTree = oldTree
            NewTree = newTree
            Package = $package
            RemovedFunctions = removedFunctions
            AddedDeclarations = addedDeclarations
            AllNewDeclarations = allNewDeclarations
        }

        prop OldTree SyntaxTree {
            get;
        }

        prop NewTree SyntaxTree {
            get;
        }

        prop Package PackageSymbol {
            get;
        }

        prop RemovedFunctions List[FunctionSymbol] {
            get;
        }

        prop AddedDeclarations List[FunctionDeclarationSyntax] {
            get;
        }

        prop AllNewDeclarations List[FunctionDeclarationSyntax] {
            get;
        }
    }
}
