// <copyright file="SemanticModel.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices
import System.Threading

/// Per-tree semantic queries over a bound compilation: syntax → symbol,
/// syntax → bound node, and syntax → type resolution (ADR-0169).
/// @remarks Obtain a model from (cref:Compilation.Compilation.GetSemanticModel(SyntaxTree)).
/// The model shares the compilation's cached (cref:Binding.BoundProgram), so constructing a model
/// does not re-bind.
///
/// Concurrency contract (#6273): read-only queries on one (cref:SemanticModel) and across
/// multiple models of the same (cref:Compilation.Compilation) are safe for concurrent use from
/// multiple threads. First-use index construction is single-flight under the compilation build
/// gate; after publication, queries read immutable snapshots and thread-safe caches. Do not call
/// (cref:Compilation.Compilation.Dispose) or mutate compilation options while queries run.
partial class SemanticModel {
    private let compilation Compilation
    private let syntaxTree SyntaxTree
    private let index IndexCell
    private let onDemandGate System.Object = System.Object()

    internal init(compilation Compilation, syntaxTree SyntaxTree) {
        this.compilation = compilation
        this.syntaxTree = syntaxTree
        index = IndexCell(
            () -> compilation.BindingGeneration,
            (token CancellationToken) -> BuildIndex(compilation, syntaxTree, token)
        )
    }

    /// Gets the compilation this model answers queries against.
    prop Compilation Compilation -> compilation

    /// Gets the syntax tree this model covers.
    prop SyntaxTree SyntaxTree -> syntaxTree

    /// Returns the diagnostics of (cref:Compilation.Compilation.GetDiagnostics) whose location is in
    /// this tree, in the order that query returns them (ADR-0212 §7b). It adds nothing: a parse
    /// diagnostic of this tree appears once, already filtered by source suppressions.
    /// @param cancellationToken Cancels this caller's wait for a build in flight, never the build.
    /// @returns The diagnostics, or an empty array.
    func GetDiagnostics(cancellationToken CancellationToken = default(CancellationToken)) ImmutableArray[Diagnostic] {
        let all = compilation.GetDiagnostics(cancellationToken)
        let builder = ImmutableArray.CreateBuilder[Diagnostic]()
        for diagnostic in all {
            if object.ReferenceEquals(diagnostic.Location.Text, syntaxTree.Text) {
                builder.Add(diagnostic)
            }
        }
        return builder.ToImmutable()
    }

    /// Returns the outermost bound node produced from [`node`](paramref),
    /// or `null` when the node has no bound counterpart —
    /// tokens, type clauses, nodes inside unbound declarations, and nodes the
    /// binder does not anchor (it threads (cref:BoundNode.Syntax) onto
    /// statements and the expressions diagnostics need, not onto every
    /// expression). A value that the binder copies to a temporary for an `in`
    /// parameter answers itself, not the temporary or its address.
    /// @param node The syntax node to look up.
    /// @param cancellationToken Cancels index construction on first use.
    /// @returns The bound node, or null.
    func GetBoundNode(node SyntaxNode, cancellationToken CancellationToken = default(CancellationToken)) BoundNode? {
        if !compilation.IsActive(node) {
            return nil
        }
        cancellationToken.ThrowIfCancellationRequested()
        using let overlayScope = compilation.EnterSymbolOverlay()
        return compilation.MaterializeBoundNodeForCaller(GetBoundNodeCore(node, cancellationToken))
    }

    internal func GetBoundNodeCore(
        node SyntaxNode,
        cancellationToken CancellationToken = default(CancellationToken)
    ) BoundNode? {
        if !compilation.IsActive(node) {
            return nil
        }
        cancellationToken.ThrowIfCancellationRequested()
        using let overlayScope = compilation.EnterSymbolOverlay()
        index.Get(cancellationToken)
        if GetDirectBoundNode(node) is {} direct {
            return direct
        }
        if node is AssignmentExpressionSyntax assignment &&
            assignment.IdentifierToken.Kind == SyntaxKind.UnderscoreKeyword &&
            assignment.Parent is ExpressionStatementSyntax statement {
            return GetBoundNodeCore(statement, cancellationToken)
        }
        if EnsureReusedBodyIndexedForSpan(node.Span, cancellationToken) {
            if GetDirectBoundNode(node) is {} reboundDirect {
                return reboundDirect
            }
        }
        // #6276: resolve unanchored inner and terminal segments of a member-access chain from its bound receiver chain.
        if node is ExpressionSyntax expression && IsMemberChainSegment(expression) {
            return FindMemberChainBoundNode(expression)
        }
        return nil
    }

    private func GetDirectBoundNode(node SyntaxNode) BoundNode? {
        if index.Value.BoundBySyntax.TryGetValue(node, out var bound) {
            return PublicCompletionView(bound)
        }
        // A qualified call is split across two syntax nodes in G#: the whole
        // `Receiver.Callee(args)` is an AccessorExpressionSyntax and the binder
        // anchors the call there, while `Callee(args)` is a nested
        // CallExpressionSyntax with no anchor of its own. An unqualified call
        // has no such split, so without this an analyzer that walks for calls
        // (the only way to find one -- there is no "invocation" node covering
        // both shapes) resolves the unqualified ones and silently gets nothing
        // for the qualified ones. Roslyn has one InvocationExpressionSyntax for
        // both, so a faithful surface answers for the call node in both shapes.
        // Miss-only, so a node the binder does anchor keeps its own answer.
        if node is CallExpressionSyntax &&
            node.Parent is AccessorExpressionSyntax accessor &&
            object.ReferenceEquals(accessor.RightPart, node) &&
            index.Value.BoundBySyntax.TryGetValue(accessor, out var qualified) {
            return PublicCompletionView(qualified)
        }
        // Source-call producers anchor the genuine call before lowering. Keep
        // the established qualified-expression query as the same call-shape
        // alias, without replacing an existing outer conversion/flow anchor.
        if node is AccessorExpressionSyntax qualifiedSyntax {
            var terminal ExpressionSyntax = qualifiedSyntax.RightPart
            while terminal is AccessorExpressionSyntax segment {
                terminal = segment.RightPart
            }
            if terminal is CallExpressionSyntax && index.Value.BoundBySyntax.TryGetValue(terminal, out var namedCall) {
                return PublicCompletionView(namedCall)
            }
        }
        if node is BaseClassCallExpressionSyntax baseCallSyntax &&
            index.Value.BoundBySyntax.TryGetValue(baseCallSyntax.Call, out var baseCallBound) {
            return PublicCompletionView(baseCallBound)
        }
        if node is TypeClauseSyntax{
            HasQualifier: false,
            HasTypeArguments: false,
            IsArray: false,
            IsNullable: false,
            IsPointer: false,
            Identifier: {} clauseIdentifier
        } &&
            index.Value.BoundBySyntax.TryGetValue(clauseIdentifier, out var reshapedIndex) {
            return PublicCompletionView(reshapedIndex)
        }
        return nil
    }

    private func MatchesCapturedIndexAnchor(capturedArgument BoundExpression, target SyntaxNode) bool {
        if object.ReferenceEquals(capturedArgument.Syntax, target) {
            return true
        }
        if target is AccessorExpressionSyntax qualifiedSyntax {
            var terminal ExpressionSyntax = qualifiedSyntax.RightPart
            while terminal is AccessorExpressionSyntax segment {
                terminal = segment.RightPart
            }
            return terminal is CallExpressionSyntax && object.ReferenceEquals(capturedArgument.Syntax, terminal)
        }
        return target is BaseClassCallExpressionSyntax baseCall &&
            object.ReferenceEquals(capturedArgument.Syntax, baseCall.Call)
    }

    private func PublicCompletionView(bound BoundNode) BoundNode {
        var current = bound
        while current is BoundExpression operand &&
            index.Value.LogicalCompletions.TryGetValue(operand, out var completion) &&
            completion != nil {
            current = completion
        }
        return current
    }

    /// Returns the symbol declared by [`node`](paramref) — the
    /// counterpart of Roslyn's `GetDeclaredSymbol`. Covers functions,
    /// structs, interfaces, enums, delegates, properties, globals, parameters,
    /// and locals whose declaration lives in this tree. A parameter or a local answers for its
    /// declaration node and for its identifier token, and a function literal answers its function.
    /// @param node The declaration syntax node.
    /// @param cancellationToken Cancels index construction on first use.
    /// @returns The declared symbol, or null when the node declares nothing.
    func GetDeclaredSymbol(node SyntaxNode, cancellationToken CancellationToken = default(CancellationToken)) Symbol? {
        if !compilation.IsActive(node) {
            return nil
        }
        cancellationToken.ThrowIfCancellationRequested()
        using let overlayScope = compilation.EnterSymbolOverlay()
        return compilation.MaterializeSymbolForCaller(GetDeclaredSymbolCore(node, cancellationToken))
    }

    private func GetDeclaredSymbolCore(node SyntaxNode, cancellationToken CancellationToken) Symbol? {
        index.Get(cancellationToken)
        if TryGetDeclaredSymbolFromIndex(node) is {} found {
            return found
        }
        if EnsureReusedBodyIndexedForSpan(node.Span, cancellationToken) {
            return TryGetDeclaredSymbolFromIndex(node)
        }
        return nil
    }

