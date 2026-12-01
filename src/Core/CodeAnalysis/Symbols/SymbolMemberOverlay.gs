// <copyright file="SymbolMemberOverlay.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading

/// Immutable per-type method overlay for a non-retiring incremental fork (#6269, #6270).
internal class StructMethodOverlay {
    internal init(instanceMethods ImmutableArray[FunctionSymbol], staticMethods ImmutableArray[FunctionSymbol]) {
        InstanceMethods = instanceMethods
        StaticMethods = staticMethods
        InstanceByName = BuildNameMap(instanceMethods)
        StaticByName = BuildNameMap(staticMethods)
    }

    internal prop InstanceMethods ImmutableArray[FunctionSymbol] {
        get;
    }

    internal prop StaticMethods ImmutableArray[FunctionSymbol] {
        get;
    }

    internal prop InstanceByName Dictionary[string, ImmutableArray[FunctionSymbol]] {
        get;
    }

    internal prop StaticByName Dictionary[string, ImmutableArray[FunctionSymbol]] {
        get;
    }

    shared {
        private func BuildNameMap(methods ImmutableArray[FunctionSymbol]) Dictionary[
            string,
            ImmutableArray[FunctionSymbol]
        ] {
            if methods.IsDefaultOrEmpty {
                return Dictionary[string, ImmutableArray[FunctionSymbol]](StringComparer.Ordinal)
            }
            let grouped = Dictionary[string, List[FunctionSymbol]](StringComparer.Ordinal)
            for method in methods {
                if !grouped.TryGetValue(method.Name, out var list) {
                    list = List[FunctionSymbol](1)
                    grouped.Add(method.Name, list)
                }
                list.Add(method)
            }
            let byName = Dictionary[string, ImmutableArray[FunctionSymbol]](grouped.Count, StringComparer.Ordinal)
            for pair in grouped {
                byName.Add(pair.Key, pair.Value.ToImmutableArray())
            }
            return byName
        }
    }
}

/// Overlay tables for a forked compilation so base symbols stay unmutated (#6269, #6270).
internal class SymbolMemberOverlay {
    private let syntaxMap Dictionary[SyntaxNode, SyntaxNode]
    private let propertyAccessors Dictionary[
        PropertySymbol,
        (Getter BlockStatementSyntax?, Setter BlockStatementSyntax?)
    ]
    private let eventAccessors Dictionary[
        EventSymbol,
        (Add BlockStatementSyntax?, Remove BlockStatementSyntax?, Raise BlockStatementSyntax?)
    ]
    private let structMethods Dictionary[StructSymbol, StructMethodOverlay]
    private let staticInitializers ConcurrentDictionary[
        StructSymbol,
        ImmutableArray[BoundStatement]
    ] = ConcurrentDictionary[StructSymbol, ImmutableArray[BoundStatement]](ReferenceEqualityComparer.Instance)

    internal init(
        syntaxMap Dictionary[SyntaxNode, SyntaxNode],
        propertyAccessors Dictionary[PropertySymbol, (Getter BlockStatementSyntax?, Setter BlockStatementSyntax?)],
        eventAccessors Dictionary[
            EventSymbol,
            (Add BlockStatementSyntax?, Remove BlockStatementSyntax?, Raise BlockStatementSyntax?)
        ],
        structMethods Dictionary[StructSymbol, StructMethodOverlay]
    ) {
        this.syntaxMap = syntaxMap
        this.propertyAccessors = propertyAccessors
        this.eventAccessors = eventAccessors
        this.structMethods = structMethods
    }

    internal func ResolveSyntax[TNode SyntaxNode](node TNode?) TNode? {
        if node == nil || syntaxMap.Count == 0 {
            return node
        }
        if syntaxMap.TryGetValue(node, out var mapped) && mapped is TNode typed {
            return typed
        }
        return node
    }

    internal func TryGetPropertyAccessors(property PropertySymbol)(
        HasValue bool,
        Getter BlockStatementSyntax?,
        Setter BlockStatementSyntax?
    ) {
        if propertyAccessors.Count > 0 && propertyAccessors.TryGetValue(property, out var found) {
            return (true, found.Getter, found.Setter)
        }
        return (false, default(BlockStatementSyntax?), default(BlockStatementSyntax?))
    }

    internal func TryGetEventAccessors(ev EventSymbol)(
        HasValue bool,
        Add BlockStatementSyntax?,
        Remove BlockStatementSyntax?,
        Raise BlockStatementSyntax?
    ) {
        if eventAccessors.Count > 0 && eventAccessors.TryGetValue(ev, out var found) {
            return (true, found.Add, found.Remove, found.Raise)
        }
        return (false, default(BlockStatementSyntax?), default(BlockStatementSyntax?), default(BlockStatementSyntax?))
    }

    internal func GetStructMethodOverlay(structSymbol StructSymbol) StructMethodOverlay? {
        if structMethods.Count == 0 {
            return nil
        }
        let target = structSymbol.Definition ?? structSymbol
        if structMethods.TryGetValue(target, out var found) {
            return found
        }
        return nil
    }

    internal func TryGetStaticInitializerStatements(structSymbol StructSymbol)(
        HasValue bool,
        Statements ImmutableArray[BoundStatement]
    ) {
        if staticInitializers.TryGetValue(structSymbol, out var found) {
            return (true, found)
        }
        return (false, ImmutableArray[BoundStatement].Empty)
    }

    internal func SetStaticInitializerStatements(structSymbol StructSymbol, statements ImmutableArray[BoundStatement]) {
        staticInitializers[structSymbol] = if statements.IsDefault {
            ImmutableArray[BoundStatement].Empty
        } else {
            statements
        }
    }
}

/// Ambient thread-local scope that exposes a fork's (cref:SymbolMemberOverlay)
/// without mutating shared base symbols (#6269, #6270).
internal shared class SymbolMemberOverlayContext {
    @ThreadStatic
    private var current SymbolMemberOverlay?

    internal struct Scope : IDisposable {
        private let previous SymbolMemberOverlay?
        private let active bool

        internal init(previous SymbolMemberOverlay?, active bool) {
            this.previous = previous
            this.active = active
        }

        func Dispose() {
            if active {
                SymbolMemberOverlayContext.current = previous
            }
        }
    }

    internal prop Active SymbolMemberOverlay? -> current

    internal func Enter(overlay SymbolMemberOverlay?) Scope {
        let previous = current
        if object.ReferenceEquals(previous, overlay) {
            return Scope(previous, active: false)
        }
        current = overlay
        return Scope(previous, active: true)
    }

    internal func ResolveSyntax[TNode SyntaxNode](node TNode?) TNode? {
        if node == nil {
            return node
        }
        let overlay = current
        return if overlay != nil {
            overlay.ResolveSyntax(node)
        } else {
            node
        }
    }
}
