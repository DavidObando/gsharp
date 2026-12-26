// <copyright file="SuppressMessageMap.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Analyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Runtime.CompilerServices
import System.Threading

/// Issue #6716 (ADR-0239 slice 5): the `[SuppressMessage]` suppressions of a compilation, applied to
/// analyzer diagnostics only, as Roslyn's `SuppressMessageAttributeState` does. Compiler diagnostics are
/// never suppressed by them.
/// @remarks A diagnostic is suppressed when its `checkId` (up to the first `:`) names the diagnostic ID
/// and either: the attribute is on a declaration that encloses the diagnostic's location (scope and
/// target are not read), or an assembly or module attribute has no scope (or `module`) and no target,
/// or an assembly or module attribute has scope `type` or `member` and a target that is the
/// documentation ID of such an enclosing declaration, or has scope `namespaceanddescendants` and a
/// target that is the documentation ID of the package of the enclosing declarations or of a package
/// that contains it. The category is not read. Scope `namespace` suppresses only diagnostics on a
/// namespace symbol, which G# analyzers do not report, so it matches nothing; scope `resource` and an
/// unknown scope match nothing.
internal class SuppressMessageMap {
    private let compilation Compilation?
    private let global ImmutableArray[BoundAttribute]

    private init(compilation Compilation?, global ImmutableArray[BoundAttribute]) {
        this.compilation = compilation
        this.global = global
    }

    /// Gets a value indicating whether the compilation declares no suppression.
    prop IsEmpty bool -> compilation == nil

    /// Gets a value indicating whether [`diagnostic`](paramref) is suppressed by a `[SuppressMessage]`.
    /// @param diagnostic The analyzer diagnostic.
    /// @returns `true` when a suppression applies.
    func IsSuppressed(diagnostic Diagnostic) bool {
        if compilation is not{} owner {
            return false
        }
        let id = diagnostic.Id
        for attr in global {
            if KnownAttributes.TryDecodeSuppression(
                attr,
                AttributeName,
                id,
                out var suppressionScope,
                out var target
            ) &&
                string.IsNullOrEmpty(target) &&
                (
                    string.IsNullOrEmpty(suppressionScope) ||
                        string.Equals(suppressionScope, "module", StringComparison.OrdinalIgnoreCase)
                ) {
                return true
            }
        }
        if diagnostic.Location.Text is not{} text {
            return false
        }
        var symbol Symbol? = nil
        for tree in owner.SyntaxTrees {
            if object.ReferenceEquals(tree.Text, text) {
                symbol = owner.GetSemanticModel(tree).GetEnclosingSymbol(diagnostic.Location.Span.Start)
                break
            }
        }
        while symbol is {} current {
            if HasLocal(current, id) || HasGlobal(current, id) {
                return true
            }
            symbol = (current as FunctionSymbol)?.AssociatedSymbol ?? current.ContainingType
        }
        return false
    }

    private func HasLocal(symbol Symbol, id string) bool {
        for attr in symbol.Attributes {
            if KnownAttributes.TryDecodeSuppression(attr, AttributeName, id, out var _, out var _target) {
                return true
            }
        }
        return false
    }

    private func HasGlobal(symbol Symbol, id string) bool {
        var documentationId string? = nil
        for attr in global {
            if !KnownAttributes.TryDecodeSuppression(
                attr,
                AttributeName,
                id,
                out var suppressionScope,
                out var target
            ) ||
                string.IsNullOrEmpty(target) {
                continue
            }
            if string.Equals(suppressionScope, "type", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(suppressionScope, "member", StringComparison.OrdinalIgnoreCase) {
                documentationId ??= SymbolDocumentationIdProvider.GetDocumentationId(symbol) ??
                    SymbolDocumentationIdProvider.GetDocumentationId(symbol, symbol.ContainingType)
                if string.Equals(documentationId, target, StringComparison.Ordinal) {
                    return true
                }
            } else if string.Equals(suppressionScope, "namespaceanddescendants", StringComparison.OrdinalIgnoreCase) &&
                symbol.ContainingNamespace != nil {
                let name = "N:" + symbol.ContainingNamespace
                if string.Equals(name, target, StringComparison.Ordinal) ||
                    name.StartsWith(target + ".", StringComparison.Ordinal) {
                    return true
                }
            }
        }
        return false
    }

    shared {
        private const AttributeName string = "System.Diagnostics.CodeAnalysis.SuppressMessageAttribute"

        /// A map that suppresses nothing.
        let Empty SuppressMessageMap = SuppressMessageMap(nil, ImmutableArray[BoundAttribute].Empty)

        private let Cache ConditionalWeakTable[Compilation, SuppressMessageMap] = ConditionalWeakTable[
            Compilation,
            SuppressMessageMap
        ]()

        /// Gets the map of [`compilation`](paramref), built once.
        /// @param compilation The compilation.
        /// @param cancellationToken Cancels the declaration bind.
        /// @returns The map; (cref:Empty) when no source names the attribute.
        func Get(compilation Compilation, cancellationToken CancellationToken) SuppressMessageMap {
            if Cache.TryGetValue(compilation, out var existing) {
                return existing
            }
            let created = Build(compilation, cancellationToken)
            return Cache.GetValue(compilation, (_ Compilation) -> created)
        }

        private func Build(compilation Compilation, cancellationToken CancellationToken) SuppressMessageMap {
            // ponytail: a text scan keeps the common case (no suppression) free of declaration binds and
            // semantic models; a source that applies the attribute names it.
            var named = false
            for tree in compilation.SyntaxTrees {
                cancellationToken.ThrowIfCancellationRequested()
                if tree.Text.ToString().Contains("SuppressMessage", StringComparison.Ordinal) {
                    named = true
                    break
                }
            }
            if !named {
                return Empty
            }
            let globalScope = compilation.GetGlobalScope(cancellationToken)
            return SuppressMessageMap(
                compilation,
                globalScope.AssemblyAttributes.AddRange(globalScope.ModuleAttributes)
            )
        }
    }
}