    private func TryGetDeclaredSymbolFromIndex(node SyntaxNode) Symbol? {
        if index.Value.DeclaredBySyntax.TryGetValue(node, out var symbol) {
            return symbol
        }
        // A parameter or a local is declared by its identifier token; its declaration node answers for
        // it (#6079).
        let identifier SyntaxToken? = if node is ParameterSyntax parameter {
            parameter.Identifier
        } else if node is VariableDeclarationSyntax variable {
            variable.Identifier
        } else {
            default(SyntaxToken?)
        }
        if identifier != nil && index.Value.DeclaredBySyntax.TryGetValue(identifier, out var declaredVariable) {
            return declaredVariable
        }
        // A shared class or a part of a partial type is declared by a node the binder copied or
        // merged; its identifier is the same token in the copy and in the tree.
        if node is StructDeclarationSyntax structDeclaration &&
            index.Value.TypesByIdentifier.TryGetValue(structDeclaration.Identifier, out var declaredStruct) {
            return declaredStruct
        }
        if node is InterfaceDeclarationSyntax interfaceDeclaration &&
            index.Value.TypesByIdentifier.TryGetValue(interfaceDeclaration.Identifier, out var declaredInterface) {
            return declaredInterface
        }
        // A part of a nested partial type: the binder merged it in place (#5340).
        if node is StructDeclarationSyntax partStruct &&
            object.ReferenceEquals(partStruct.SyntaxTree, syntaxTree) &&
            index.Value.TypesByPartStart.TryGetValue(partStruct.Identifier.Span.Start, out var declaredPartStruct) {
            return declaredPartStruct
        }
        if node is InterfaceDeclarationSyntax partInterface &&
            object.ReferenceEquals(partInterface.SyntaxTree, syntaxTree) &&
            index
                .Value
                .TypesByPartStart
                .TryGetValue(partInterface.Identifier.Span.Start, out var declaredPartInterface) {
            return declaredPartInterface
        }
        return nil
    }

    /// Rebinds and indexes a single reused sibling body in a prefix tree on demand when queried (#6426).
    /// Builds a fresh immutable Index snapshot under onDemandGate and publishes it atomically so
    /// concurrent lock-free readers never observe mutated dictionaries.
    private func EnsureReusedBodyIndexedForSpan(span TextSpan, cancellationToken CancellationToken) bool {
        let initial = index.Value
        let initialReused = initial.ReusedBodies
        let initialStaticInits = initial.ReusedStaticInits
        let initialTopLevel = initial.HasReusedTopLevelStatements
        if (initialReused == nil || initialReused.IsEmpty) &&
            (initialStaticInits == nil || initialStaticInits.IsEmpty) &&
            !initialTopLevel {
            return false
        }
        var targetSyntax SyntaxNode? = nil
        var isStaticInit = false
        var isTopLevel = false
        if initialReused != nil {
            for pair in initialReused {
                let bodySpan = pair.Key.Span
                if bodySpan.Start <= span.Start && span.End <= bodySpan.End {
                    targetSyntax = pair.Key
                    break
                }
            }
        }
        if targetSyntax == nil && initialStaticInits != nil {
            for pair in initialStaticInits {
                let bodySpan = pair.Key.Span
                if bodySpan.Start <= span.Start && span.End <= bodySpan.End {
                    targetSyntax = pair.Key
                    isStaticInit = true
                    break
                }
            }
        }
        if targetSyntax == nil && initialTopLevel {
            for member in syntaxTree.Root.Members {
                if member is GlobalStatementSyntax global {
                    let gSpan = global.Span
                    if gSpan.Start <= span.Start && span.End <= gSpan.End {
                        isTopLevel = true
                        break
                    }
                }
            }
        }
        if targetSyntax == nil && !isTopLevel {
            return false
        }
        let program = compilation.GetBoundProgram(cancellationToken)
        let globalScope = compilation.GetGlobalScope(cancellationToken)
        compilation.EnterBuildGate(cancellationToken)
        try {
            lock onDemandGate {
                let current = index.Get(cancellationToken)
                var targetMember FunctionSymbol? = nil
                var targetStruct StructSymbol? = nil
                if isTopLevel {
                    if !current.HasReusedTopLevelStatements {
                        return true
                    }
                } else if isStaticInit {
                    if current.ReusedStaticInits is not{} currentStaticInits ||
                        !currentStaticInits.TryGetValue(targetSyntax!!, out targetStruct) {
                        return true
                    }
                } else {
                    if current.ReusedBodies is not{} currentReused ||
                        !currentReused.TryGetValue(targetSyntax!!, out targetMember) {
                        return true
                    }
                }
                let bodyFailedCalls = if compilation.RecordMemberGroups {
                    ConcurrentDictionary[SyntaxNode, BoundErrorExpression](ReferenceEqualityComparer.Instance)
                } else {
                    default(ConcurrentDictionary[SyntaxNode, BoundErrorExpression]?)
                }
                using let overlayScope = compilation.EnterSymbolOverlay()
                using let nullabilityScope = NullabilityOptions.Enter(
                    compilation.Nullability,
                    compilation.PlatformNilChecks
                )
                using let prefixScope = PrefixBindingContext.Enter(compilation.FindPrefixCut())
                using let recordingScope = CallCandidateRecorder.Enter(compilation.RecordMemberGroups, bodyFailedCalls)
                let nextBound = Dictionary[SyntaxNode, BoundNode](
                    current.BoundBySyntax,
                    ReferenceEqualityComparer.Instance
                )
                let nextDeclared = Dictionary[SyntaxNode, Symbol](
                    current.DeclaredBySyntax,
                    ReferenceEqualityComparer.Instance
                )
                let nextStaticReads = Dictionary[SyntaxNode, BoundExpression?](
                    current.StaticQualifierReads,
                    ReferenceEqualityComparer.Instance
                )
                let nextLogical = Dictionary[BoundExpression, BoundExpression?](
                    current.LogicalCompletions,
                    ReferenceEqualityComparer.Instance
                )
                let nextStaticTypes = Dictionary[SyntaxNode, TypeSymbol?](
                    current.StaticQualifierTypes,
                    ReferenceEqualityComparer.Instance
                )
                let nextFailed = Dictionary[SyntaxNode, BoundErrorExpression](
                    current.FailedCalls,
                    ReferenceEqualityComparer.Instance
                )
                let nextTypeClauses = Dictionary[SyntaxToken, TypeSymbol](
                    current.TypeClauseTokens,
                    ReferenceEqualityComparer.Instance
                )
                let walker = IndexingWalker(
                    syntaxTree,
                    nextBound,
                    nextDeclared,
                    nextStaticReads,
                    nextLogical,
                    nextStaticTypes,
                    nextFailed
                )
                var reboundAny = false
                if isTopLevel {
                    if Binder.BindTopLevelStatementsForSemanticModel(
                        globalScope,
                        compilation.References,
                        program,
                        compilation.SyntaxTrees,
                        syntaxTree,
                        compilation.IsLibrary,
                        compilation.Submission?.DefaultPackageName ?? "Default"
                    ) is {} reboundTopLevel {
                        walker.Visit(reboundTopLevel)
                        reboundAny = true
                    }
                } else if isStaticInit {
                    let stmts = Binder.BindStaticInitializersForSemanticModel(
                        globalScope,
                        compilation.References,
                        program,
                        targetStruct!!
                    )
                    if !stmts.IsDefaultOrEmpty {
                        for stmt in stmts {
                            if stmt.Syntax is {} stmtSyntax &&
                                !object.ReferenceEquals(stmtSyntax.SyntaxTree, syntaxTree) {
                                continue
                            }
                            walker.Visit(stmt)
                        }
                        reboundAny = true
                    }
                } else if Binder.BindSingleBodyForSemanticModel(
                    globalScope,
                    compilation.References,
                    program,
                    targetMember!!
                ) is {} reboundBody {
                    walker.Visit(reboundBody)
                    reboundAny = true
                }
                if reboundAny {
                    if bodyFailedCalls != nil {
                        for pair in bodyFailedCalls {
                            if object.ReferenceEquals(pair.Key.SyntaxTree, syntaxTree) {
                                nextFailed[pair.Key] = pair.Value
                            }
                        }
                    }
                    SemanticModel.RecordSymbolTypeClauses(nextDeclared, syntaxTree, nextTypeClauses)
                }
                let updatedLocals = SemanticModel.CollectLocalDeclarations(nextDeclared)
                let nextReusedBodies = if !isTopLevel && !isStaticInit && current.ReusedBodies is {} curBodies {
                    let rem = curBodies.Remove(targetSyntax!!)
                    if rem.IsEmpty {
                        default(ImmutableDictionary[SyntaxNode, FunctionSymbol]?)
                    } else {
                        rem
                    }
                } else {
                    current.ReusedBodies
                }
                let nextReusedStaticInits = if !isTopLevel && isStaticInit && current.ReusedStaticInits is {} curInits {
                    let rem = curInits.Remove(targetSyntax!!)
                    if rem.IsEmpty {
                        default(ImmutableDictionary[SyntaxNode, StructSymbol]?)
                    } else {
                        rem
                    }
                } else {
                    current.ReusedStaticInits
                }
                let nextHasReusedTopLevel = if isTopLevel { false } else { current.HasReusedTopLevelStatements }
                let nextIndex = SemanticModel.Index(
                    nextBound,
                    nextDeclared,
                    nextStaticReads,
                    nextLogical,
                    nextStaticTypes,
                    nextFailed,
                    nextTypeClauses,
                    updatedLocals,
                    SemanticModel.GroupByName(updatedLocals),
                    current.TypesByIdentifier,
                    current.TypesByPartStart,
                    nextReusedBodies,
                    nextReusedStaticInits,
                    nextHasReusedTopLevel
                )
                index.PublishUpdated(current, nextIndex)
            }
            return true
        } finally {
            compilation.ExitBuildGate()
        }
    }

    /// Returns the symbol referenced by [`node`](paramref) — the
    /// counterpart of Roslyn's `GetSymbolInfo`: the invoked function of a
    /// call, the variable of a name expression, the member of an access, and
    /// so on. Implicit conversion wrappers sharing the node's syntax are
    /// unwrapped, and a parenthesized node answers for its operand (ADR-0212). A call of a source
    /// type's `init` answers the function of the chosen constructor.
    /// @remarks The query answers what a bound node means, not only the first
    /// symbol it holds: the field or enum member behind a constant-folded
    /// literal, the property behind an auto-property backing-field read (at the
    /// constructed receiver's signature), and the type behind a static
    /// qualifier whose read the binder folded. An assignment answers the variable, field
    /// or property it writes, not the receiver of the write. An identifier token answers the
    /// symbol the binder recorded for it (a local, a parameter, a pattern
    /// variable) or the symbol it names; a name that differs from the token text, and
    /// a field-like event's backing field, answer nothing.
    /// @param node The syntax node to resolve.
    /// @param cancellationToken Cancels index construction on first use.
    /// @returns The resolution result; (cref:SymbolInfo.Symbol) is null when nothing is referenced.
    func GetSymbolInfo(node SyntaxNode, cancellationToken CancellationToken = default(CancellationToken)) SymbolInfo {
        if !compilation.IsActive(node) {
            return SymbolInfo.None
        }
        cancellationToken.ThrowIfCancellationRequested()
        using let overlayScope = compilation.EnterSymbolOverlay()
        let info = GetSymbolInfoCore(node, cancellationToken)
        return SymbolInfo(compilation.MaterializeSymbolForCaller(info.Symbol))
    }

