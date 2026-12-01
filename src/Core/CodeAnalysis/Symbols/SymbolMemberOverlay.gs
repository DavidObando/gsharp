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
    private let structMethods ConcurrentDictionary[StructSymbol, StructMethodOverlay]
    private let staticInitializers ConcurrentDictionary[
        StructSymbol,
        ImmutableArray[BoundStatement]
    ] = ConcurrentDictionary[StructSymbol, ImmutableArray[BoundStatement]](ReferenceEqualityComparer.Instance)
    private let structStaticFieldInitializers ConcurrentDictionary[
        StructSymbol,
        ImmutableDictionary[FieldSymbol, BoundExpression]
    ] = ConcurrentDictionary[StructSymbol, ImmutableDictionary[FieldSymbol, BoundExpression]](
        ReferenceEqualityComparer.Instance
    )
    private let structInstanceFieldInitializers ConcurrentDictionary[
        StructSymbol,
        ImmutableDictionary[FieldSymbol, BoundExpression]
    ] = ConcurrentDictionary[StructSymbol, ImmutableDictionary[FieldSymbol, BoundExpression]](
        ReferenceEqualityComparer.Instance
    )
    private let interfaceStaticFieldInitializers ConcurrentDictionary[
        InterfaceSymbol,
        ImmutableDictionary[FieldSymbol, BoundExpression]
    ] = ConcurrentDictionary[InterfaceSymbol, ImmutableDictionary[FieldSymbol, BoundExpression]](
        ReferenceEqualityComparer.Instance
    )
    private let stateMachineTypes ConcurrentDictionary[FunctionSymbol, StateMachineBox] = ConcurrentDictionary[
        FunctionSymbol,
        StateMachineBox
    ](ReferenceEqualityComparer.Instance)

    private let materializeGate System.Object = System.Object()
    private let inProgressByOriginal Dictionary[Symbol, Symbol] = Dictionary[Symbol, Symbol](
        ReferenceEqualityComparer.Instance
    )
    private let materializedByOriginal ConcurrentDictionary[Symbol, Symbol] = ConcurrentDictionary[Symbol, Symbol](
        ReferenceEqualityComparer.Instance
    )
    private let originalByMaterialized ConcurrentDictionary[Symbol, Symbol] = ConcurrentDictionary[Symbol, Symbol](
        ReferenceEqualityComparer.Instance
    )

    private sealed class StateMachineBox {
        internal init(value object?) {
            Value = value
        }

        internal prop Value object? {
            get;
        }
    }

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
        this.structMethods = ConcurrentDictionary[StructSymbol, StructMethodOverlay](
            structMethods,
            ReferenceEqualityComparer.Instance
        )
    }

    internal func HasMappedSyntax(node SyntaxNode?) bool -> node != nil && syntaxMap.Count > 0 && syntaxMap.ContainsKey(
        node
    )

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

    internal func SetStructInstanceMethods(
        structSymbol StructSymbol,
        updatedInstanceMethods ImmutableArray[FunctionSymbol],
        fallbackStaticMethods ImmutableArray[FunctionSymbol]
    ) {
        let target = structSymbol.Definition ?? structSymbol
        let staticMethods = if structMethods.TryGetValue(target, out var existing) {
            existing.StaticMethods
        } else {
            fallbackStaticMethods
        }
        structMethods[target] = StructMethodOverlay(updatedInstanceMethods, staticMethods)
    }

    internal func SetStructStaticMethods(
        structSymbol StructSymbol,
        fallbackInstanceMethods ImmutableArray[FunctionSymbol],
        updatedStaticMethods ImmutableArray[FunctionSymbol]
    ) {
        let target = structSymbol.Definition ?? structSymbol
        let instanceMethods = if structMethods.TryGetValue(target, out var existing) {
            existing.InstanceMethods
        } else {
            fallbackInstanceMethods
        }
        structMethods[target] = StructMethodOverlay(instanceMethods, updatedStaticMethods)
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

    internal func TryGetStructStaticFieldInitializers(structSymbol StructSymbol)(
        HasValue bool,
        Initializers ImmutableDictionary[FieldSymbol, BoundExpression]
    ) {
        if structStaticFieldInitializers.TryGetValue(structSymbol, out var found) {
            return (true, found)
        }
        return (false, ImmutableDictionary[FieldSymbol, BoundExpression].Empty)
    }

    internal func SetStructStaticFieldInitializers(
        structSymbol StructSymbol,
        initializers ImmutableDictionary[FieldSymbol, BoundExpression]
    ) {
        structStaticFieldInitializers[structSymbol] = initializers
    }

    internal func TryGetStructInstanceFieldInitializers(structSymbol StructSymbol)(
        HasValue bool,
        Initializers ImmutableDictionary[FieldSymbol, BoundExpression]
    ) {
        if structInstanceFieldInitializers.TryGetValue(structSymbol, out var found) {
            return (true, found)
        }
        return (false, ImmutableDictionary[FieldSymbol, BoundExpression].Empty)
    }

    internal func SetStructInstanceFieldInitializers(
        structSymbol StructSymbol,
        initializers ImmutableDictionary[FieldSymbol, BoundExpression]
    ) {
        structInstanceFieldInitializers[structSymbol] = initializers
    }

    internal func TryGetInterfaceStaticFieldInitializers(ifaceSymbol InterfaceSymbol)(
        HasValue bool,
        Initializers ImmutableDictionary[FieldSymbol, BoundExpression]
    ) {
        if interfaceStaticFieldInitializers.TryGetValue(ifaceSymbol, out var found) {
            return (true, found)
        }
        return (false, ImmutableDictionary[FieldSymbol, BoundExpression].Empty)
    }

    internal func SetInterfaceStaticFieldInitializers(
        ifaceSymbol InterfaceSymbol,
        initializers ImmutableDictionary[FieldSymbol, BoundExpression]
    ) {
        interfaceStaticFieldInitializers[ifaceSymbol] = initializers
    }

    internal func TryGetStateMachineType(function FunctionSymbol)(HasValue bool, Value object?) {
        if stateMachineTypes.TryGetValue(function, out var box) {
            return (true, box.Value)
        }
        return (false, nil)
    }

    internal func SetStateMachineType(function FunctionSymbol, value object?) {
        stateMachineTypes[function] = StateMachineBox(value)
    }

    internal func UnwrapSymbol(symbol Symbol?) Symbol? {
        if symbol == nil {
            return nil
        }
        return if originalByMaterialized.TryGetValue(symbol, out var original) {
            original
        } else {
            symbol
        }
    }

    internal func UnwrapType(type TypeSymbol) TypeSymbol -> if originalByMaterialized.TryGetValue(
        type,
        out var original
    ) &&
        original is TypeSymbol typed {
        typed
    } else {
        type
    }

    internal func MaterializeSymbol(symbol Symbol?) Symbol? {
        if symbol == nil {
            return nil
        }
        if originalByMaterialized.ContainsKey(symbol) {
            return symbol
        }
        // Only fully initialized clones are published to materializedByOriginal; in-progress clones
        // stay inside inProgressByOriginal under materializeGate (#6269).
        if materializedByOriginal.TryGetValue(symbol, out var cached) {
            return cached
        }
        if !NeedsMaterialization(symbol) {
            return symbol
        }
        lock materializeGate {
            return MaterializeSymbol_Locked(symbol)
        }
    }

    internal func MaterializeType(type TypeSymbol?) TypeSymbol? -> MaterializeSymbol(type) as TypeSymbol?

    internal func MaterializeSymbols(symbols ImmutableArray[Symbol]) ImmutableArray[Symbol] {
        if symbols.IsDefaultOrEmpty {
            return symbols
        }
        var builder ImmutableArray[Symbol].Builder? = nil
        for var i = 0; i < symbols.Length; i++ {
            let item = symbols[i]
            let materialized = MaterializeSymbol(item) ?? item
            if !object.ReferenceEquals(materialized, item) && builder == nil {
                builder = ImmutableArray.CreateBuilder[Symbol](symbols.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(symbols[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            symbols
        }
    }

    internal func MaterializeFunctionArray(functions ImmutableArray[FunctionSymbol]) ImmutableArray[FunctionSymbol] {
        if functions.IsDefaultOrEmpty {
            return functions
        }
        var builder ImmutableArray[FunctionSymbol].Builder? = nil
        for var i = 0; i < functions.Length; i++ {
            let fn = functions[i]
            let materialized = MaterializeSymbol_Locked(fn) as FunctionSymbol ?? fn
            if !object.ReferenceEquals(materialized, fn) && builder == nil {
                builder = ImmutableArray.CreateBuilder[FunctionSymbol](functions.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(functions[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            functions
        }
    }

    internal func MaterializeParameterArray(parameters ImmutableArray[ParameterSymbol]) ImmutableArray[
        ParameterSymbol
    ] {
        if parameters.IsDefaultOrEmpty {
            return parameters
        }
        var builder ImmutableArray[ParameterSymbol].Builder? = nil
        for var i = 0; i < parameters.Length; i++ {
            let param = parameters[i]
            let materialized = MaterializeSymbol_Locked(param) as ParameterSymbol ?? param
            if !object.ReferenceEquals(materialized, param) && builder == nil {
                builder = ImmutableArray.CreateBuilder[ParameterSymbol](parameters.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(parameters[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            parameters
        }
    }

    internal func MaterializeFieldArray(fields ImmutableArray[FieldSymbol]) ImmutableArray[FieldSymbol] {
        if fields.IsDefaultOrEmpty {
            return fields
        }
        var builder ImmutableArray[FieldSymbol].Builder? = nil
        for var i = 0; i < fields.Length; i++ {
            let field = fields[i]
            let materialized = MaterializeSymbol_Locked(field) as FieldSymbol ?? field
            if !object.ReferenceEquals(materialized, field) && builder == nil {
                builder = ImmutableArray.CreateBuilder[FieldSymbol](fields.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(fields[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            fields
        }
    }

    internal func MaterializePropertyArray(properties ImmutableArray[PropertySymbol]) ImmutableArray[PropertySymbol] {
        if properties.IsDefaultOrEmpty {
            return properties
        }
        var builder ImmutableArray[PropertySymbol].Builder? = nil
        for var i = 0; i < properties.Length; i++ {
            let prop = properties[i]
            let materialized = MaterializeSymbol_Locked(prop) as PropertySymbol ?? prop
            if !object.ReferenceEquals(materialized, prop) && builder == nil {
                builder = ImmutableArray.CreateBuilder[PropertySymbol](properties.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(properties[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            properties
        }
    }

    internal func MaterializeEventArray(events ImmutableArray[EventSymbol]) ImmutableArray[EventSymbol] {
        if events.IsDefaultOrEmpty {
            return events
        }
        var builder ImmutableArray[EventSymbol].Builder? = nil
        for var i = 0; i < events.Length; i++ {
            let ev = events[i]
            let materialized = MaterializeSymbol_Locked(ev) as EventSymbol ?? ev
            if !object.ReferenceEquals(materialized, ev) && builder == nil {
                builder = ImmutableArray.CreateBuilder[EventSymbol](events.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(events[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            events
        }
    }

    internal func MaterializeConstructorArray(constructors ImmutableArray[ConstructorSymbol]) ImmutableArray[
        ConstructorSymbol
    ] {
        if constructors.IsDefaultOrEmpty {
            return constructors
        }
        var builder ImmutableArray[ConstructorSymbol].Builder? = nil
        for var i = 0; i < constructors.Length; i++ {
            let ctor = constructors[i]
            let materialized = MaterializeConstructor_Locked(ctor)
            if !object.ReferenceEquals(materialized, ctor) && builder == nil {
                builder = ImmutableArray.CreateBuilder[ConstructorSymbol](constructors.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(constructors[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            constructors
        }
    }

    internal func MaterializeConstructor_Locked(ctor ConstructorSymbol) ConstructorSymbol {
        let needs = HasMappedSyntax(ctor.RawDeclaration) || NeedsMaterialization(ctor.Function)
        if !needs {
            return ctor
        }
        return ctor.CloneForForkView(this)
    }

    internal func MaterializeDeinit_Locked(deinit DeinitSymbol?) DeinitSymbol? {
        if deinit == nil {
            return nil
        }
        let needs = HasMappedSyntax(deinit.RawDeclaration) || NeedsMaterialization(deinit.Function)
        if !needs {
            return deinit
        }
        return deinit.CloneForForkView(this)
    }

    internal func MaterializeSymbol_Locked(symbol Symbol) Symbol {
        if originalByMaterialized.ContainsKey(symbol) {
            return symbol
        }
        if materializedByOriginal.TryGetValue(symbol, out var cached) {
            return cached
        }
        if inProgressByOriginal.TryGetValue(symbol, out var pending) {
            return pending
        }
        if !NeedsMaterialization(symbol) {
            return symbol
        }
        let cloned Symbol = switch symbol {
            case s is StructSymbol: s.CloneForForkView(this)
            case fn is FunctionSymbol: fn.CloneForForkView(this)
            case p is ParameterSymbol: p.CloneForForkView(this)
            case f is FieldSymbol: f.CloneForForkView(this)
            case prop is PropertySymbol: prop.CloneForForkView(this)
            case ev is EventSymbol: ev.CloneForForkView(this)
            case iface is InterfaceSymbol: iface.CloneForForkView(this)
            case en is EnumSymbol: en.CloneForForkView(this)
            case del is DelegateTypeSymbol: del.CloneForForkView(this)
            case alias is TypeAliasSymbol: alias.CloneForForkView(this)
            case imp is ImportSymbol: imp.CloneForForkView(this)
            case v is VariableSymbol: v.CloneForForkView(this)
            default: symbol
        }
        inProgressByOriginal.Remove(symbol)
        if !object.ReferenceEquals(cloned, symbol) {
            // Publish only after CloneForForkView has finished populating every overlaid field.
            originalByMaterialized[cloned] = symbol
            materializedByOriginal[symbol] = cloned
        }
        return cloned
    }

    internal func RegisterMaterialized_Locked(original Symbol, clone Symbol) {
        inProgressByOriginal[original] = clone
    }

    private func NeedsMaterialization(symbol Symbol) bool {
        switch symbol {
            case s is StructSymbol {
                let target = s.Definition ?? s
                return HasMappedSyntax(target.RawDeclaration) || structMethods.ContainsKey(target) ||
                    staticInitializers.ContainsKey(s) || structStaticFieldInitializers.ContainsKey(s) ||
                    structInstanceFieldInitializers.ContainsKey(s)
            }
            case fn is FunctionSymbol {
                if HasMappedSyntax(fn.RawDeclaration) || stateMachineTypes.ContainsKey(fn) {
                    return true
                }
                for param in fn.Parameters {
                    if HasMappedSyntax(param.RawDeclaringSyntax) {
                        return true
                    }
                }
                return false
            }
            case p is ParameterSymbol {
                return HasMappedSyntax(p.RawDeclaringSyntax)
            }
            case f is FieldSymbol {
                return HasMappedSyntax(f.RawDeclaration)
            }
            case prop is PropertySymbol {
                if HasMappedSyntax(prop.RawDeclaration) || propertyAccessors.ContainsKey(prop) {
                    return true
                }
                for param in prop.Parameters {
                    if HasMappedSyntax(param.RawDeclaringSyntax) {
                        return true
                    }
                }
                return false
            }
            case ev is EventSymbol {
                return HasMappedSyntax(ev.RawDeclaration) || eventAccessors.ContainsKey(ev)
            }
            case iface is InterfaceSymbol {
                let target = iface.Definition ?? iface
                return HasMappedSyntax(target.RawDeclaration) || interfaceStaticFieldInitializers.ContainsKey(iface)
            }
            case en is EnumSymbol {
                return HasMappedSyntax((en.Definition ?? en).RawDeclaration)
            }
            case del is DelegateTypeSymbol {
                let target = del.Definition ?? del
                if HasMappedSyntax(target.RawDeclaration) {
                    return true
                }
                for param in target.Parameters {
                    if HasMappedSyntax(param.RawDeclaringSyntax) {
                        return true
                    }
                }
                return false
            }
            case alias is TypeAliasSymbol {
                return HasMappedSyntax(alias.RawDeclaration)
            }
            case imp is ImportSymbol {
                return HasMappedSyntax(imp.RawDeclaration)
            }
            case v is VariableSymbol {
                return HasMappedSyntax(v.RawDeclaringSyntax)
            }
            default {
                return false
            }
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
