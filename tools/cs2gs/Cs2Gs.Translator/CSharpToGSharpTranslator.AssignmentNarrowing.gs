// <copyright file="CSharpToGSharpTranslator.AssignmentNarrowing.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import CompilationMeasurements = GSharp.Core.CodeAnalysis.Compilation.CompilationMeasurements
import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System.Collections.Generic
import System.Linq

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor : CSharpSyntaxVisitor[GMember] {
        private var assignmentNarrowingQueries Dictionary[
            (ExpressionSyntax, SyntaxNode, ISymbol, SyntaxNode, bool, ContinueStatementSyntax?),
            bool
        ]?

        // Issue #5936: gsc records assignment postconditions, not Roslyn's nullable flow state or declaration initializers.
        private func IsGSharpAssignmentNarrowedLocal(
            expression ExpressionSyntax,
            effectiveTarget SyntaxNode,
            symbol ISymbol?,
            $scope SyntaxNode,
            requireRuntimeNonNullProof bool
        ) bool {
            let type = this.GetDeclaredValueType(expression)
            if symbol == nil || !IsDirectVariableAssignmentTarget(symbol) {
                return false
            }
            if type == nil {
                return false
            }
            if type.IsReferenceType != true ||
                (
                    !NullabilityImportAdapter.IsDeclaredNullable(type) &&
                        !this.IsTranslatorWidenedDeclaration(symbol) &&
                        !(symbol is ILocalSymbol local && this.InferredDisabledLocalStorageIsNullable(local))
                ) {
                return false
            }
            // Share completed queries only within one analysis pass. Emission state can change before the next pass.
            let rootQuery = this.assignmentNarrowingQueries == nil
            let queries = this.assignmentNarrowingQueries ??
                Dictionary[(ExpressionSyntax, SyntaxNode, ISymbol, SyntaxNode, bool, ContinueStatementSyntax?), bool]()
            this.assignmentNarrowingQueries = queries
            let key = (
                expression,
                effectiveTarget,
                symbol,
                $scope,
                requireRuntimeNonNullProof,
                this.incrementorContinue
            )
            try {
                if queries.TryGetValue(key, out var cached) {
                    return cached
                }
                let result = this.ComputeGSharpAssignmentNarrowedLocal(
                    expression,
                    effectiveTarget,
                    symbol,
                    $scope,
                    requireRuntimeNonNullProof
                )
                queries[key] = result
                return result
            } finally {
                if rootQuery {
                    this.assignmentNarrowingQueries = nil
                }
            }
        }

        private func IsDirectVariableAssignmentTarget(symbol ISymbol?) bool ->
        symbol is ILocalSymbol{RefKind: RefKind.None} or IParameterSymbol{RefKind: RefKind.None}

        private func ComputeGSharpAssignmentNarrowedLocal(
            expression ExpressionSyntax,
            effectiveTarget SyntaxNode,
            symbol ISymbol,
            $scope SyntaxNode,
            requireRuntimeNonNullProof bool
        ) bool {
            let writeIndex = this.GetScopeWriteIndex($scope)
            let gotoIndex = this.GetScopeGotoIndex($scope)
            let includeContinueGuards = effectiveTarget is ContinueStatementSyntax || this.incrementorContinue != nil
            if !TryGetNextAssignmentNarrowingSourceStart(
                0,
                symbol,
                writeIndex,
                gotoIndex,
                includeContinueGuards,
                out var earliestSourceStart
            ) {
                return false
            }
            let proof = this.GetGSharpAssignmentPrefixProof(
                expression,
                effectiveTarget,
                symbol,
                $scope,
                nil,
                requireRuntimeNonNullProof,
                writeIndex,
                gotoIndex,
                earliestSourceStart
            )
            return proof != nil &&
                this.AssignmentNarrowingSurvivesToRead(symbol, proof, expression, effectiveTarget, $scope)
        }

        private func FindFirstNodeStartAtOrAfter(
            nodes IReadOnlyList[SyntaxNode],
            minPosition int32,
            out start int32
        ) bool {
            if nodes.Count == 0 {
                start = 0
                return false
            }
            if minPosition <= nodes[0].SpanStart {
                CompilationMeasurements.Count("translation.assignment_narrowing_source_probes")
                start = nodes[0].SpanStart
                return true
            }
            var low = 0
            var high = nodes.Count
            while low < high {
                CompilationMeasurements.Count("translation.assignment_narrowing_source_probes")
                let mid = low + (high - low) / 2
                if nodes[mid].SpanStart < minPosition {
                    low = mid + 1
                } else {
                    high = mid
                }
            }
            if low < nodes.Count {
                CompilationMeasurements.Count("translation.assignment_narrowing_source_probes")
                start = nodes[low].SpanStart
                return true
            }
            start = 0
            return false
        }

        private func TryGetNextAssignmentNarrowingSourceStart(
            minPosition int32,
            symbol ISymbol,
            writeIndex ScopeWriteIndex,
            gotoIndex ScopeGotoIndex,
            includeContinueGuards bool,
            out nextStart int32
        ) bool {
            nextStart = int32.MaxValue
            var found = false
            if FindFirstNodeStartAtOrAfter(writeIndex.AssignmentsFor(symbol), minPosition, out var assignmentStart) {
                nextStart = System.Math.Min(nextStart, assignmentStart)
                found = true
            }
            if FindFirstNodeStartAtOrAfter(gotoIndex.ExitingNullGuardsFor(symbol), minPosition, out var guardStart) {
                nextStart = System.Math.Min(nextStart, guardStart)
                found = true
            }
            if includeContinueGuards {
                if FindFirstNodeStartAtOrAfter(gotoIndex.BinaryTestsFor(symbol), minPosition, out var binaryStart) {
                    nextStart = System.Math.Min(nextStart, binaryStart)
                    found = true
                }
                if FindFirstNodeStartAtOrAfter(gotoIndex.PatternsFor(symbol), minPosition, out var patternStart) {
                    nextStart = System.Math.Min(nextStart, patternStart)
                    found = true
                }
            }
            return found
        }

        private func FindFirstStatementIndexAtOrAfter(
            statements Microsoft.CodeAnalysis.SyntaxList[StatementSyntax],
            position int32,
            startIndex int32 = 0
        ) int32 {
            var low = startIndex
            var high = statements.Count
            while low < high {
                let mid = low + (high - low) / 2
                if statements[mid].Span.End <= position {
                    low = mid + 1
                } else {
                    high = mid
                }
            }
            return low
        }

        private func AdvanceAssignmentNarrowingStatementList(
            statements Microsoft.CodeAnalysis.SyntaxList[StatementSyntax],
            stopStart int32,
            symbol ISymbol,
            expression ExpressionSyntax,
            $scope SyntaxNode,
            inherited SyntaxNode?,
            requireRuntimeNonNullProof bool,
            writeIndex ScopeWriteIndex?,
            gotoIndex ScopeGotoIndex?,
            includeContinueGuards bool
        ) SyntaxNode? {
            var proof = inherited
            var i = 0
            while i < statements.Count {
                if proof == nil && writeIndex != nil && gotoIndex != nil {
                    let minPosition = statements[i].SpanStart
                    if !TryGetNextAssignmentNarrowingSourceStart(
                        minPosition,
                        symbol,
                        writeIndex,
                        gotoIndex,
                        includeContinueGuards,
                        out var nextSourceStart
                    ) ||
                        nextSourceStart >= stopStart {
                        break
                    }
                    i = FindFirstStatementIndexAtOrAfter(statements, nextSourceStart, i)
                    if i >= statements.Count {
                        break
                    }
                }
                let statement = statements[i]
                if statement.SpanStart >= stopStart {
                    break
                }
                proof = this.GetGSharpAssignmentNarrowingProof(
                    statement,
                    symbol,
                    expression,
                    $scope,
                    proof,
                    requireRuntimeNonNullProof
                )
                i++
            }
            return proof
        }

        private func GetGSharpAssignmentPrefixProof(
            expression ExpressionSyntax,
            effectiveTarget SyntaxNode,
            symbol ISymbol,
            $scope SyntaxNode,
            inherited SyntaxNode?,
            requireRuntimeNonNullProof bool,
            writeIndex ScopeWriteIndex? = nil,
            gotoIndex ScopeGotoIndex? = nil,
            earliestSourceStart int32 = 0
        ) SyntaxNode? {
            var proof = inherited
            let includeContinueGuards = effectiveTarget is ContinueStatementSyntax || this.incrementorContinue != nil
            let steps = this.GetStatementSteps(effectiveTarget, $scope)
            if $scope is StatementSyntax root && root is not BlockSyntax {
                steps.Insert(0, ($scope, root))
            }
            for step in steps {
                if proof != nil ||
                    writeIndex == nil ||
                    gotoIndex == nil ||
                    step.Statement.SpanStart > earliestSourceStart {
                    switch step.Owner {
                        case block is BlockSyntax {
                            proof = this.AdvanceAssignmentNarrowingStatementList(
                                block.Statements,
                                step.Statement.SpanStart,
                                symbol,
                                expression,
                                $scope,
                                proof,
                                requireRuntimeNonNullProof,
                                writeIndex,
                                gotoIndex,
                                includeContinueGuards
                            )
                        }
                        case section is SwitchSectionSyntax {
                            proof = this.AdvanceAssignmentNarrowingStatementList(
                                section.Statements,
                                step.Statement.SpanStart,
                                symbol,
                                expression,
                                $scope,
                                proof,
                                requireRuntimeNonNullProof,
                                writeIndex,
                                gotoIndex,
                                includeContinueGuards
                            )
                        }
                        case unit is CompilationUnitSyntax {
                            var nextSourceStart int32 = earliestSourceStart
                            var hasNextSource = writeIndex != nil && gotoIndex != nil
                            for global in unit.Members.OfType[GlobalStatementSyntax]() {
                                let statement = global.Statement
                                if statement.SpanStart >= step.Statement.SpanStart {
                                    break
                                }
                                if proof == nil && writeIndex != nil && gotoIndex != nil {
                                    if hasNextSource && statement.Span.End <= nextSourceStart {
                                        continue
                                    }
                                    if !TryGetNextAssignmentNarrowingSourceStart(
                                        statement.SpanStart,
                                        symbol,
                                        writeIndex,
                                        gotoIndex,
                                        includeContinueGuards,
                                        out nextSourceStart
                                    ) ||
                                        nextSourceStart >= step.Statement.SpanStart {
                                        break
                                    }
                                    hasNextSource = true
                                    if statement.Span.End <= nextSourceStart {
                                        continue
                                    }
                                }
                                proof = this.GetGSharpAssignmentNarrowingProof(
                                    statement,
                                    symbol,
                                    expression,
                                    $scope,
                                    proof,
                                    requireRuntimeNonNullProof
                                )
                            }
                        }
                    }
                }
                var transferredLoopBody = false
                let nativePost = step.Statement is ForStatementSyntax nativeLoop &&
                    nativeLoop.Incrementors.Any(
                        (incrementor ExpressionSyntax) -> incrementor.Span.Contains(effectiveTarget.Span)
                    ) &&
                    !this.ForRequiresWhileLowering(nativeLoop)
                for child in step.Statement.ChildNodes() {
                    if child.SpanStart >= effectiveTarget.SpanStart {
                        break
                    }
                    if child is not ExpressionSyntax && child is not VariableDeclarationSyntax {
                        continue
                    }
                    // Native for-post binding precedes the body and does not inherit condition-exit assignment facts.
                    if nativePost && child is ExpressionSyntax condition && this.IsStatementCondition(condition) {
                        if this.AssignmentRegionInvalidatesNarrowing(
                            symbol,
                            condition,
                            condition.SpanStart,
                            condition.Span.End
                        ) {
                            proof = nil
                        }
                        continue
                    }
                    // Incrementors precede the body in source, but run only after an iteration.
                    if !nativePost &&
                        step.Statement is ForStatementSyntax forLoop &&
                        child is ExpressionSyntax clause &&
                        forLoop.Incrementors.Contains(clause) {
                        if !forLoop.Incrementors.Any(
                            (incrementor ExpressionSyntax) -> incrementor.Span.Contains(effectiveTarget.Span)
                        ) {
                            continue
                        }
                        if !transferredLoopBody {
                            let bodyEntry = proof
                            proof = if object.ReferenceEquals(this.incrementorLoop, forLoop) &&
                                this.incrementorContinue is {} continuation {
                                this.GetGSharpAssignmentPrefixProof(
                                    expression,
                                    continuation,
                                    symbol,
                                    forLoop.Statement,
                                    proof,
                                    requireRuntimeNonNullProof
                                )
                            } else {
                                this.GetGSharpAssignmentNarrowingProof(
                                    forLoop.Statement,
                                    symbol,
                                    expression,
                                    $scope,
                                    proof,
                                    requireRuntimeNonNullProof
                                )
                            }
                            if proof != nil && this.ForUsesSharedContinueIncrementors(forLoop) {
                                for continuation in forLoop
                                    .Statement
                                    .DescendantNodesAndSelf((node SyntaxNode) -> !IsOwnLoopContinueBoundary(node))
                                    .OfType[ContinueStatementSyntax]() {
                                    if this.GetGSharpContinueExitAssignmentProof(
                                        expression,
                                        continuation,
                                        symbol,
                                        forLoop.Statement,
                                        bodyEntry,
                                        requireRuntimeNonNullProof
                                    ) == nil {
                                        proof = nil
                                        break
                                    }
                                }
                            }
                            transferredLoopBody = true
                        }
                    }
                    if child.Span.End <= effectiveTarget.SpanStart {
                        proof = this.GetGSharpAssignmentNarrowingProof(
                            child,
                            symbol,
                            expression,
                            $scope,
                            proof,
                            requireRuntimeNonNullProof
                        )
                        if effectiveTarget is ContinueStatementSyntax &&
                            step.Statement is IfStatementSyntax conditional &&
                            child is ExpressionSyntax condition &&
                            object.ReferenceEquals(conditional.Condition, condition) &&
                            (
                                (
                                    conditional.Statement.Span.Contains(effectiveTarget.Span) &&
                                        this.IsNonNullCheckOf(condition, symbol)
                                ) ||
                                    (
                                        conditional.Else?.Statement.Span.Contains(effectiveTarget.Span) == true &&
                                            this.IsNullCheckOf(condition, symbol)
                                    )
                            ) {
                            proof = condition
                        }
                    } else {
                        proof = this.GetGSharpInitializerMutationProof(
                            child,
                            symbol,
                            expression,
                            $scope,
                            proof,
                            requireRuntimeNonNullProof,
                            before: effectiveTarget
                        )
                    }
                }
            }
            if steps.Count == 0 {
                var body SyntaxNode = effectiveTarget
                while body.Parent is {} parent {
                    if parent is ArrowExpressionClauseSyntax ||
                        (parent is LambdaExpressionSyntax lambda && object.ReferenceEquals(lambda.Body, body)) {
                        if this.ExpressionHasCoalescingAssignment(body) {
                            proof = this.GetGSharpInitializerMutationProof(
                                body,
                                symbol,
                                expression,
                                $scope,
                                proof,
                                requireRuntimeNonNullProof,
                                before: effectiveTarget
                            )
                        }
                        break
                    }
                    if object.ReferenceEquals(body, $scope) ||
                        this.IsClosureBoundary(parent) ||
                        parent is StatementSyntax or
                        BaseMethodDeclarationSyntax or
                        AccessorDeclarationSyntax {
                        break
                    }
                    body = parent
                }
            }
            return proof
        }

        private func GetGSharpContinueExitAssignmentProof(
            expression ExpressionSyntax,
            continuation ContinueStatementSyntax,
            symbol ISymbol,
            body StatementSyntax,
            inherited SyntaxNode?,
            requireRuntimeNonNullProof bool
        ) SyntaxNode? {
            var proof = this.GetGSharpAssignmentPrefixProof(
                expression,
                continuation,
                symbol,
                body,
                inherited,
                requireRuntimeNonNullProof
            )
            let closureAssigned = this.IsClosureAssignedVariable(symbol)
            let byReference = this.IsByReferenceVariable(symbol)
            // Continued paths reach shared incrementors only after their inner-to-outer scope exits.
            for ancestor in continuation.AncestorsAndSelf() {
                let cleanups IEnumerable[SyntaxNode] = if ancestor is BlockSyntax block {
                    block.Statements.Cast[SyntaxNode]()
                } else {
                    []SyntaxNode{ancestor}
                }
                if cleanups.Any(
                    (node SyntaxNode) -> node.SpanStart < continuation.SpanStart &&
                        this.CleanupCompletesAfterProof(
                            node,
                            continuation,
                            continuation,
                            readPosition: body.Span.End
                        ) &&
                        this.ExecutionEffectInvalidatesAssignmentNarrowing(node, closureAssigned, byReference)
                ) ||
                    (
                        ancestor is LockStatementSyntax &&
                            this.ExecutionEffectInvalidatesAssignmentNarrowing(ancestor, closureAssigned, byReference)
                    ) {
                    proof = nil
                }
                if ancestor is TryStatementSyntax guarded && guarded.Finally is {} finalization {
                    proof = this.GetGSharpAssignmentNarrowingProof(
                        finalization.Block,
                        symbol,
                        expression,
                        body,
                        proof,
                        requireRuntimeNonNullProof
                    )
                }
                if object.ReferenceEquals(ancestor, body) {
                    break
                }
            }
            return proof
        }

        private func GetGSharpAssignmentNarrowingProof(
            statement SyntaxNode,
            symbol ISymbol,
            use ExpressionSyntax,
            $scope SyntaxNode,
            inherited SyntaxNode?,
            requireRuntimeNonNullProof bool,
            outConditionNonNullOnTrue bool? = nil
        ) SyntaxNode? {
            CompilationMeasurements.Count("translation.assignment_narrowing_statement_visits")
            if statement is LocalFunctionStatementSyntax || this.IsDroppedStatementOrLoopClause(statement) {
                return inherited
            }
            let declaration VariableDeclarationSyntax? = switch statement {
                case local is LocalDeclarationStatementSyntax: local.Declaration
                case variables is VariableDeclarationSyntax: variables
                default: default(VariableDeclarationSyntax?)
            }
            if declaration != nil {
                var proof = inherited
                for variable in declaration.Variables {
                    if variable.Initializer is not{} initializer {
                        continue
                    }
                    // gsc collects initializer mutations only when the expression contains a coalescing assignment.
                    if this.ExpressionHasCoalescingAssignment(initializer.Value) {
                        proof = this.GetGSharpInitializerMutationProof(
                            initializer.Value,
                            symbol,
                            use,
                            $scope,
                            proof,
                            requireRuntimeNonNullProof
                        )
                    } else if proof != nil &&
                        !this.AssignmentNarrowingSurvivesToRead(
                            symbol,
                            proof,
                            use,
                            use,
                            initializer,
                            readPosition: initializer.Span.End
                        ) {
                        proof = nil
                    }
                    if proof != nil &&
                        !this.ExpressionHasCoalescingAssignment(initializer.Value) &&
                        this.AssignmentRegionInvalidatesNarrowing(
                            symbol,
                            initializer,
                            initializer.SpanStart,
                            initializer.Span.End
                        ) {
                        proof = nil
                    }
                }
                return proof
            }
            if statement is LabeledStatementSyntax labeled {
                let incoming = if inherited != nil &&
                    this.AssignmentNarrowingSurvivesToRead(symbol, inherited, use, labeled, $scope) {
                    inherited
                } else {
                    default(SyntaxNode?)
                }
                return this.GetGSharpAssignmentNarrowingProof(
                    labeled.Statement,
                    symbol,
                    use,
                    $scope,
                    incoming,
                    requireRuntimeNonNullProof
                )
            }
            if statement is BlockSyntax block {
                var proof = inherited
                for child in block.Statements {
                    proof = this.GetGSharpAssignmentNarrowingProof(
                        child,
                        symbol,
                        use,
                        $scope,
                        proof,
                        requireRuntimeNonNullProof
                    )
                }
                return if proof != nil &&
                    this.AssignmentNarrowingSurvivesToRead(
                        symbol,
                        proof,
                        use,
                        use,
                        block,
                        readPosition: System.Math.Max(use.SpanStart, block.Span.End)
                    ) {
                    proof
                } else {
                    default(SyntaxNode?)
                }
            }
            if statement is IfStatementSyntax conditional {
                let entry = this.GetGSharpInitializerMutationProof(
                    conditional.Condition,
                    symbol,
                    use,
                    $scope,
                    inherited,
                    requireRuntimeNonNullProof
                )
                let thenProof = this.GetGSharpAssignmentNarrowingProof(
                    conditional.Statement,
                    symbol,
                    use,
                    $scope,
                    if outConditionNonNullOnTrue == true || this.IsNonNullCheckOf(conditional.Condition, symbol) {
                        conditional.Condition
                    } else {
                        entry
                    },
                    requireRuntimeNonNullProof
                )
                let elseEntry = if outConditionNonNullOnTrue == false ||
                    this.IsNullCheckOf(conditional.Condition, symbol) {
                    cast[SyntaxNode](conditional.Condition)
                } else {
                    entry
                }
                let elseProof = if conditional.Else == nil {
                    elseEntry
                } else {
                    this.GetGSharpAssignmentNarrowingProof(
                        conditional.Else!!.Statement,
                        symbol,
                        use,
                        $scope,
                        elseEntry,
                        requireRuntimeNonNullProof
                    )
                }
                let thenExits = AlwaysExitsViaReturnOrThrow(conditional.Statement)
                let elseExits = conditional.Else != nil && AlwaysExitsViaReturnOrThrow(conditional.Else!!.Statement)
                return if (thenProof != nil || thenExits) &&
                    (elseProof != nil || elseExits) &&
                    (thenProof == nil || !this.JumpBypassesAssignmentNarrowing(symbol, thenProof, use, $scope)) &&
                    (elseProof == nil || !this.JumpBypassesAssignmentNarrowing(symbol, elseProof, use, $scope)) &&
                    !(thenExits && elseExits) {
                    cast[SyntaxNode](conditional)
                } else {
                    default(SyntaxNode?)
                }
            }
            let expression ExpressionSyntax? = switch statement {
                case expressionStatement is ExpressionStatementSyntax: expressionStatement.Expression
                case value is ExpressionSyntax: value
                default: default(ExpressionSyntax?)
            }
            if expression != nil &&
                (this.ExpressionHasCoalescingAssignment(expression) || this.IsStatementCondition(expression)) {
                return this.GetGSharpInitializerMutationProof(
                    expression,
                    symbol,
                    use,
                    $scope,
                    inherited,
                    requireRuntimeNonNullProof
                )
            }
            return this.GetGSharpAssignmentStoreProof(
                statement,
                symbol,
                use,
                $scope,
                inherited,
                requireRuntimeNonNullProof
            )
        }

        private func ExpressionHasCoalescingAssignment(expression SyntaxNode) bool ->
        expression
            .DescendantNodesAndSelf((node SyntaxNode) -> !this.IsClosureBoundary(node))
            .Any((node SyntaxNode) -> node.IsKind(SyntaxKind.CoalesceAssignmentExpression))

        private func IsStatementCondition(expression ExpressionSyntax) bool -> switch expression.Parent {
            case conditional is IfStatementSyntax: object.ReferenceEquals(conditional.Condition, expression)
            case loop is WhileStatementSyntax: object.ReferenceEquals(loop.Condition, expression)
            case loop is DoStatementSyntax: object.ReferenceEquals(loop.Condition, expression)
            case loop is ForStatementSyntax: object.ReferenceEquals(loop.Condition, expression)
            default: false
        }

        private func GetGSharpAssignmentStoreProof(
            statement SyntaxNode,
            symbol ISymbol,
            use ExpressionSyntax,
            $scope SyntaxNode,
            inherited SyntaxNode?,
            requireRuntimeNonNullProof bool
        ) SyntaxNode? {
            let assignment = switch statement {
                case expressionStatement is ExpressionStatementSyntax: expressionStatement.Expression as AssignmentExpressionSyntax
                case assigned is AssignmentExpressionSyntax: assigned
                default: default(AssignmentExpressionSyntax?)
            }
            if assignment != nil {
                if this.BindsTo(assignment.Left, symbol) {
                    if !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                        !assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression) {
                        // Compound stores use the narrowed read type, except delegate combination's nullable storage.
                        return if !requireRuntimeNonNullProof &&
                            this.AssignmentStoreUsesNarrowedReadType(assignment) &&
                            this.AssignmentNarrowingReachesEntry(symbol, inherited, assignment.Left, $scope) {
                            cast[SyntaxNode](statement)
                        } else {
                            default(SyntaxNode?)
                        }
                    }
                    if assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression) &&
                        inherited != nil &&
                        this.AssignmentNarrowingSurvivesToRead(
                            symbol,
                            inherited,
                            assignment.Left,
                            assignment.Left,
                            $scope
                        ) &&
                        !this.AssignmentRegionInvalidatesNarrowing(
                            symbol,
                            assignment.Right,
                            assignment.Right.SpanStart,
                            assignment.Right.Span.End
                        ) {
                        return statement
                    }
                    let coalescing = assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression)
                    let staticProof = if coalescing {
                        this.CoalesceAssignmentResultIsStaticallyNonNull(assignment)
                    } else {
                        !this.AssignmentHasNullableTargetTypedRhs(assignment) &&
                            this.GSharpAssignmentRhsProvesNonNull(assignment.Right, allowPlatform: true)
                    }
                    let value ExpressionSyntax = if coalescing { assignment } else { assignment.Right }
                    return if staticProof &&
                        (!requireRuntimeNonNullProof || this.GSharpValueHasRuntimeNonNullProof(value)) {
                        cast[SyntaxNode](statement)
                    } else {
                        default(SyntaxNode?)
                    }
                }
                if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
                    Unparenthesize(assignment.Right) is AssignmentExpressionSyntax nested {
                    let entry = if inherited != nil &&
                        !this.AssignmentRegionInvalidatesNarrowing(
                            symbol,
                            assignment.Left,
                            assignment.Left.SpanStart,
                            assignment.Left.Span.End
                        ) {
                        inherited
                    } else {
                        default(SyntaxNode?)
                    }
                    let proof = this.GetGSharpAssignmentNarrowingProof(
                        nested,
                        symbol,
                        use,
                        $scope,
                        entry,
                        requireRuntimeNonNullProof
                    )
                    return if proof != nil &&
                        this.AssignmentNarrowingSurvivesToRead(
                            symbol,
                            proof,
                            use,
                            use,
                            statement,
                            readPosition: System.Math.Max(use.SpanStart, statement.Span.End)
                        ) {
                        cast[SyntaxNode](statement)
                    } else {
                        default(SyntaxNode?)
                    }
                }
            }
            // Reuse guard invalidation for writes, escaped closures, by-reference storage and enclosing filters.
            return if inherited != nil &&
                !this.AssignmentRegionInvalidatesNarrowing(
                    symbol,
                    statement,
                    statement.SpanStart,
                    statement.Span.End
                ) &&
                this.AssignmentNarrowingSurvivesToRead(
                    symbol,
                    inherited,
                    use,
                    use,
                    statement,
                    readPosition: System.Math.Max(use.SpanStart, statement.Span.End)
                ) {
                inherited
            } else {
                default(SyntaxNode?)
            }
        }

        private func AssignmentNarrowingReachesEntry(
            symbol ISymbol,
            proof SyntaxNode?,
            expression ExpressionSyntax,
            $scope SyntaxNode
        ) bool ->
        proof != nil && this.AssignmentNarrowingSurvivesToRead(symbol, proof, expression, expression, $scope)

        private func AssignmentStoreUsesNarrowedReadType(assignment AssignmentExpressionSyntax) bool ->
        !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) &&
            !assignment.IsKind(SyntaxKind.CoalesceAssignmentExpression) &&
            this.GetDeclaredValueType(assignment.Left)?.TypeKind != TypeKind.Delegate

        private func GetGSharpInitializerMutationProof(
            node SyntaxNode,
            symbol ISymbol,
            use ExpressionSyntax,
            $scope SyntaxNode,
            inherited SyntaxNode?,
            requireRuntimeNonNullProof bool,
            before SyntaxNode? = nil
        ) SyntaxNode? {
            if before != nil && node.SpanStart >= before.SpanStart {
                return inherited
            }
            let proof = this.GetGSharpInitializerMutationProofCore(
                node,
                symbol,
                use,
                $scope,
                inherited,
                requireRuntimeNonNullProof,
                before
            )
            if before != nil && node.Span.End > before.SpanStart {
                return proof
            }
            if node is ExpressionSyntax expression &&
                this.context.SemanticModel.GetConversion(expression).IsUserDefined {
                // gsc exports no inner assignment facts through conversion calls. Keep only unaffected incoming provenance.
                return if proof != nil &&
                    !node.Span.Contains(proof.Span) &&
                    !this.ExecutionEffectInvalidatesAssignmentNarrowing(
                        node,
                        this.IsClosureAssignedVariable(symbol),
                        this.IsByReferenceVariable(symbol)
                    ) {
                    proof
                } else {
                    default(SyntaxNode?)
                }
            }
            return proof
        }

        private func GetGSharpInitializerMutationProofCore(
            node SyntaxNode,
            symbol ISymbol,
            use ExpressionSyntax,
            $scope SyntaxNode,
            inherited SyntaxNode?,
            requireRuntimeNonNullProof bool,
            before SyntaxNode?
        ) SyntaxNode? {
            var inherited = inherited
            if this.IsClosureBoundary(node) || this.IsDroppedStatementOrLoopClause(node) {
                return inherited
            }
            if node is ExpressionSyntax expression &&
                !this.AssignmentNarrowingReachesEntry(symbol, inherited, expression, $scope) {
                inherited = nil
            }
            if node is ConditionalExpressionSyntax conditional {
                let entry = this.GetGSharpInitializerMutationProof(
                    conditional.Condition,
                    symbol,
                    use,
                    $scope,
                    inherited,
                    requireRuntimeNonNullProof,
                    before
                )
                if before != nil && conditional.Condition.Span.Contains(before.Span) {
                    return entry
                }
                if before != nil &&
                    (
                        conditional.WhenTrue.Span.Contains(before.Span) ||
                            conditional.WhenFalse.Span.Contains(before.Span)
                    ) {
                    return this.GetGSharpInitializerMutationProof(
                        if conditional.WhenTrue.Span.Contains(before.Span) {
                            conditional.WhenTrue
                        } else {
                            conditional.WhenFalse
                        },
                        symbol,
                        use,
                        $scope,
                        entry,
                        requireRuntimeNonNullProof,
                        before
                    )
                }
                let thenProof = this.GetGSharpInitializerMutationProof(
                    conditional.WhenTrue,
                    symbol,
                    use,
                    $scope,
                    entry,
                    requireRuntimeNonNullProof,
                    before
                )
                let elseProof = this.GetGSharpInitializerMutationProof(
                    conditional.WhenFalse,
                    symbol,
                    use,
                    $scope,
                    entry,
                    requireRuntimeNonNullProof,
                    before
                )
                return if (thenProof != nil || conditional.WhenTrue is ThrowExpressionSyntax) &&
                    (elseProof != nil || conditional.WhenFalse is ThrowExpressionSyntax) {
                    if object.ReferenceEquals(thenProof, elseProof) || conditional.WhenFalse is ThrowExpressionSyntax {
                        thenProof
                    } else if conditional.WhenTrue is ThrowExpressionSyntax {
                        elseProof
                    } else {
                        cast[SyntaxNode](conditional)
                    }
                } else {
                    default(SyntaxNode?)
                }
            }
            if node is SwitchExpressionSyntax switched {
                let proof = this.GetGSharpInitializerMutationProof(
                    switched.GoverningExpression,
                    symbol,
                    use,
                    $scope,
                    inherited,
                    requireRuntimeNonNullProof,
                    before
                )
                if before != nil {
                    if switched.GoverningExpression.Span.Contains(before.Span) {
                        return proof
                    }
                    for arm in switched.Arms {
                        if arm.Span.Contains(before.Span) {
                            return this.GetGSharpInitializerMutationProof(
                                arm,
                                symbol,
                                use,
                                $scope,
                                proof,
                                requireRuntimeNonNullProof,
                                before
                            )
                        }
                    }
                }
                // gsc exports discriminant assignments, not assignments that occur only in switch arms.
                return if proof != nil &&
                    !this.AssignmentRegionInvalidatesNarrowing(
                        symbol,
                        switched,
                        switched.GoverningExpression.Span.End,
                        switched.Span.End
                    ) {
                    proof
                } else {
                    default(SyntaxNode?)
                }
            }
            if node is BinaryExpressionSyntax binary &&
                (
                    binary.IsKind(SyntaxKind.LogicalAndExpression) ||
                        binary.IsKind(SyntaxKind.LogicalOrExpression) ||
                        binary.IsKind(SyntaxKind.CoalesceExpression)
                ) {
                return this.GetGSharpOptionalOperandMutationProof(
                    binary.Left,
                    binary.Right,
                    symbol,
                    use,
                    $scope,
                    inherited,
                    requireRuntimeNonNullProof,
                    before
                )
            }
            if node is ConditionalAccessExpressionSyntax conditionalAccess {
                return this.GetGSharpOptionalOperandMutationProof(
                    conditionalAccess.Expression,
                    conditionalAccess.WhenNotNull,
                    symbol,
                    use,
                    $scope,
                    inherited,
                    requireRuntimeNonNullProof,
                    before
                )
            }
            if node is InterpolatedStringExpressionSyntax interpolation {
                var operation = this.context.SemanticModel.GetOperation(interpolation)
                while operation != nil && operation.Syntax.Span.Contains(interpolation.Span) {
                    if operation is IInterpolatedStringHandlerCreationOperation handlerOp &&
                        (handlerOp.HandlerCreationHasSuccessParameter || handlerOp.HandlerAppendCallsReturnBool) {
                        return this.GetGSharpOptionalOperandMutationProof(
                            nil,
                            interpolation,
                            symbol,
                            use,
                            $scope,
                            inherited,
                            requireRuntimeNonNullProof,
                            before
                        )
                    }
                    operation = operation.Parent
                }
            }
            if node is AssignmentExpressionSyntax coalescing &&
                coalescing.IsKind(SyntaxKind.CoalesceAssignmentExpression) {
                let proof = this.GetGSharpOptionalOperandMutationProof(
                    coalescing.Left,
                    coalescing.Right,
                    symbol,
                    use,
                    $scope,
                    inherited,
                    requireRuntimeNonNullProof,
                    before
                )
                // The target has its own postcondition. Other symbols cannot gain facts from the optional RHS.
                return if this.BindsTo(coalescing.Left, symbol) &&
                    (before == nil || node.Span.End <= before.SpanStart) {
                    this.GetGSharpAssignmentStoreProof(
                        coalescing,
                        symbol,
                        use,
                        $scope,
                        proof,
                        requireRuntimeNonNullProof
                    )
                } else {
                    proof
                }
            }
            var proof = inherited
            var appliedEffect = false
            let effectEnd = EvaluationEffectEnd(node)
            // Syntax children follow operand evaluation order. Apply each node's own effect after its operands.
            for child in node.ChildNodes() {
                if !appliedEffect && effectEnd <= child.SpanStart && (before == nil || effectEnd <= before.SpanStart) {
                    if proof != nil &&
                        this.NodeInvalidatesAssignmentNarrowing(
                            node,
                            symbol,
                            this.IsClosureAssignedVariable(symbol),
                            this.IsByReferenceVariable(symbol)
                        ) {
                        proof = nil
                    }
                    appliedEffect = true
                }
                proof = this.GetGSharpInitializerMutationProof(
                    child,
                    symbol,
                    use,
                    $scope,
                    proof,
                    requireRuntimeNonNullProof,
                    before
                )
            }
            if before != nil && node.Span.End > before.SpanStart {
                return proof
            }
            if node is AssignmentExpressionSyntax assignment && this.BindsTo(assignment.Left, symbol) {
                if before != nil && assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                    return nil
                }
                return this.GetGSharpAssignmentStoreProof(
                    assignment,
                    symbol,
                    use,
                    $scope,
                    proof,
                    requireRuntimeNonNullProof
                )
            }
            let completesEffect = !appliedEffect &&
                proof != nil &&
                (
                    node is not AssignmentExpressionSyntax ||
                        this.AssignmentStoreCompletesAfterProof(node, proof, includeReferenceStorageWrites: true)
                )
            return if proof != nil &&
                (
                    !completesEffect ||
                        !this.NodeInvalidatesAssignmentNarrowing(
                            node,
                            symbol,
                            this.IsClosureAssignedVariable(symbol),
                            this.IsByReferenceVariable(symbol)
                        )
                ) {
                proof
            } else {
                default(SyntaxNode?)
            }
        }

        private func GetGSharpOptionalOperandMutationProof(
            first ExpressionSyntax?,
            conditionalOperand SyntaxNode,
            symbol ISymbol,
            use ExpressionSyntax,
            $scope SyntaxNode,
            inherited SyntaxNode?,
            requireRuntimeNonNullProof bool,
            before SyntaxNode? = nil
        ) SyntaxNode? {
            let proof = if first == nil {
                inherited
            } else {
                this.GetGSharpInitializerMutationProof(
                    first,
                    symbol,
                    use,
                    $scope,
                    inherited,
                    requireRuntimeNonNullProof,
                    before
                )
            }
            if before != nil {
                if conditionalOperand.SpanStart >= before.SpanStart {
                    return proof
                }
                if conditionalOperand.Span.Contains(before.Span) {
                    if conditionalOperand is InterpolatedStringExpressionSyntax interpolation {
                        var entry = if this.ExecutionEffectInvalidatesAssignmentNarrowing(
                            interpolation,
                            this.IsClosureAssignedVariable(symbol),
                            this.IsByReferenceVariable(symbol)
                        ) {
                            default(SyntaxNode?)
                        } else {
                            proof
                        }
                        for content in interpolation.Contents {
                            if content.Span.Contains(before.Span) {
                                return this.GetGSharpInitializerMutationProof(
                                    content,
                                    symbol,
                                    use,
                                    $scope,
                                    entry,
                                    requireRuntimeNonNullProof,
                                    before
                                )
                            }
                            if this.AssignmentRegionInvalidatesNarrowing(
                                symbol,
                                content,
                                content.SpanStart,
                                content.Span.End
                            ) {
                                entry = nil
                            }
                        }
                        return entry
                    }
                    return this.GetGSharpInitializerMutationProof(
                        conditionalOperand,
                        symbol,
                        use,
                        $scope,
                        proof,
                        requireRuntimeNonNullProof,
                        before
                    )
                }
            }
            // A skipped operand establishes no facts. A possible write or call can still invalidate an incoming fact.
            return if proof != nil &&
                !this.AssignmentRegionInvalidatesNarrowing(
                    symbol,
                    conditionalOperand,
                    conditionalOperand.SpanStart,
                    conditionalOperand.Span.End
                ) {
                proof
            } else {
                default(SyntaxNode?)
            }
        }

        private func AssignmentNarrowingSurvivesToRead(
            symbol ISymbol,
            proof SyntaxNode,
            use ExpressionSyntax,
            effectiveTarget SyntaxNode,
            $scope SyntaxNode,
            readPosition int32? = nil
        ) bool {
            let readStart = readPosition ?? effectiveTarget.SpanStart
            if this.SymbolIsWrittenBetween(symbol, proof, effectiveTarget, $scope, readPosition: readStart) ||
                this.ClosureAssignedLocalLosesNarrowing(symbol, proof, use, $scope, readPosition: readStart) ||
                this.HasLoopCarriedWrite(use, symbol, $scope, proof) {
                return false
            }
            for loop in proof.Ancestors().OfType[ForStatementSyntax]() {
                let declaration = loop.Declaration
                let isDeclaration = declaration != nil && declaration.Span.Contains(proof.Span)
                if (
                    !isDeclaration &&
                        !loop.Initializers.Any((initializer ExpressionSyntax) -> initializer.Span.Contains(proof.Span))
                ) ||
                    !loop.Span.Contains(effectiveTarget.Span) {
                    continue
                }
                // A for-initializer runs once. It cannot restore a fact removed at the loop's region entry.
                let headerEnd = if declaration != nil {
                    declaration.Span.End
                } else {
                    loop.Initializers.Last().Span.End
                }
                if readStart < headerEnd {
                    continue
                }
                if this.AssignmentRegionInvalidatesNarrowing(symbol, loop, headerEnd, loop.Span.End) {
                    return false
                }
            }
            return !this.JumpBypassesAssignmentNarrowing(
                symbol,
                proof,
                effectiveTarget,
                $scope,
                readPosition: readStart
            )
        }

        private func JumpBypassesAssignmentNarrowing(
            symbol ISymbol,
            proof SyntaxNode,
            use SyntaxNode,
            $scope SyntaxNode,
            readPosition int32? = nil
        ) bool {
            // A jump can bypass the proof or return to a read after another iteration changed the variable.
            let index = this.GetScopeGotoIndex($scope)
            for entry in index.Jumps {
                if entry.Target is {} target &&
                    target.SpanStart >= proof.Span.End &&
                    target.SpanStart <= (readPosition ?? use.SpanStart) {
                    if entry.Jump.SpanStart < proof.SpanStart {
                        return true
                    }
                    if entry.Jump.SpanStart > (readPosition ?? use.SpanStart) &&
                        index.BackwardSpan is {} span &&
                        this.AssignmentRegionInvalidatesNarrowing(symbol, $scope, span.Start, span.End) {
                        return true
                    }
                }
            }
            return false
        }

        private func AssignmentRegionInvalidatesNarrowing(
            symbol ISymbol,
            $scope SyntaxNode,
            start int32,
            end int32
        ) bool {
            if this.IsDroppedStatementOrLoopClause($scope) {
                return false
            }
            let closureAssigned = this.IsClosureAssignedVariable(symbol)
            let byReference = this.IsByReferenceVariable(symbol)
            return $scope
                .DescendantNodesAndSelf(
                    (node SyntaxNode) -> !this.IsClosureBoundary(node) && !this.IsDroppedStatementOrLoopClause(node)
                )
                .Any(
                    (node SyntaxNode) -> node.SpanStart >= start &&
                        node.Span.End <= end &&
                        this.NodeInvalidatesAssignmentNarrowing(node, symbol, closureAssigned, byReference)
                )
        }

        private func NodeInvalidatesAssignmentNarrowing(
            node SyntaxNode,
            symbol ISymbol,
            closureAssigned bool,
            byReference bool
        ) bool ->
        this.SyntaxNodeWritesSymbol(node, symbol) ||
            this.ExecutionEffectInvalidatesAssignmentNarrowing(node, closureAssigned, byReference)

        private func ExecutionEffectInvalidatesAssignmentNarrowing(
            node SyntaxNode,
            closureAssigned bool,
            byReference bool
        ) bool ->
        (closureAssigned && this.NodeMayRunEscapedClosure(node)) ||
            (byReference && this.NodeRunsStaticTypeInitializer(node)) ||
            (byReference && this.NodeMayWriteReferenceStorage(node)) ||
            this.CallMayInvalidateAnyRoot(node)

        private func CallMayInvalidateAnyRoot(node SyntaxNode) bool {
            if ObliviousNullabilityAnalyzer.CallArgumentList(node) is not{} arguments {
                return false
            }
            return (
                this.WritableReferenceArgumentTarget(node) is {} receiver &&
                    this.WritableReferenceMayInvalidateAnyRoot(receiver)
            ) ||
                arguments.Arguments.Any(
                    (argument ArgumentSyntax) -> this.WritableReferenceArgumentTarget(argument) is {} target &&
                        this.WritableReferenceMayInvalidateAnyRoot(target)
                )
        }

        // A value local or parameter that the translator emits as `var` (a reassigned parameter gets a `var` shadow).
        // Writes are counted in the declaring scope, so a capture read in a lambda or local function sees outer writes.
        private func IsEmittedMutableVariable(symbol ISymbol?) bool {
            let declaration Microsoft
                .CodeAnalysis
                .SyntaxNode? = symbol
                ?.DeclaringSyntaxReferences
                .FirstOrDefault()
                ?.GetSyntax()
            return declaration != nil &&
                symbol is ILocalSymbol{RefKind: RefKind.None} or
                IParameterSymbol{RefKind: RefKind.None} &&
                this.IsSymbolReassigned(
                    symbol,
                    this.EnclosingFlowScope(declaration) ?? declaration.SyntaxTree.GetRoot()
                )
        }

        private let anyRootInvalidations Dictionary[(SemanticModel, SyntaxNode), HashSet[SyntaxNode]] = Dictionary[
            (SemanticModel, SyntaxNode),
            HashSet[SyntaxNode]
        ]()

        // The calls in a scope, outside nested functions and dropped statements, that end the narrowing of every
        // mutable variable (#6036).
        private func GetAnyRootInvalidations(scope_ SyntaxNode) HashSet[SyntaxNode] {
            if scope_.SyntaxTree != this.context.SemanticModel.SyntaxTree {
                using let modelScope = this.context.UseSemanticModelFor(scope_.SyntaxTree)
                return this.GetAnyRootInvalidations(scope_)
            }
            let key = (this.context.SemanticModel, scope_)
            if this.anyRootInvalidations.TryGetValue(key, out var cached) {
                return cached
            }
            let calls = HashSet[SyntaxNode](ReferenceEqualityComparer.Instance)
            for node in scope_.DescendantNodesAndSelf(
                (node SyntaxNode) -> object.ReferenceEquals(node, scope_) ||
                    !(this.IsClosureBoundary(node) || this.IsDroppedStatementOrLoopClause(node))
            ) {
                if this.CallMayInvalidateAnyRoot(node) {
                    calls.Add(node)
                }
            }
            this.anyRootInvalidations.Add(key, calls)
            return calls
        }

        // RecordWritableReference preserves unrelated roots for variables, tuple storage, array elements, and stable member paths.
        private func WritableReferenceMayInvalidateAnyRoot(target ExpressionSyntax) bool {
            let stripped = UnwrapParenthesesAndSuppressions(target)!!
            if stripped is MemberAccessExpressionSyntax member &&
                this.context.GetSymbolInfo(member).Symbol is IFieldSymbol{ContainingType: {IsTupleType: true}} {
                return this.WritableReferenceMayInvalidateAnyRoot(member.Expression)
            }
            return this.WritesThroughStorage(stripped, isArgument: true) &&
                !(
                    stripped is ElementAccessExpressionSyntax element &&
                        this.context.GetRawCSharpExpressionType(
                            element.Expression,
                            RawRoslynTypeReason.SyntaxDispatch
                        ) is IArrayTypeSymbol
                ) &&
                !this.IsSameStableAccessPath(stripped, stripped)
        }

        // Chained stores complete conversions, setters, and reference-storage effects after their inner assignment.
        private func AssignmentStoreCompletesAfterProof(
            node SyntaxNode,
            proof SyntaxNode,
            includeReferenceStorageWrites bool = false
        ) bool ->
        node is AssignmentExpressionSyntax assignment &&
            assignment.Right.Span.Contains(proof.Span) &&
            (
                this.context.GetSymbolInfo(assignment.Left).Symbol is IPropertySymbol ||
                    this.context.SemanticModel.GetConversion(assignment.Right).IsUserDefined ||
                    this
                        .context
                        .SemanticModel
                        .GetOperation(assignment) is ICompoundAssignmentOperation{OperatorMethod: not nil} ||
                    this.NodeRunsStaticTypeInitializer(assignment.Left) ||
                    (includeReferenceStorageWrites && this.NodeMayWriteReferenceStorage(assignment))
            )

        private func EffectCompletesBetween(
            node SyntaxNode,
            proof SyntaxNode,
            use SyntaxNode,
            includeDirectStores bool = false,
            includeReferenceStorageWrites bool = false,
            readPosition int32? = nil
        ) bool ->
        EvaluationEffectEnd(node) <= (readPosition ?? use.SpanStart) &&
            (
                node.SpanStart >= proof.Span.End ||
                    (node.Span.Contains(proof.Span) && EvaluationEffectEnd(node) > proof.Span.End) ||
                    (
                        includeDirectStores &&
                            node is AssignmentExpressionSyntax assignment &&
                            assignment.Right.Span.Contains(proof.Span)
                    ) ||
                    this.AssignmentStoreCompletesAfterProof(node, proof, includeReferenceStorageWrites) ||
                    this.CleanupCompletesAfterProof(node, proof, use, readPosition)
            )

        private func CleanupCompletesAfterProof(
            node SyntaxNode,
            proof SyntaxNode,
            use SyntaxNode,
            readPosition int32? = nil
        ) bool {
            let cleanupScope = switch node {
                case declaration is LocalDeclarationStatementSyntax when declaration.UsingKeyword.RawKind != 0:
                declaration.Parent
                case usingStatement is UsingStatementSyntax: usingStatement
                default: default(SyntaxNode?)
            }
            return cleanupScope != nil &&
                cleanupScope.Span.Contains(proof.Span) &&
                cleanupScope.Span.End <= (readPosition ?? use.SpanStart)
        }

        private func AssignmentHasNullableTargetTypedRhs(assignment AssignmentExpressionSyntax) bool {
            if !assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                return false
            }
            if assignment.Right is not ConditionalExpressionSyntax && assignment.Right is not SwitchExpressionSyntax {
                return false
            }
            let target = this.context.GetSymbolInfo(assignment.Left).Symbol
            let type = this.GetAssignmentTargetType(assignment.Left, target)
            // gsc target-types bare conditionals and switches, but binds parenthesized values without the assignment target.
            return NullabilityImportAdapter.IsDeclaredNullable(type) ||
                this.IsTranslatorWidenedDeclaration(target) ||
                this.PatternLocalUsesNullableStorage(assignment.Left)
        }

        private func GSharpAssignmentRhsProvesNonNull(
            value ExpressionSyntax,
            allowPlatform bool,
            recoverNullableArms bool = false
        ) bool {
            if this.context.SemanticModel.GetConversion(value).IsUserDefined {
                return false
            }
            if this.GSharpValueHasNonNullType(value, allowPlatform) || this.GSharpNestedAssignmentProvesNonNull(value) {
                return true
            }
            // gsc's RhsArmsProveNonNil recovers coalescing postconditions, not plain assignment result types.
            let operands = if recoverNullableArms {
                this.ComposedValueOperands(
                    Unparenthesize(value) ?? value,
                    includeConvertedNonNullCoalesceAssignment: true
                )
            } else {
                default(List[ExpressionSyntax]?)
            }
            return operands != nil &&
                operands.Count > 0 &&
                operands.All(
                    (operand ExpressionSyntax) -> this.GSharpAssignmentRhsProvesNonNull(
                        operand,
                        allowPlatform: false,
                        recoverNullableArms: true
                    )
                )
        }

        private func GSharpNestedAssignmentProvesNonNull(value ExpressionSyntax) bool {
            if Unparenthesize(value) is not AssignmentExpressionSyntax assigned ||
                !assigned.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                this.AssignmentHasNullableTargetTypedRhs(assigned) {
                return false
            }
            let target = this.context.GetSymbolInfo(assigned.Left).Symbol
            // Match gsc's BoundAssignmentExpression and source BoundFieldAssignmentExpression recovery.
            let recoverable = IsDirectVariableAssignmentTarget(target) ||
                (
                    target is IFieldSymbol field &&
                        this.IsSourceSymbol(field) &&
                        field.ContainingType?.IsTupleType != true
                )
            return recoverable && this.GSharpAssignmentRhsProvesNonNull(assigned.Right, allowPlatform: false)
        }

        private func GSharpValueHasNonNullType(value ExpressionSyntax, allowPlatform bool) bool {
            let unwrapped = Unparenthesize(value) ?? value
            // gsc classifies the RHS type before an implicit user conversion, not the operator's return contract.
            if this.context.SemanticModel.GetConversion(value).IsUserDefined {
                return false
            }
            if unwrapped is AssignmentExpressionSyntax assigned &&
                assigned.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                return this.AssignmentResultHasNonNullStaticType(assigned) ||
                    (allowPlatform && this.GSharpExpressionHasPlatformTopLevel(assigned.Left))
            }
            if unwrapped is AssignmentExpressionSyntax coalescing &&
                coalescing.IsKind(SyntaxKind.CoalesceAssignmentExpression) {
                return this.CoalesceAssignmentResultIsStaticallyNonNull(coalescing)
            }
            if unwrapped is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                if this.IsErasedSuppression(suppression) {
                    return this.GSharpValueHasNonNullType(suppression.Operand, allowPlatform)
                }
                let (targetType, targetSymbol) = this.FindNullForgivingTarget(suppression)
                // A nullable sink erases C#'s suppression. It does not emit the runtime check that could narrow G#.
                return if this.NullForgivingTargetAcceptsNil(targetType, targetSymbol) ||
                    this.GSharpExpressionIsStaticallyNonNull(suppression.Operand) {
                    this.GSharpValueHasNonNullType(suppression.Operand, allowPlatform)
                } else {
                    this.GSharpExpressionIsStaticallyNonNull(suppression)
                }
            }
            if unwrapped is CheckedExpressionSyntax checkedExpression {
                // gsc erases checked/unchecked wrappers without changing platform narrowing.
                return this.GSharpValueHasNonNullType(checkedExpression.Expression, allowPlatform)
            }
            if unwrapped is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                // Option B (#4364, #5955): a platform fallback propagates `T!`, and
                // ExpressionBinder.GetAssignedValueType never narrows a nullable target
                // from a platform-typed `??`.
                return this.GSharpValueHasNonNullType(coalesce.Right, allowPlatform: false)
            }
            if this.ComposedValueOperands(unwrapped) is {} operands {
                // Match ExpressionBinder.GetAssignedValueType: composed expressions with platform arms do not narrow.
                return operands.Count > 0 &&
                    operands.All(
                        (operand ExpressionSyntax) -> this.GSharpValueHasNonNullType(operand, allowPlatform: false)
                    )
            }
            return this.GSharpExpressionIsStaticallyNonNull(unwrapped) ||
                (allowPlatform && this.GSharpExpressionHasPlatformTopLevel(unwrapped))
        }

        private func GSharpExpressionHasPlatformTopLevel(expression ExpressionSyntax?) bool {
            var unwrapped = Unparenthesize(expression)
            while unwrapped is CheckedExpressionSyntax checkedExpression {
                unwrapped = Unparenthesize(checkedExpression.Expression)
            }
            if unwrapped == nil {
                return false
            }
            if this.ReadsPlatformTypedImportTopLevel(unwrapped) {
                return true
            }
            if unwrapped is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                return this.GSharpExpressionHasPlatformTopLevel(coalesce.Right)
            }
            if unwrapped is ConditionalExpressionSyntax conditional {
                let truePlatform = this.GSharpExpressionHasPlatformTopLevel(conditional.WhenTrue)
                let falsePlatform = this.GSharpExpressionHasPlatformTopLevel(conditional.WhenFalse)
                return (truePlatform || falsePlatform) &&
                    (truePlatform || this.GSharpExpressionIsStaticallyNonNull(conditional.WhenTrue)) &&
                    (falsePlatform || this.GSharpExpressionIsStaticallyNonNull(conditional.WhenFalse))
            }
            if unwrapped is SwitchExpressionSyntax switchExpression && switchExpression.Arms.Count > 0 {
                var hasPlatform = false
                for arm in switchExpression.Arms {
                    if this.GSharpExpressionHasPlatformTopLevel(arm.Expression) {
                        hasPlatform = true
                    } else if !this.GSharpExpressionIsStaticallyNonNull(arm.Expression) {
                        return false
                    }
                }
                return hasPlatform
            }
            if this.context.GetSymbolInfo(unwrapped).Symbol is ILocalSymbol local {
                return this.TryGetInferredLocalPlatformTopLevel(local)
            }
            return false
        }

        private func TryGetInferredLocalPlatformTopLevel(local ILocalSymbol) bool {
            if this.state.FixedGenericLocalStorage.Contains(local) ||
                this.state.EmittedLocalTypeClauses.Contains(local) ||
                this.StoresObliviousContainerElements(local) ||
                this.ShouldPromoteToNullableReference(local) {
                return false
            }
            if !(
                local
                    .DeclaringSyntaxReferences
                    .FirstOrDefault()
                    ?.GetSyntax() is VariableDeclaratorSyntax{
                        Initializer: {Value: {} initializer},
                        Parent: Microsoft.CodeAnalysis.CSharp.Syntax.VariableDeclarationSyntax declaration
                    } declarator
            ) ||
                !declaration.Type.IsVar {
                return false
            }
            if IsAnnotatedNullableReference(
                TranslationContext.GetRawCSharpLocalType(local, RawRoslynTypeReason.SyntaxDispatch)
            ) &&
                this.IsUsedAsNullable(local, this.GetNullabilityScope(local)) {
                return false
            }
            let emptyChain = Array.Empty[ITypeParameterSymbol]()
            if this.TryGetSlotChainNodeMemo(declarator, emptyChain, out var isPlatform, pathKey: "@inferred-platform") {
                return isPlatform
            }
            this.SetSlotChainNodeMemo(declarator, emptyChain, false, pathKey: "@inferred-platform")
            isPlatform = this.GSharpExpressionHasPlatformTopLevel(initializer)
            this.SetSlotChainNodeMemo(declarator, emptyChain, isPlatform, pathKey: "@inferred-platform")
            return isPlatform
        }

        private func GSharpValueHasRuntimeNonNullProof(value ExpressionSyntax) bool {
            let unwrapped = Unparenthesize(value) ?? value
            if this.context.SemanticModel.GetConversion(value).IsUserDefined {
                return false
            }
            if unwrapped is AssignmentExpressionSyntax assigned {
                return (
                    assigned.IsKind(SyntaxKind.CoalesceAssignmentExpression) &&
                        this.GSharpValueHasRuntimeNonNullProof(assigned.Left)
                ) ||
                    (
                        (
                            assigned.IsKind(SyntaxKind.SimpleAssignmentExpression) ||
                                assigned.IsKind(SyntaxKind.CoalesceAssignmentExpression)
                        ) &&
                            this.GSharpValueHasRuntimeNonNullProof(assigned.Right)
                    )
            }
            if unwrapped is BinaryExpressionSyntax coalesce && coalesce.IsKind(SyntaxKind.CoalesceExpression) {
                return this.GSharpValueHasRuntimeNonNullProof(coalesce.Left) ||
                    this.GSharpValueHasRuntimeNonNullProof(coalesce.Right)
            }
            if unwrapped is PostfixUnaryExpressionSyntax suppression &&
                suppression.IsKind(SyntaxKind.SuppressNullableWarningExpression) {
                if this.IsErasedSuppression(suppression) {
                    return this.GSharpValueHasRuntimeNonNullProof(suppression.Operand)
                }
                let (targetType, targetSymbol) = this.FindNullForgivingTarget(suppression)
                return if this.NullForgivingTargetAcceptsNil(targetType, targetSymbol) ||
                    this.GSharpExpressionIsStaticallyNonNull(suppression.Operand) {
                    this.GSharpValueHasRuntimeNonNullProof(suppression.Operand)
                } else {
                    !IsNullOrSuppressedNull(suppression.Operand)
                }
            }
            if this.ComposedValueOperands(unwrapped, includeConvertedNonNullCoalesceAssignment: true) is {} operands {
                return operands.Count > 0 &&
                    operands.All((operand ExpressionSyntax) -> this.GSharpValueHasRuntimeNonNullProof(operand))
            }
            if this.context.GetRawCSharpExpressionType(unwrapped, RawRoslynTypeReason.SyntaxDispatch) is {
                IsValueType: true
            } type &&
                IsNonNullableValueType(type) {
                return true
            }
            // A non-null contract or checked reference cast can still return nil. Conditional indexing must test it.
            return (
                unwrapped is LiteralExpressionSyntax &&
                    !IsNullOrSuppressedNull(unwrapped) &&
                    !unwrapped.IsKind(SyntaxKind.DefaultLiteralExpression)
            ) ||
                unwrapped is ObjectCreationExpressionSyntax ||
                unwrapped is ImplicitObjectCreationExpressionSyntax ||
                unwrapped is ArrayCreationExpressionSyntax ||
                unwrapped is ImplicitArrayCreationExpressionSyntax ||
                unwrapped is AnonymousObjectCreationExpressionSyntax ||
                unwrapped is InterpolatedStringExpressionSyntax ||
                unwrapped is TypeOfExpressionSyntax ||
                unwrapped is ThrowExpressionSyntax ||
                this.IsGSharpFlowNarrowedLocal(
                    unwrapped,
                    requireRoslynFlowNotNull: false,
                    requireRuntimeNonNullProof: true
                )
        }
    }
}