    private func GetSymbolInfoCore(node SyntaxNode, cancellationToken CancellationToken) SymbolInfo {
        index.Get(cancellationToken)
        if node is SyntaxToken{Kind: SyntaxKind.IdentifierToken} token {
            var tokenSym = GetTokenSymbol(token)
            if tokenSym == nil && EnsureReusedBodyIndexedForSpan(token.Span, cancellationToken) {
                tokenSym = GetTokenSymbol(token)
            }
            return SymbolInfo(tokenSym)
        }
        if node is TypeAliasDeclarationSyntax aliasDeclaration {
            return SymbolInfo(GetDeclaredSymbolCore(aliasDeclaration, cancellationToken))
        }
        var target SyntaxNode = node
        while target is ParenthesizedExpressionSyntax parenthesized {
            target = parenthesized.Expression
        }
        var bound BoundNode? = GetBoundNodeCore(target, cancellationToken)
        if bound is BoundExpression candidate &&
            CapturedIndexArgument(candidate, expectedBlockSyntax: target) is {} capturedArgument {
            if !MatchesCapturedIndexAnchor(capturedArgument, target) {
                return SymbolInfo.None
            }
            bound = capturedArgument
        }
        for var depth = 0; depth < 16; depth++ {
            if bound is not{} current {
                break
            }
            if current is BoundExpression{LogicalCompletionOperand: {} operand} {
                bound = operand
                continue
            }
            if current is BoundNullConditionalAccessExpression hop {
                let unwrapWhenNotNull = switch hop.WhenNotNull {
                    case BoundIndirectCallExpression{
                        Target: BoundVariableExpression targetVar
                    }: !object.ReferenceEquals(targetVar.Variable, hop.Capture)
                    case BoundFunctionPointerInvocationExpression{
                        Pointer: BoundVariableExpression ptrVar
                    }: !object.ReferenceEquals(ptrVar.Variable, hop.Capture)
                    default: true
                }
                bound = if unwrapWhenNotNull { hop.WhenNotNull } else { hop.Receiver }
                continue
            }
            // An assignment answers the variable, field or property it writes, never the receiver
            // of the write (#6126). A write to a field-like event's backing field answers nothing.
            if current is BoundFieldAssignmentExpression{Field: {IsEventBackingField: true}} ||
                current is BoundFieldAccessExpression{Field: {IsEventBackingField: true}} ||
                current is BoundTupleElementAccessExpression {
                return SymbolInfo.None
            }
            if current is BoundExpression written && AssignedSymbol(written) is {} assigned {
                return SymbolInfo(assigned)
            }
            if current is BoundExpression expression &&
                (
                    current is BoundLiteralExpression ||
                        current is BoundFieldAccessExpression ||
                        current is BoundPropertyAccessExpression ||
                        current is BoundCallExpression ||
                        current is BoundConstrainedStaticCallExpression ||
                        current is BoundUserInstanceCallExpression ||
                        current is BoundBaseClassCallExpression ||
                        current is BoundBaseInterfaceCallExpression
                ) &&
                ReferencedSourceSymbol(expression) is {} widened {
                return SymbolInfo(widened)
            }
            // A constructor call answers the `init` that overload resolution chose (#6079), or the imported
            // constructor (#6177).
            if current is BoundConstructorCallExpression{SelectedConstructor: {} constructor} {
                return SymbolInfo(constructor.Function)
            }
            if current is BoundClrConstructorCallExpression clrConstruction {
                return SymbolInfo(ImportedConstructorSymbol(clrConstruction.Constructor, clrConstruction.Type))
            }
            if current is BoundImportedInstanceCallExpression{AssociatedProperty: not nil} importedPropertyCall &&
                ReferencedImportedSymbol(importedPropertyCall) is {} importedPropertySymbol {
                return SymbolInfo(importedPropertySymbol)
            }
            if current is BoundDereferenceExpression{Operand: {} derefOperand} {
                let extRefCall = derefOperand as BoundImportedCallExpression ??
                    (derefOperand as BoundBlockExpression)?.Expression as BoundImportedCallExpression
                if extRefCall != nil &&
                    (
                        extRefCall.Function.AssociatedExtensionProperty != nil ||
                            extRefCall.Function.AssociatedExtensionIndexer != nil ||
                            extRefCall.Function.IsStaticExtensionMethodCall
                    ) &&
                    ReferencedImportedSymbol(extRefCall) is {} extRefSymbol {
                    return SymbolInfo(extRefSymbol)
                }
            }
            if current is BoundBlockExpression{Expression: BoundImportedCallExpression extBlockCall} &&
                (
                    extBlockCall.Function.AssociatedExtensionProperty != nil ||
                        extBlockCall.Function.AssociatedExtensionIndexer != nil ||
                        extBlockCall.Function.IsStaticExtensionMethodCall
                ) &&
                ReferencedImportedSymbol(extBlockCall) is {} extBlockSymbol {
                return SymbolInfo(extBlockSymbol)
            }
            if current is BoundImportedCallExpression importedExtCall &&
                (
                    importedExtCall.Function.AssociatedExtensionProperty != nil ||
                        importedExtCall.Function.AssociatedExtensionIndexer != nil ||
                        importedExtCall.Function.IsStaticExtensionMethodCall
                ) &&
                ReferencedImportedSymbol(importedExtCall) is {} importedExtSymbol {
                return SymbolInfo(importedExtSymbol)
            }
            if current is BoundExpression clrAccess &&
                (
                    clrAccess is BoundClrPropertyAccessExpression ||
                        clrAccess is BoundDereferenceExpression{
                            Operand: BoundClrPropertyAccessExpression{Member: FieldInfo}
                        } ||
                        clrAccess is BoundDereferenceExpression{
                            Operand: BoundVariableExpression{
                                Variable: LocalVariableSymbol{ManagedReferenceOrigin: BoundClrPropertyAccessExpression}
                            }
                        }
                ) &&
                ReferencedImportedSymbol(clrAccess) is {} importedMemberSymbol {
                return SymbolInfo(importedMemberSymbol)
            }
            if current is BoundLiteralExpression{ImportedConstantField: not nil} importedConstLiteral &&
                ReferencedImportedSymbol(importedConstLiteral) is {} importedConstSymbol {
                return SymbolInfo(importedConstSymbol)
            }
            let accessors = GetAccessors(current.GetType())
            for getter in accessors.SymbolProperties {
                if (getter(current) is Symbol symbol and not TypeSymbol) {
                    return SymbolInfo(symbol)
                }
            }
            // No directly referenced symbol here — unwrap a same-syntax child
            // (e.g. an implicit BoundConversionExpression wrapper) and retry.
            // "Same syntax" is measured against the bound node's own syntax,
            // not the queried node: a qualified call is queried through its
            // nested CallExpressionSyntax while every bound node in the wrapper
            // chain carries the enclosing AccessorExpressionSyntax.
            var sameSyntaxChild BoundNode? = nil
            let boundSyntax = current.Syntax ?? target
            for getter in accessors.BoundNodeProperties {
                if getter(current) is BoundNode child && object.ReferenceEquals(child.Syntax, boundSyntax) {
                    sameSyntaxChild = child
                    break
                }
            }
            bound = sameSyntaxChild
        }
        // A static qualifier has no bound node of its own once the binder folds
        // the read; the folded read records the type the qualifier named.
        if index.Value.StaticQualifierTypes.TryGetValue(target, out var qualifierType) && qualifierType != nil {
            return SymbolInfo(qualifierType)
        }
        // #6217: the name of a member answers the member, as its identifier does. An inner accessor of a
        // chain (`B.C` in `A.B.C`) answers as its terminal.
        if MemberNameToken(target) is {} memberName {
            return SymbolInfo(GetTokenSymbol(memberName))
        }
        if InnerAccessorTerminal(target) is {} terminal {
            return GetSymbolInfo(terminal, cancellationToken)
        }
        return SymbolInfo.None
    }

    // #6217: the identifier of a name that names a member in an accessor chain: the right part of an
    // accessor, or a middle name of `A.B.C` (the left part of an inner accessor). The head of a chain
    // binds on its own.
    private func MemberNameToken(node SyntaxNode) SyntaxToken? {
        let identifier = if node is NameExpressionSyntax name {
            name.IdentifierToken
        } else if node is GenericNameExpressionSyntax generic {
            generic.Identifier
        } else {
            return nil
        }
        // An indexed member (`Text` in `c.Text[0]`) is the target of an index expression in the chain.
        var member SyntaxNode = node
        while member.Parent is IndexExpressionSyntax index && object.ReferenceEquals(index.Target, member) {
            member = index
        }
        if member.Parent is not AccessorExpressionSyntax accessor {
            return nil
        }
        if object.ReferenceEquals(accessor.RightPart, member) {
            return identifier
        }
        return if object.ReferenceEquals(accessor.LeftPart, member) && IsInnerAccessor(accessor) {
            identifier
        } else {
            default(SyntaxToken?)
        }
    }

    // #6217: the outermost accessor of the chain of an inner accessor (`A.B.C` for `B.C`). G# nests a chain
    // to the right, so an inner accessor has the value of the whole chain, also when its terminal is an
    // index expression that has no anchor of its own (`bag.D.Id[0]`).
    private func InnerAccessorTerminal(node SyntaxNode) ExpressionSyntax? {
        if node is not AccessorExpressionSyntax accessor || !IsInnerAccessor(accessor) {
            return nil
        }
        var outer AccessorExpressionSyntax = accessor
        while outer.Parent is AccessorExpressionSyntax parent && object.ReferenceEquals(parent.RightPart, outer) {
            outer = parent
        }
        return outer
    }

    private func IsInnerAccessor(
        accessor AccessorExpressionSyntax
    ) bool -> accessor.Parent is AccessorExpressionSyntax outer &&
        object.ReferenceEquals(outer.RightPart, accessor)

    /// Returns the type of the expression at [`node`](paramref) — the
    /// counterpart of Roslyn's `GetTypeInfo`. The outermost bound node's
    /// type is reported, so implicit conversions yield the converted type.
    /// @param node The syntax node to resolve.
    /// @param cancellationToken Cancels index construction on first use.
    /// @returns The resolution result; (cref:TypeInfo.Type) is null for non-expressions.
    func GetTypeInfo(node SyntaxNode, cancellationToken CancellationToken = default(CancellationToken)) TypeInfo {
        if !compilation.IsActive(node) {
            return TypeInfo.None
        }
        using let overlayScope = compilation.EnterSymbolOverlay()
        let info = GetTypeInfoCore(node, cancellationToken)
        return TypeInfo(compilation.MaterializeTypeForCaller(info.Type))
    }

    private func GetTypeInfoCore(node SyntaxNode, cancellationToken CancellationToken) TypeInfo {
        if GetBoundNodeCore(node, cancellationToken) is BoundExpression expression {
            return TypeInfo((CapturedIndexArgument(expression, expectedBlockSyntax: node) ?? expression).Type)
        }
        if node is AssignmentExpressionSyntax assignment &&
            assignment.IdentifierToken.Kind == SyntaxKind.UnderscoreKeyword &&
            GetBoundNodeCore(node, cancellationToken) is BoundVariableDeclaration declaration {
            return TypeInfo(declaration.Variable.Type)
        }
        if node is DefinedExpressionSyntax {
            return TypeInfo(TypeSymbol.Bool)
        }
        // #6217: the name of a member has the type of the member read, and an inner accessor the type of its
        // terminal.
        if MemberNameToken(node) is {} memberName {
            // The read keeps its narrowing: a null assertion that the binder adds carries the narrowed type.
            return if FindReferencedNode(memberName) is {} read && GetTokenSymbol(memberName) != nil {
                TypeInfo(read.Type)
            } else {
                TypeInfo.None
            }
        }
        if InnerAccessorTerminal(node) is {} terminal {
            return GetTypeInfoCore(terminal, cancellationToken)
        }
        return TypeInfo.None
    }

    /// Reads the actual binder's closed type-receiver decision at an original
    /// member boundary. No scope rebuilding, member reselection or AST adaptation.
    internal func TryGetStaticTypeQualifier(
        root AccessorExpressionSyntax,
        member ExpressionSyntax,
        out type TypeSymbol?,
        out qualifier ExpressionSyntax?,
        out read BoundExpression?
    ) bool {
        type = nil
        qualifier = nil
        read = nil
        if !object.ReferenceEquals(root.SyntaxTree, syntaxTree) ||
            !object.ReferenceEquals(member.SyntaxTree, syntaxTree) {
            return false
        }
        var current SyntaxNode = member
        while !object.ReferenceEquals(current, root) {
            if current.Parent is AccessorExpressionSyntax accessor &&
                (
                    object.ReferenceEquals(accessor.LeftPart, current) ||
                        object.ReferenceEquals(accessor.RightPart, current)
                ) {
                current = accessor
            } else if current.Parent is IndexExpressionSyntax parentIndex &&
                object.ReferenceEquals(parentIndex.Target, current) {
                current = parentIndex
            } else {
                return false
            }
        }
        if !index.Value.StaticQualifierReads.TryGetValue(member, out var selected) ||
            selected == nil ||
            selected.StaticQualifierType == nil ||
            selected.StaticQualifierSyntax == nil {
            return false
        }
        type = selected.StaticQualifierType
        qualifier = selected.StaticQualifierSyntax
        read = selected
        return true
    }

    private data class BoundNodeAccessors(
        SymbolProperties [](BoundNode) -> object?,
        BoundNodeProperties [](BoundNode) -> object?
    ) : IEquatable[BoundNodeAccessors] { }

    /// Builds the index once. Concurrent first readers wait for that one build (ADR-0212 §8).
    /// A reader's token cancels only its wait; the build runs under the compilation's lifetime token.
    /// A cancelled build publishes nothing, so a failed attempt is never cached.
    private class IndexCell {
        private let gate SemaphoreSlim = SemaphoreSlim(1, 1)
        private let getGeneration Func[int64]
        private let build Func[CancellationToken, SemanticModel.Index]
        private var value SemanticModel.Index?
        private var valueGeneration int64 = -1

        internal init(getGeneration Func[int64], build Func[CancellationToken, SemanticModel.Index]) {
            this.getGeneration = getGeneration
            this.build = build
        }

        internal prop Value SemanticModel.Index -> Get(default(CancellationToken))

        internal func Get(cancellationToken CancellationToken) SemanticModel.Index {
            let published = Volatile.Read[SemanticModel.Index?](&this.value)
            let publishedGeneration = Volatile.Read(&this.valueGeneration)
            if published is {} existing && publishedGeneration == getGeneration() {
                return existing
            }
            gate.Wait(cancellationToken)
            try {
                while true {
                    let generation = getGeneration()
                    if value != nil && valueGeneration == generation {
                        return value!!
                    }
                    let built = build(cancellationToken)
                    if getGeneration() != generation {
                        value = nil
                        continue
                    }
                    Volatile.Write(&this.valueGeneration, generation)
                    Volatile.Write[SemanticModel.Index?](&this.value, built)
                    return built
                }
            } finally {
                gate.Release()
            }
        }

        internal func PublishUpdated(expected SemanticModel.Index, updated SemanticModel.Index) {
            Interlocked.CompareExchange[SemanticModel.Index?](&this.value, updated, expected)
        }
    }

    private class Index {
        internal init(
            boundBySyntax Dictionary[SyntaxNode, BoundNode],
            declaredBySyntax Dictionary[SyntaxNode, Symbol],
            staticQualifierReads Dictionary[SyntaxNode, BoundExpression?],
            logicalCompletions Dictionary[BoundExpression, BoundExpression?],
            staticQualifierTypes Dictionary[SyntaxNode, TypeSymbol?],
            failedCalls Dictionary[SyntaxNode, BoundErrorExpression],
            typeClauseTokens Dictionary[SyntaxToken, TypeSymbol],
            localDeclarations ImmutableArray[(Anchor SyntaxNode, Local Symbol)],
            localDeclarationsByName Dictionary[string, ImmutableArray[(Anchor SyntaxNode, Local Symbol)]],
            typesByIdentifier Dictionary[SyntaxToken, Symbol],
            typesByPartStart Dictionary[int32, Symbol],
            reusedBodies ImmutableDictionary[SyntaxNode, FunctionSymbol]? = nil,
            reusedStaticInits ImmutableDictionary[SyntaxNode, StructSymbol]? = nil,
            hasReusedTopLevelStatements bool = false
        ) {
            BoundBySyntax = boundBySyntax
            DeclaredBySyntax = declaredBySyntax
            StaticQualifierReads = staticQualifierReads
            LogicalCompletions = logicalCompletions
            StaticQualifierTypes = staticQualifierTypes
            FailedCalls = failedCalls
            TypeClauseTokens = typeClauseTokens
            LocalDeclarations = localDeclarations
            LocalDeclarationsByName = localDeclarationsByName
            TypesByIdentifier = typesByIdentifier
            TypesByPartStart = typesByPartStart
            ReusedBodies = reusedBodies
            ReusedStaticInits = reusedStaticInits
            HasReusedTopLevelStatements = hasReusedTopLevelStatements
        }

        internal prop BoundBySyntax Dictionary[SyntaxNode, BoundNode] {
            get;
        }
        internal prop DeclaredBySyntax Dictionary[SyntaxNode, Symbol] {
            get;
        }
        internal prop StaticQualifierReads Dictionary[SyntaxNode, BoundExpression?] {
            get;
        }
        internal prop LogicalCompletions Dictionary[BoundExpression, BoundExpression?] {
            get;
        }
        internal prop StaticQualifierTypes Dictionary[SyntaxNode, TypeSymbol?] {
            get;
        }
        internal prop FailedCalls Dictionary[SyntaxNode, BoundErrorExpression] {
            get;
        }
        internal prop TypeClauseTokens Dictionary[SyntaxToken, TypeSymbol] {
            get;
        }
        internal prop LocalDeclarations ImmutableArray[(Anchor SyntaxNode, Local Symbol)] {
            get;
        }
        internal prop LocalDeclarationsByName Dictionary[string, ImmutableArray[(Anchor SyntaxNode, Local Symbol)]] {
            get;
        }
        internal prop TypesByIdentifier Dictionary[SyntaxToken, Symbol] {
            get;
        }
        internal prop TypesByPartStart Dictionary[int32, Symbol] {
            get;
        }
        internal prop ReusedBodies ImmutableDictionary[SyntaxNode, FunctionSymbol]? {
            get;
        }
        internal prop ReusedStaticInits ImmutableDictionary[SyntaxNode, StructSymbol]? {
            get;
        }
        internal prop HasReusedTopLevelStatements bool {
            get;
        }
    }

    /// Records the outermost bound node per syntax node (first-win in a
    /// pre-order walk) and harvests local/pattern variable declarations from
    /// symbol-valued bound-node properties.
    private class IndexingWalker : BoundSemanticTreeWalker {
        private let tree SyntaxTree
        private let boundBySyntax Dictionary[SyntaxNode, BoundNode]
        private let declaredBySyntax Dictionary[SyntaxNode, Symbol]
        private let staticQualifierReads Dictionary[SyntaxNode, BoundExpression?]
        private let logicalCompletions Dictionary[BoundExpression, BoundExpression?]
        private let staticQualifierTypes Dictionary[SyntaxNode, TypeSymbol?]
        private let failedCalls Dictionary[SyntaxNode, BoundErrorExpression]
        // A failed call can be reached as an inner failed call and as a failed argument of the call
        // around it; each is walked once, so nested failures stay linear.
        private let walkedFailures HashSet[BoundErrorExpression] = HashSet[BoundErrorExpression](
            ReferenceEqualityComparer.Instance
        )

        init(
            tree SyntaxTree,
            boundBySyntax Dictionary[SyntaxNode, BoundNode],
            declaredBySyntax Dictionary[SyntaxNode, Symbol],
            staticQualifierReads Dictionary[SyntaxNode, BoundExpression?],
            logicalCompletions Dictionary[BoundExpression, BoundExpression?],
            staticQualifierTypes Dictionary[SyntaxNode, TypeSymbol?],
            failedCalls Dictionary[SyntaxNode, BoundErrorExpression]
        ) {
            this.tree = tree
            this.boundBySyntax = boundBySyntax
            this.declaredBySyntax = declaredBySyntax
            this.staticQualifierReads = staticQualifierReads
            this.logicalCompletions = logicalCompletions
            this.staticQualifierTypes = staticQualifierTypes
            this.failedCalls = failedCalls
        }

        override func Visit(node BoundNode?) {
            Record(node)
            base.Visit(node)
        }

        override func VisitStatement(node BoundStatement?) {
            Record(node)
            base.VisitStatement(node)
        }

        override func VisitExpression(node BoundExpression?) {
            if node?.NamedArgumentSource is {} source {
                VisitExpression(source)
                return
            }
            // The temporary of an `in` argument is the binder's own and shares the argument's syntax,
            // so the value it holds answers for that syntax.
            if node != nil && OverloadResolver.TryGetImplicitInSpilledValue(node, out var spilled) {
                VisitExpression(spilled)
                return
            }
            Record(node)
            base.VisitExpression(node)
            // The walker treats a function literal as a leaf. Its body is walked here for the
            // declarations it holds (a literal's parameters and locals) and for anchoring: syntax
            // inside a literal answers its bound node as in a function body (#6149).
            if node is BoundFunctionLiteralExpression literal {
                // A function literal declares its function (#6079). The bound literal has no syntax of its
                // own; its body block does.
                let literalSyntax SyntaxNode? = if literal.Syntax is FunctionLiteralExpressionSyntax own {
                    own
                } else if literal.Body.Syntax is BlockStatementSyntax{Parent: FunctionLiteralExpressionSyntax parent} {
                    parent
                } else {
                    default(SyntaxNode?)
                }
                if literalSyntax != nil &&
                    object.ReferenceEquals(literalSyntax.SyntaxTree, tree) &&
                    !declaredBySyntax.ContainsKey(literalSyntax) {
                    declaredBySyntax.Add(literalSyntax, literal.Function)
                }
                // A parameter the body never reads is not reached through the body.
                for parameter in literal.Function.Parameters {
                    SemanticModel.RecordDeclarations(parameter, tree, declaredBySyntax)
                }
                // The body of an expression-bodied literal (`() -> c.N`) is a block whose statements
                // (a `return`, or an expression statement and a `return` for a void body) the binder
                // anchors at the expression. The expression answers, not those statements, so they
                // are walked without being recorded; their children are recorded as usual.
                if literal.Body is BoundBlockStatement{Syntax: ExpressionSyntax bodySyntax} block {
                    for statement in block.Statements {
                        if object.ReferenceEquals(statement.Syntax, bodySyntax) {
                            base.VisitStatement(statement)
                        } else {
                            VisitStatement(statement)
                        }
                    }
                } else {
                    VisitStatement(literal.Body)
                }
            }
        }

        protected override func VisitTryStatement(node BoundTryStatement) {
            // A catch variable the handler never reads is not reached through the handler.
            for clause in node.CatchClauses {
                if clause.Variable is {} caught {
                    SemanticModel.RecordDeclarations(caught, tree, declaredBySyntax)
                }
            }
            if !node.FailedCatchFilters.IsDefaultOrEmpty {
                for failedFilter in node.FailedCatchFilters {
                    RecordFailedCall(failedFilter)
                }
            }
            base.VisitTryStatement(node)
        }

        override func VisitPattern(node BoundPattern?) {
            Record(node)
            base.VisitPattern(node)
        }

        private func Record(node BoundNode?) {
            if node == nil || node.IsNamedArgumentScaffolding || node.NamedArgumentSource != nil {
                return
            }
            if node.Syntax is {} syntax &&
                object.ReferenceEquals(syntax.SyntaxTree, tree) &&
                !boundBySyntax.ContainsKey(syntax) {
                boundBySyntax.Add(syntax, node)
            }
            if node is BoundExpression{LogicalCompletionOperand: {} operand} completion &&
                operand.Syntax is {} origin &&
                object.ReferenceEquals(origin.SyntaxTree, tree) {
                if !logicalCompletions.TryGetValue(operand, out var existingCompletion) {
                    logicalCompletions.Add(operand, completion)
                } else if !object.ReferenceEquals(existingCompletion, completion) {
                    logicalCompletions[operand] = nil
                }
            }
            if node is BoundExpression{StaticMemberSyntax: {} member, StaticQualifierType: not nil} expression &&
                object.ReferenceEquals(member.SyntaxTree, tree) {
                if !staticQualifierReads.TryGetValue(member, out var existing) {
                    staticQualifierReads.Add(member, expression)
                } else if !object.ReferenceEquals(existing, expression) {
                    // Multiple distinct reads for one boundary are not authority.
                    staticQualifierReads[member] = nil
                }
            }
            if node is BoundExpression{StaticQualifierSyntax: {} qualifier, StaticQualifierType: {} qualifierType} &&
                object.ReferenceEquals(qualifier.SyntaxTree, tree) {
                if !staticQualifierTypes.TryGetValue(qualifier, out var existingType) {
                    staticQualifierTypes.Add(qualifier, qualifierType)
                } else if !object.ReferenceEquals(existingType, qualifierType) {
                    // Reads that disagree on the qualifier's type are not authority.
                    staticQualifierTypes[qualifier] = nil
                }
            }
            if node is BoundErrorExpression error {
                RecordFailedCall(error)
            }
            // A member function value called through a receiver (`c.G(x)`) is loaded without an
            // anchor of its own and inherits the call's; the binder names the call's identifier
            // (#6189).
            if node is BoundExpression{CalleeIdentifier: {} identifier} load &&
                object.ReferenceEquals(identifier.SyntaxTree, tree) &&
                !boundBySyntax.ContainsKey(identifier) {
                boundBySyntax.Add(identifier, load)
            }
            // A variable declared at an identifier the symbol does not remember (an element of a
            // destructured lambda parameter or of a tuple `for`) is anchored by the declaration
            // node the binder built for it.
            if node is BoundVariableDeclaration{Variable: {} declared, Syntax: SyntaxToken anchor} &&
                object.ReferenceEquals(anchor.SyntaxTree, tree) &&
                !declaredBySyntax.ContainsKey(anchor) {
                declaredBySyntax.Add(anchor, declared)
            }
            for getter in SemanticModel.GetAccessors(node.GetType()).SymbolProperties {
                if getter(node) is Symbol symbol {
                    SemanticModel.RecordDeclarations(symbol, tree, declaredBySyntax)
                }
            }
        }

        private func RecordFailedCall(error BoundErrorExpression) {
            if !walkedFailures.Add(error) {
                return
            }
            // The receiver of a member access or a call that did not bind keeps its own anchors
            // (#6127, #6151), and so do the arguments of a call that did not bind (#6150) and the
            // operands of an operator expression that did not bind (#6187).
            if !error.FailedArguments.IsDefaultOrEmpty {
                for argument in error.FailedArguments {
                    VisitExpression(argument)
                }
            }
            if !error.FailedOperands.IsDefaultOrEmpty {
                for operand in error.FailedOperands {
                    VisitExpression(operand)
                }
            }
            if !error.FailedPatterns.IsDefaultOrEmpty {
                for pattern in error.FailedPatterns {
                    VisitPattern(pattern)
                }
            }
            if !error.FailedStatements.IsDefaultOrEmpty {
                for statement in error.FailedStatements {
                    VisitStatement(statement)
                }
            }
            if error.FailedReceiver is {} receiver {
                VisitExpression(receiver)
                if error.FailedReceiverSyntax is {} receiverSyntax &&
                    object.ReferenceEquals(receiverSyntax.SyntaxTree, tree) &&
                    !boundBySyntax.ContainsKey(receiverSyntax) {
                    boundBySyntax.Add(receiverSyntax, receiver)
                }
            }
            // The callee of a failed call through a function value is anchored at its identifier (#6189).
            if error.FailedCallee is {} callee {
                VisitExpression(callee)
            }
            if error.CallSyntax is {} callSyntax &&
                (!error.MemberGroup.IsDefaultOrEmpty || !error.ConstructorGroup.IsDefaultOrEmpty) &&
                object.ReferenceEquals(callSyntax.SyntaxTree, tree) {
                failedCalls.TryAdd(callSyntax, error)
            }
            if !error.FailedChildren.IsDefaultOrEmpty {
                for child in error.FailedChildren {
                    RecordFailedCall(child)
                }
            }
        }
    }

    private class TreeBucket {
        internal let DeclaredBySyntax List[(Syntax SyntaxNode, Symbol Symbol)] = List[
            (Syntax SyntaxNode, Symbol Symbol)
        ]()
        internal let TypeClauseTokens List[(Token SyntaxToken, Type TypeSymbol)] = List[
            (Token SyntaxToken, Type TypeSymbol)
        ]()
        internal let StructsByIdentifier List[(Token SyntaxToken, Symbol Symbol)] = List[
            (Token SyntaxToken, Symbol Symbol)
        ]()
        internal let Functions List[(Function FunctionSymbol, Body BoundBlockStatement)] = List[
            (Function FunctionSymbol, Body BoundBlockStatement)
        ]()
        internal let StaticInitializerStructs List[StructSymbol] = List[StructSymbol]()
        internal var ReusedBodies ImmutableDictionary[SyntaxNode, FunctionSymbol]?
        internal var ReusedStaticInits ImmutableDictionary[SyntaxNode, StructSymbol]?
        internal var HasReusedTopLevelStatements bool
    }

    private class CompilationTreePartition {
        internal init(
            generation int64,
            globalScope BoundGlobalScope,
            packagesByName Dictionary[string, PackageSymbol],
            trees Dictionary[SyntaxTree, TreeBucket],
            unanchoredFunctions List[(Function FunctionSymbol, Body BoundBlockStatement)],
            partialStructs List[StructSymbol],
            partialInterfaces List[InterfaceSymbol]
        ) {
            Generation = generation
            GlobalScope = globalScope
            PackagesByName = packagesByName
            Trees = trees
            UnanchoredFunctions = unanchoredFunctions
            PartialStructs = partialStructs
            PartialInterfaces = partialInterfaces
        }

        internal prop Generation int64 {
            get;
        }
        internal prop GlobalScope BoundGlobalScope {
            get;
        }
        internal prop PackagesByName Dictionary[string, PackageSymbol] {
            get;
        }
        internal prop Trees Dictionary[SyntaxTree, TreeBucket] {
            get;
        }
        internal prop UnanchoredFunctions List[(Function FunctionSymbol, Body BoundBlockStatement)] {
            get;
        }
        internal prop PartialStructs List[StructSymbol] {
            get;
        }
        internal prop PartialInterfaces List[InterfaceSymbol] {
            get;
        }
    }

    shared {
        /// Cached, per-bound-node-type accessors for public instance properties
        /// whose values are (cref:Symbol)s or nested (cref:BoundNode)s.
        /// Mirrors the cached child-accessor pattern used by
        /// (cref:SyntaxNode.GetChildren).
        private let AccessorCache ConcurrentDictionary[Type, BoundNodeAccessors] = ConcurrentDictionary[
            Type,
            BoundNodeAccessors
        ]()

        private func BuildIndex(
            compilation Compilation,
            tree SyntaxTree,
            cancellationToken CancellationToken
        ) SemanticModel
            .Index {
            let boundBySyntax = Dictionary[SyntaxNode, BoundNode](ReferenceEqualityComparer.Instance)
            let declaredBySyntax = Dictionary[SyntaxNode, Symbol](ReferenceEqualityComparer.Instance)
            let staticQualifierReads = Dictionary[SyntaxNode, BoundExpression?](ReferenceEqualityComparer.Instance)
            let logicalCompletions = Dictionary[BoundExpression, BoundExpression?](ReferenceEqualityComparer.Instance)
            let staticQualifierTypes = Dictionary[SyntaxNode, TypeSymbol?](ReferenceEqualityComparer.Instance)
            // The binds take the compilation's build gate themselves, so they finish before this thread holds it.
            let program = compilation.GetBoundProgram(cancellationToken)
            let globalScope = compilation.GetGlobalScope(cancellationToken)
            // The walk reads symbols that ReplaceSyntaxTree re-points, so it holds the gate (ADR-0212 §8).
            compilation.EnterBuildGate(cancellationToken)
            try {
                using let overlayScope = compilation.EnterSymbolOverlay()
                return BuildIndex_Locked(
                    compilation,
                    tree,
                    program,
                    globalScope,
                    boundBySyntax,
                    declaredBySyntax,
                    staticQualifierReads,
                    logicalCompletions,
                    staticQualifierTypes
                )
            } finally {
                compilation.ExitBuildGate()
            }
        }

        private let ProgramPartitions ConditionalWeakTable[
            BoundProgram,
            CompilationTreePartition
        ] = ConditionalWeakTable[BoundProgram, CompilationTreePartition]()

        private func GetOrBuildPartition_Locked(
            compilation Compilation,
            program BoundProgram,
            globalScope BoundGlobalScope
        ) CompilationTreePartition {
            let generation = compilation.BindingGeneration
            if ProgramPartitions.TryGetValue(program, out var cached) &&
                cached.Generation == generation &&
                object.ReferenceEquals(cached.GlobalScope, globalScope) {
                return cached
            }
            CompilationMeasurements.Count("semantic-model.partition-builds")
            let trees = Dictionary[SyntaxTree, TreeBucket](ReferenceEqualityComparer.Instance)
            let GetBucket = func(targetTree SyntaxTree) TreeBucket {
                if !trees.TryGetValue(targetTree, out var bucket) {
                    bucket = TreeBucket()
                    trees.Add(targetTree, bucket)
                }
                return bucket
            }
            for symbol in EnumerateDeclaredSymbols(program, globalScope) {
                for declaration in symbol.DeclaringSyntaxNodes {
                    GetBucket(declaration.SyntaxTree).DeclaredBySyntax.Add((declaration, symbol))
                }
                if symbol is TypeAliasSymbol{Declaration: {} aliasDeclaration} {
                    GetBucket(aliasDeclaration.SyntaxTree).DeclaredBySyntax.Add((aliasDeclaration, symbol))
                }
                if symbol is EventSymbol{Declaration: {} eventDeclaration} && !eventDeclaration.Identifier.IsMissing {
                    GetBucket(eventDeclaration.Identifier.SyntaxTree).DeclaredBySyntax.Add(
                        (eventDeclaration.Identifier, symbol)
                    )
                }
            }
            for import_ in globalScope.Imports {
                if import_.Declaration is {} importDeclaration {
                    GetBucket(importDeclaration.SyntaxTree).DeclaredBySyntax.Add((importDeclaration, import_))
                }
            }
            let packagesByName = Dictionary[string, PackageSymbol](StringComparer.Ordinal)
            for package_ in globalScope.Packages {
                if package_.Declaration != nil {
                    packagesByName.TryAdd(package_.Name, package_)
                }
            }
            SemanticModel.RecordAllTypeClauses(
                globalScope,
                (token SyntaxToken, named TypeSymbol) -> GetBucket(token.SyntaxTree).TypeClauseTokens.Add(
                    (token, named)
                )
            )
            let partialStructs = List[StructSymbol]()
            var reusedStaticInitsByTree Dictionary[SyntaxTree, ImmutableDictionary[SyntaxNode, StructSymbol].Builder]? =
            nil
            for declaredStruct in program.Structs {
                if declaredStruct.Declaration is {} structDeclaration {
                    GetBucket(structDeclaration.Identifier.SyntaxTree).StructsByIdentifier.Add(
                        (structDeclaration.Identifier, declaredStruct)
                    )
                    if !structDeclaration.PartialPartLocations.IsDefaultOrEmpty {
                        partialStructs.Add(declaredStruct)
                    }
                    if !declaredStruct.StaticInitializerStatements.IsDefaultOrEmpty {
                        GetBucket(structDeclaration.Identifier.SyntaxTree).StaticInitializerStructs.Add(declaredStruct)
                        if structDeclaration.SharedBlock?.InitBlocks is {} initBlocks && !initBlocks.IsDefaultOrEmpty {
                            for initBlock in initBlocks {
                                let initTree = initBlock.SyntaxTree
                                var hasCurrentTreeStmt = false
                                for stmt in declaredStruct.StaticInitializerStatements {
                                    if stmt.Syntax is {} stmtSyntax &&
                                        object.ReferenceEquals(stmtSyntax.SyntaxTree, initTree) {
                                        hasCurrentTreeStmt = true
                                        break
                                    }
                                }
                                if !hasCurrentTreeStmt {
                                    reusedStaticInitsByTree ??= Dictionary[
                                        SyntaxTree,
                                        ImmutableDictionary[SyntaxNode, StructSymbol].Builder
                                    ](ReferenceEqualityComparer.Instance)
                                    if !reusedStaticInitsByTree.TryGetValue(initTree, out var staticInitBuilder) {
                                        staticInitBuilder = ImmutableDictionary.CreateBuilder[SyntaxNode, StructSymbol](
                                            ReferenceEqualityComparer.Instance
                                        )
                                        reusedStaticInitsByTree.Add(initTree, staticInitBuilder)
                                    }
                                    staticInitBuilder[initBlock] = declaredStruct
                                }
                            }
                        }
                    }
                }
            }
            let partialInterfaces = List[InterfaceSymbol]()
            for declaredInterface in program.Interfaces {
                if declaredInterface.Declaration is {} interfaceDeclaration {
                    GetBucket(interfaceDeclaration.Identifier.SyntaxTree).StructsByIdentifier.Add(
                        (interfaceDeclaration.Identifier, declaredInterface)
                    )
                    if !interfaceDeclaration.PartialPartLocations.IsDefaultOrEmpty {
                        partialInterfaces.Add(declaredInterface)
                    }
                }
            }
            let unanchoredFunctions = List[(Function FunctionSymbol, Body BoundBlockStatement)]()
            let delta = program.DeltaSnapshot
            var reusedBodiesByTree Dictionary[SyntaxTree, ImmutableDictionary[SyntaxNode, FunctionSymbol].Builder]? =
            nil
            for (function, body) in program.Functions {
                if delta != nil &&
                    body.Syntax is {} bodySyntax &&
                    delta.Descriptors.TryGetValue(function, out var descriptor) &&
                    descriptor.GetCurrentBodySyntax() is {} currentBody &&
                    !object.ReferenceEquals(bodySyntax.SyntaxTree, currentBody.SyntaxTree) {
                    let currentTree = currentBody.SyntaxTree
                    reusedBodiesByTree ??= Dictionary[
                        SyntaxTree,
                        ImmutableDictionary[SyntaxNode, FunctionSymbol].Builder
                    ](ReferenceEqualityComparer.Instance)
                    if !reusedBodiesByTree.TryGetValue(currentTree, out var bodyBuilder) {
                        bodyBuilder = ImmutableDictionary.CreateBuilder[SyntaxNode, FunctionSymbol](
                            ReferenceEqualityComparer.Instance
                        )
                        reusedBodiesByTree.Add(currentTree, bodyBuilder)
                    }
                    bodyBuilder[currentBody] = function
                    continue
                }
                if function.Declaration is {} declaration {
                    GetBucket(declaration.SyntaxTree).Functions.Add((function, body))
                } else {
                    unanchoredFunctions.Add((function, body))
                }
            }
            if reusedBodiesByTree != nil {
                for pair in reusedBodiesByTree {
                    GetBucket(pair.Key).ReusedBodies = pair.Value.ToImmutable()
                }
            }
            if reusedStaticInitsByTree != nil {
                for pair in reusedStaticInitsByTree {
                    GetBucket(pair.Key).ReusedStaticInits = pair.Value.ToImmutable()
                }
            }
            if globalScope.EntryPoint is {Declaration: nil} {
                for syntaxTreeItem in compilation.SyntaxTrees {
                    if TreeHasReusedTopLevelStatements(syntaxTreeItem, globalScope, program) {
                        GetBucket(syntaxTreeItem).HasReusedTopLevelStatements = true
                    }
                }
            }
            let built = CompilationTreePartition(
                generation,
                globalScope,
                packagesByName,
                trees,
                unanchoredFunctions,
                partialStructs,
                partialInterfaces
            )
            ProgramPartitions.AddOrUpdate(program, built)
            return built
        }

        private func BuildSingleTreePartitionForPrefix(
            compilation Compilation,
            tree SyntaxTree,
            program BoundProgram,
            globalScope BoundGlobalScope
        ) CompilationTreePartition {
            let treeIndex = globalScope.GetOrBuildTreeIndex()
            let members = globalScope.GetTreeMembers(tree)
            let bucket = TreeBucket()
            let recordSymbol = func(symbol Symbol) {
                for declaration in symbol.DeclaringSyntaxNodes {
                    if object.ReferenceEquals(declaration.SyntaxTree, tree) {
                        bucket.DeclaredBySyntax.Add((declaration, symbol))
                    }
                }
                if symbol is TypeAliasSymbol{Declaration: {} aliasDeclaration} &&
                    object.ReferenceEquals(aliasDeclaration.SyntaxTree, tree) {
                    bucket.DeclaredBySyntax.Add((aliasDeclaration, symbol))
                }
                if symbol is EventSymbol{Declaration: {} eventDeclaration} &&
                    !eventDeclaration.Identifier.IsMissing &&
                    object.ReferenceEquals(eventDeclaration.Identifier.SyntaxTree, tree) {
                    bucket.DeclaredBySyntax.Add((eventDeclaration.Identifier, symbol))
                }
            }
            let seenFunctions = HashSet[FunctionSymbol](ReferenceEqualityComparer.Instance)
            for fn in members.Functions.Concat(members.BodyFunctions) {
                if seenFunctions.Add(fn) {
                    recordSymbol(fn)
                    for p in fn.Parameters {
                        recordSymbol(p)
                    }
                }
            }
            for variable in members.Variables {
                recordSymbol(variable)
            }
            for enumSym in members.Enums {
                recordSymbol(enumSym)
            }
            for delSym in members.Delegates {
                recordSymbol(delSym)
            }
            for aliasSym in members.TypeAliases {
                recordSymbol(aliasSym)
            }
            let seenInterfaces = HashSet[InterfaceSymbol](ReferenceEqualityComparer.Instance)
            for ifaceSym in members.Interfaces.Concat(members.MemberBearingInterfaces) {
                if seenInterfaces.Add(ifaceSym) {
                    recordSymbol(ifaceSym)
                    for prop in ifaceSym.Properties {
                        recordSymbol(prop)
                        for p in prop.Parameters {
                            recordSymbol(p)
                        }
                    }
                    for ev in ifaceSym.Events {
                        recordSymbol(ev)
                    }
                    for field in ifaceSym.StaticFields.Concat(ifaceSym.ConstFields) {
                        recordSymbol(field)
                    }
                    if ifaceSym.Declaration is {} ifaceDecl &&
                        object.ReferenceEquals(ifaceDecl.Identifier.SyntaxTree, tree) {
                        bucket.StructsByIdentifier.Add((ifaceDecl.Identifier, ifaceSym))
                    }
                }
            }
            let seenStructs = HashSet[StructSymbol](ReferenceEqualityComparer.Instance)
            for structSym in members
                .Structs
                .Concat(members.MemberBearingStructs)
                .Concat(members.StaticInitializerStructs) {
                if seenStructs.Add(structSym) {
                    SymbolContainment.AnchorMembers(structSym)
                    recordSymbol(structSym)
                    for prop in structSym.Properties.Concat(structSym.StaticProperties) {
                        recordSymbol(prop)
                        for p in prop.Parameters {
                            recordSymbol(p)
                        }
                    }
                    for ev in structSym.Events.Concat(structSym.StaticEvents) {
                        recordSymbol(ev)
                    }
                    for field in structSym.Fields.Concat(structSym.StaticFields).Concat(structSym.ConstFields) {
                        recordSymbol(field)
                    }
                    if structSym.Declaration is {} structDecl {
                        if object.ReferenceEquals(structDecl.Identifier.SyntaxTree, tree) {
                            bucket.StructsByIdentifier.Add((structDecl.Identifier, structSym))
                        }
                        if !structSym.StaticInitializerStatements.IsDefaultOrEmpty {
                            bucket.StaticInitializerStructs.Add(structSym)
                        }
                    }
                }
            }
            for imp in members.Imports {
                if imp.Declaration is {} impDecl && object.ReferenceEquals(impDecl.SyntaxTree, tree) {
                    bucket.DeclaredBySyntax.Add((impDecl, imp))
                }
            }
            let packagesByName = Dictionary[string, PackageSymbol](StringComparer.Ordinal)
            for package_ in globalScope.Packages {
                if package_.Declaration != nil {
                    packagesByName.TryAdd(package_.Name, package_)
                }
            }
            SemanticModel.RecordTreeTypeClauses(
                members,
                tree,
                (token SyntaxToken, named TypeSymbol) -> bucket.TypeClauseTokens.Add((token, named))
            )
            var reusedBodies ImmutableDictionary[SyntaxNode, FunctionSymbol].Builder? = nil
            for fn in seenFunctions {
                if program.Functions.TryGetValue(fn, out var body) {
                    if body.Syntax is {} bodySyntax && !object.ReferenceEquals(bodySyntax.SyntaxTree, tree) {
                        if program.DeltaSnapshot is {} delta &&
                            delta.Descriptors.TryGetValue(fn, out var descriptor) &&
                            descriptor.GetCurrentBodySyntax() is {} currentBody &&
                            object.ReferenceEquals(currentBody.SyntaxTree, tree) {
                            reusedBodies ??= ImmutableDictionary.CreateBuilder[SyntaxNode, FunctionSymbol](
                                ReferenceEqualityComparer.Instance
                            )
                            reusedBodies[currentBody] = fn
                        }
                        continue
                    }
                    bucket.Functions.Add((fn, body))
                }
            }
            bucket.ReusedBodies = reusedBodies?.ToImmutable()
            var reusedStaticInits ImmutableDictionary[SyntaxNode, StructSymbol].Builder? = nil
            for structSym in bucket.StaticInitializerStructs {
                if structSym.Declaration?.SharedBlock?.InitBlocks is {} initBlocks && !initBlocks.IsDefaultOrEmpty {
                    var hasCurrentTreeStmt = false
                    for stmt in structSym.StaticInitializerStatements {
                        if stmt.Syntax is {} stmtSyntax && object.ReferenceEquals(stmtSyntax.SyntaxTree, tree) {
                            hasCurrentTreeStmt = true
                            break
                        }
                    }
                    if !hasCurrentTreeStmt {
                        for initBlock in initBlocks {
                            if object.ReferenceEquals(initBlock.SyntaxTree, tree) {
                                reusedStaticInits ??= ImmutableDictionary.CreateBuilder[SyntaxNode, StructSymbol](
                                    ReferenceEqualityComparer.Instance
                                )
                                reusedStaticInits[initBlock] = structSym
                            }
                        }
                    }
                }
            }
            bucket.ReusedStaticInits = reusedStaticInits?.ToImmutable()
            bucket.HasReusedTopLevelStatements = TreeHasReusedTopLevelStatements(tree, globalScope, program)
            let unanchoredFunctions = List[(Function FunctionSymbol, Body BoundBlockStatement)]()
            if globalScope.EntryPoint is {} entry &&
                entry.Declaration == nil &&
                program.Functions.TryGetValue(entry, out var entryBody) {
                unanchoredFunctions.Add((entry, entryBody))
            }
            let partialStructs = List[StructSymbol](treeIndex.PartialStructs)
            let partialInterfaces = List[InterfaceSymbol](treeIndex.PartialInterfaces)
            let trees = Dictionary[SyntaxTree, TreeBucket](1, ReferenceEqualityComparer.Instance)
            trees.Add(tree, bucket)
            return CompilationTreePartition(
                compilation.BindingGeneration,
                globalScope,
                packagesByName,
                trees,
                unanchoredFunctions,
                partialStructs,
                partialInterfaces
            )
        }

        private func BuildIndex_Locked(
            compilation Compilation,
            tree SyntaxTree,
            program BoundProgram,
            globalScope BoundGlobalScope,
            boundBySyntax Dictionary[SyntaxNode, BoundNode],
            declaredBySyntax Dictionary[SyntaxNode, Symbol],
            staticQualifierReads Dictionary[SyntaxNode, BoundExpression?],
            logicalCompletions Dictionary[BoundExpression, BoundExpression?],
            staticQualifierTypes Dictionary[SyntaxNode, TypeSymbol?]
        ) SemanticModel
            .Index {
            let partition = if tree.Prefix != nil && compilation.CanUseTreeIndexFastPath {
                BuildSingleTreePartitionForPrefix(compilation, tree, program, globalScope)
            } else {
                GetOrBuildPartition_Locked(compilation, program, globalScope)
            }
            let hasBucket = partition.Trees.TryGetValue(tree, out var bucket)
            let typeClauseTokens = Dictionary[SyntaxToken, TypeSymbol](ReferenceEqualityComparer.Instance)
            let failedCalls = Dictionary[SyntaxNode, BoundErrorExpression](ReferenceEqualityComparer.Instance)
            if hasBucket {
                for (syntax, symbol) in bucket.DeclaredBySyntax {
                    declaredBySyntax.TryAdd(syntax, symbol)
                }
            }
            let treePackageName = Binder.PackageNameOfTree(
                tree,
                compilation.Submission?.DefaultPackageName ?? "Default"
            )
            if partition.PackagesByName.TryGetValue(treePackageName, out var package_) {
                for packageDeclaration in tree.Root.Members.OfType[PackageSyntax]() {
                    declaredBySyntax.TryAdd(packageDeclaration, package_)
                }
            }
            if hasBucket {
                for (token, named) in bucket.TypeClauseTokens {
                    typeClauseTokens[token] = named
                }
            }
            // A shared class's declaration node is a copy the binder made when it moved the members
            // into the shared block; the identifier token is the same object in both.
            let structsByIdentifier = Dictionary[SyntaxToken, Symbol](ReferenceEqualityComparer.Instance)
            // The binder merges the parts of a nested partial type in place, so the tree no longer lists
            // them. Each part is found by the start of its identifier instead (#5340).
            let typesByPartStart = Dictionary[int32, Symbol]()
            if hasBucket {
                for (token, symbol) in bucket.StructsByIdentifier {
                    structsByIdentifier.TryAdd(token, symbol)
                }
            }
            if partition.PartialStructs.Count > 0 {
                let structParts = tree.Root.Members.OfType[StructDeclarationSyntax]().ToList()
                for declaredStruct in partition.PartialStructs {
                    let partLocations = declaredStruct.Declaration!!.PartialPartLocations
                    RecordPartStarts(partLocations, tree, declaredStruct, typesByPartStart)
                    for part in structParts {
                        if part.Identifier is {} partIdentifier && !partIdentifier.IsMissing {
                            for location in partLocations {
                                if SourcePathIdentity.AreSame(location.FileName, tree.Text?.FileName) &&
                                    location.Span.Start == partIdentifier.Span.Start {
                                    structsByIdentifier.TryAdd(partIdentifier, declaredStruct)
                                }
                            }
                        }
                    }
                }
            }
            // The same for an interface: the merged declaration of a partial interface lists its parts.
            if partition.PartialInterfaces.Count > 0 {
                let interfaceParts = tree.Root.Members.OfType[InterfaceDeclarationSyntax]().ToList()
                for declaredInterface in partition.PartialInterfaces {
                    let partLocations = declaredInterface.Declaration.PartialPartLocations
                    RecordPartStarts(partLocations, tree, declaredInterface, typesByPartStart)
                    for part in interfaceParts {
                        if part.Identifier is {} partIdentifier && !partIdentifier.IsMissing {
                            for location in partLocations {
                                if SourcePathIdentity.AreSame(location.FileName, tree.Text?.FileName) &&
                                    location.Span.Start == partIdentifier.Span.Start {
                                    structsByIdentifier.TryAdd(partIdentifier, declaredInterface)
                                }
                            }
                        }
                    }
                }
            }
            let walker = IndexingWalker(
                tree,
                boundBySyntax,
                declaredBySyntax,
                staticQualifierReads,
                logicalCompletions,
                staticQualifierTypes,
                failedCalls
            )
            if hasBucket {
                for (_, body) in bucket.Functions {
                    walker.Visit(body)
                }
            }
            for (_, body) in partition.UnanchoredFunctions {
                walker.Visit(body)
            }
            walker.Visit(program.Statement)
            // The `shared { init { ... } }` bodies are not in the function table (#5340).
            if hasBucket {
                for declaredStruct in bucket.StaticInitializerStructs {
                    for statement in declaredStruct.StaticInitializerStatements {
                        if statement.Syntax is {} stmtSyntax && !object.ReferenceEquals(stmtSyntax.SyntaxTree, tree) {
                            continue
                        }
                        walker.Visit(statement)
                    }
                }
            }
            SemanticModel.RecordSymbolTypeClauses(declaredBySyntax, tree, typeClauseTokens)
            let localDeclarations = SemanticModel.CollectLocalDeclarations(declaredBySyntax)
            compilation.WorkBudget.CancellationToken.ThrowIfCancellationRequested()
            return SemanticModel.Index(
                boundBySyntax,
                declaredBySyntax,
                staticQualifierReads,
                logicalCompletions,
                staticQualifierTypes,
                failedCalls,
                typeClauseTokens,
                localDeclarations,
                SemanticModel.GroupByName(localDeclarations),
                structsByIdentifier,
                typesByPartStart,
                if hasBucket { bucket.ReusedBodies } else { default(ImmutableDictionary[SyntaxNode, FunctionSymbol]?) },
                if hasBucket {
                    bucket.ReusedStaticInits
                } else {
                    default(ImmutableDictionary[SyntaxNode, StructSymbol]?)
                },
                hasBucket && bucket.HasReusedTopLevelStatements
            )
        }

        private func TreeHasReusedTopLevelStatements(
            tree SyntaxTree,
            globalScope BoundGlobalScope,
            program BoundProgram
        ) bool {
            if globalScope.EntryPoint is not{Declaration: nil} {
                return false
            }
            let scan = SyntaxTreeDeclarationScan.Get(tree)
            if !scan.HasTopLevelStatements {
                return false
            }
            var hasActiveGlobal = false
            for member in tree.Root.Members {
                if member is GlobalStatementSyntax && globalScope.ConditionalCompilation?.IsActive(member) != false {
                    hasActiveGlobal = true
                    break
                }
            }
            if !hasActiveGlobal {
                return false
            }
            if !globalScope.GlobalStatementTrees.IsDefaultOrEmpty {
                for boundTree in globalScope.GlobalStatementTrees {
                    if object.ReferenceEquals(boundTree, tree) {
                        return false
                    }
                }
                return true
            }
            for stmt in program.Statement.Statements {
                if stmt.Syntax is {} stmtSyntax && object.ReferenceEquals(stmtSyntax.SyntaxTree, tree) {
                    return false
                }
            }
            return true
        }

        private func RecordPartStarts(
            locations ImmutableArray[TextLocation],
            tree SyntaxTree,
            declared Symbol,
            typesByPartStart Dictionary[int32, Symbol]
        ) {
            if locations.IsDefaultOrEmpty {
                return
            }
            for location in locations {
                // An unnamed tree has no path to compare: its text identifies it.
                if object.ReferenceEquals(location.Text, tree.Text) ||
                    SourcePathIdentity.AreSame(location.FileName, tree.Text?.FileName) {
                    typesByPartStart.TryAdd(location.Span.Start, declared)
                }
            }
        }

        private func EnumerateDeclaredSymbols(program BoundProgram, globalScope BoundGlobalScope) sequence[Symbol] {
            for function in program.Functions.Keys {
                yield function
                for parameter in function.Parameters {
                    yield parameter
                }
            }
            for global in program.Globals {
                yield global
            }
            for declaredEnum in program.Enums {
                yield declaredEnum
            }
            for declaredDelegate in program.Delegates {
                yield declaredDelegate
            }
            for declaredInterface in program.Interfaces {
                yield declaredInterface
                for property in declaredInterface.Properties {
                    yield property
                    for parameter in property.Parameters {
                        yield parameter
                    }
                }
                for declaredEvent in declaredInterface.Events {
                    yield declaredEvent
                }
            }
            for declaredStruct in program.Structs {
                // ADR-0169 / issue #3795: anchor member containment as the model's
                // symbols surface, not only on the analyzer driver's SYMBOL-action
                // path. A syntax-node analyzer reaches a member symbol through
                // GetDeclaredSymbol/GetSymbolInfo and registers no symbol action,
                // so without this its `ContainingType` is null where Roslyn's is
                // always populated -- and every containment-keyed rule silently
                // reports nothing.
                SymbolContainment.AnchorMembers(declaredStruct)
                yield declaredStruct
                for property in declaredStruct.Properties.Concat(declaredStruct.StaticProperties) {
                    yield property
                    for parameter in property.Parameters {
                        yield parameter
                    }
                }
                for declaredEvent in declaredStruct.Events.Concat(declaredStruct.StaticEvents) {
                    yield declaredEvent
                }
                for field in declaredStruct
                    .Fields
                    .Concat(declaredStruct.StaticFields)
                    .Concat(declaredStruct.ConstFields) {
                    yield field
                }
            }
            // Signature-only functions (e.g. bodies that failed to bind) still
            // declare symbols; the global scope is the authority for those.
            for function in globalScope.Functions {
                yield function
                for parameter in function.Parameters {
                    yield parameter
                }
            }
            for variable in globalScope.Variables {
                yield variable
            }
            for typeAlias in globalScope.DeclaredTypeAliases {
                yield typeAlias
            }
        }

        private func RecordDeclarations(
            symbol Symbol,
            tree SyntaxTree,
            declaredBySyntax Dictionary[SyntaxNode, Symbol]
        ) {
            for declaration in symbol.DeclaringSyntaxNodes {
                if object.ReferenceEquals(declaration.SyntaxTree, tree) && !declaredBySyntax.ContainsKey(declaration) {
                    declaredBySyntax.Add(declaration, symbol)
                }
            }
            if symbol is TypeAliasSymbol{Declaration: {} aliasDeclaration} &&
                object.ReferenceEquals(aliasDeclaration.SyntaxTree, tree) &&
                !declaredBySyntax.ContainsKey(aliasDeclaration) {
                declaredBySyntax.Add(aliasDeclaration, symbol)
            }
            if symbol is EventSymbol{Declaration: {} eventDeclaration} &&
                object.ReferenceEquals(eventDeclaration.Identifier.SyntaxTree, tree) &&
                !eventDeclaration.Identifier.IsMissing &&
                !declaredBySyntax.ContainsKey(eventDeclaration.Identifier) {
                declaredBySyntax.Add(eventDeclaration.Identifier, symbol)
            }
        }

        private func GetAccessors(boundNodeType Type) BoundNodeAccessors -> AccessorCache.GetOrAdd(
            boundNodeType,
            (type Type) -> {
                let symbolGetters = List[(BoundNode) -> object?]()
                let boundGetters = List[(BoundNode) -> object?]()
                for property in type.GetProperties(BindingFlags.Public | BindingFlags.Instance) {
                    if property.GetIndexParameters().Length != 0 {
                        continue
                    }
                    let getterProperty = property
                    if typeof(Symbol).IsAssignableFrom(property.PropertyType) {
                        symbolGetters.Add((node BoundNode) -> getterProperty.GetValue(node))
                    } else if typeof(BoundNode).IsAssignableFrom(property.PropertyType) {
                        boundGetters.Add((node BoundNode) -> getterProperty.GetValue(node))
                    }
                }
                return BoundNodeAccessors(symbolGetters.ToArray(), boundGetters.ToArray())
            }
        )
    }
}
