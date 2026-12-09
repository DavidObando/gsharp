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
    private let runtimeAsyncFlags ConcurrentDictionary[FunctionSymbol, bool] = ConcurrentDictionary[
        FunctionSymbol,
        bool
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
    private var materializedBoundNodes Dictionary[BoundNode, BoundNode]?
    private let needsTypeMemo Dictionary[TypeSymbol, bool] = Dictionary[TypeSymbol, bool](
        ReferenceEqualityComparer.Instance
    )
    private let repointedTrees ImmutableArray[(OldTree SyntaxTree, NewTree SyntaxTree)]
    private let overlayImportIndices ConcurrentDictionary[BoundScope, VisibleImportIndex] = ConcurrentDictionary[
        BoundScope,
        VisibleImportIndex
    ](ReferenceEqualityComparer.Instance)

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
        structMethods Dictionary[StructSymbol, StructMethodOverlay],
        repointedTrees ImmutableArray[(OldTree SyntaxTree, NewTree SyntaxTree)] = default(
            ImmutableArray[(OldTree SyntaxTree, NewTree SyntaxTree)]
        )
    ) {
        this.syntaxMap = syntaxMap
        this.propertyAccessors = propertyAccessors
        this.eventAccessors = eventAccessors
        this.structMethods = ConcurrentDictionary[StructSymbol, StructMethodOverlay](
            structMethods,
            ReferenceEqualityComparer.Instance
        )
        this.repointedTrees = repointedTrees
    }

    internal func GetOrCreateImportIndex(
        boundScope BoundScope,
        parentIndex VisibleImportIndex?,
        ownCount int32,
        baseCachedIndex VisibleImportIndex?,
        buildFull() -> VisibleImportIndex
    ) VisibleImportIndex {
        if overlayImportIndices.TryGetValue(boundScope, out var existing) &&
            existing.OwnCount == ownCount &&
            object.ReferenceEquals(existing.Parent, parentIndex) {
            return existing
        }
        let built = if baseCachedIndex != nil && baseCachedIndex.OwnCount == ownCount && object.ReferenceEquals(
            baseCachedIndex.Parent,
            parentIndex
        ) &&
            !repointedTrees.IsDefaultOrEmpty {
            var current = baseCachedIndex
            for pair in repointedTrees {
                current = current.WithRepointedTree(pair.OldTree, pair.NewTree)
            }
            current
        } else {
            buildFull()
        }
        overlayImportIndices[boundScope] = built
        return built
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

    internal func ResolveNonNullSyntax[TNode SyntaxNode](node TNode) TNode {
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

    private func ClearNeedsTypeMemo() {
        lock materializeGate {
            needsTypeMemo.Clear()
        }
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
        ClearNeedsTypeMemo()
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
        ClearNeedsTypeMemo()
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
        ClearNeedsTypeMemo()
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
        ClearNeedsTypeMemo()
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
        ClearNeedsTypeMemo()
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
        ClearNeedsTypeMemo()
    }

    internal func TryGetStateMachineType(function FunctionSymbol)(HasValue bool, Value object?) {
        if stateMachineTypes.TryGetValue(function, out var box) {
            return (true, box.Value)
        }
        return (false, nil)
    }

    internal func SetStateMachineType(function FunctionSymbol, value object?) {
        stateMachineTypes[function] = StateMachineBox(value)
        ClearNeedsTypeMemo()
    }

    internal func TryGetRuntimeAsyncEmitted(function FunctionSymbol)(HasValue bool, Value bool) {
        if runtimeAsyncFlags.TryGetValue(function, out var value) {
            return (true, value)
        }
        return (false, false)
    }

    internal func SetRuntimeAsyncEmitted(function FunctionSymbol, value bool) {
        runtimeAsyncFlags[function] = value
        ClearNeedsTypeMemo()
    }

    /// Copies bound-pass initializer and async-lowering state from a preceding fork's overlay when
    /// a chained fork reuses that fork's (cref:BoundProgram) (#6426).
    internal func CopyBoundStateFrom(source SymbolMemberOverlay) {
        var copied = false
        for pair in source.staticInitializers {
            staticInitializers[pair.Key] = pair.Value
            copied = true
        }
        for pair in source.structStaticFieldInitializers {
            structStaticFieldInitializers[pair.Key] = pair.Value
            copied = true
        }
        for pair in source.structInstanceFieldInitializers {
            structInstanceFieldInitializers[pair.Key] = pair.Value
            copied = true
        }
        for pair in source.interfaceStaticFieldInitializers {
            interfaceStaticFieldInitializers[pair.Key] = pair.Value
            copied = true
        }
        for pair in source.stateMachineTypes {
            stateMachineTypes[pair.Key] = pair.Value
            copied = true
        }
        for pair in source.runtimeAsyncFlags {
            runtimeAsyncFlags[pair.Key] = pair.Value
            copied = true
        }
        if copied {
            ClearNeedsTypeMemo()
        }
    }

    internal func UnwrapSymbol(symbol Symbol?) Symbol? {
        if symbol == nil {
            return nil
        }
        lock materializeGate {
            return if originalByMaterialized.TryGetValue(symbol, out var original) {
                original
            } else {
                symbol
            }
        }
    }

    internal func UnwrapType(type TypeSymbol) TypeSymbol {
        lock materializeGate {
            return UnwrapType_Locked(type)
        }
    }

    private func UnwrapType_Locked(type TypeSymbol) TypeSymbol {
        if originalByMaterialized.TryGetValue(type, out var original) && original is TypeSymbol typed {
            return typed
        }
        return UnwrapCompositeType_Locked(type)
    }

    private func UnwrapCompositeType_Locked(type TypeSymbol) TypeSymbol {
        switch type {
            case n is NullableTypeSymbol {
                let unwrapped = UnwrapType_Locked(n.UnderlyingType)
                return if object.ReferenceEquals(unwrapped, n.UnderlyingType) {
                    type
                } else {
                    NullableTypeSymbol.Get(unwrapped)
                }
            }
            case p is PlatformTypeSymbol {
                let unwrapped = UnwrapType_Locked(p.UnderlyingType)
                return if object.ReferenceEquals(unwrapped, p.UnderlyingType) {
                    type
                } else {
                    PlatformTypeSymbol.Get(unwrapped)
                }
            }
            case s is SliceTypeSymbol {
                let unwrapped = UnwrapType_Locked(s.ElementType)
                return if object.ReferenceEquals(unwrapped, s.ElementType) {
                    type
                } else {
                    SliceTypeSymbol.Get(unwrapped)
                }
            }
            case a is ArrayTypeSymbol {
                let unwrapped = UnwrapType_Locked(a.ElementType)
                return if object.ReferenceEquals(unwrapped, a.ElementType) {
                    type
                } else {
                    ArrayTypeSymbol.Get(unwrapped, a.Length)
                }
            }
            case r is RectangularArrayTypeSymbol {
                let unwrapped = UnwrapType_Locked(r.ElementType)
                return if object.ReferenceEquals(unwrapped, r.ElementType) {
                    type
                } else {
                    RectangularArrayTypeSymbol.Get(unwrapped, r.Rank)
                }
            }
            case ptr is PointerTypeSymbol {
                let unwrapped = UnwrapType_Locked(ptr.PointeeType)
                return if object.ReferenceEquals(unwrapped, ptr.PointeeType) {
                    type
                } else {
                    PointerTypeSymbol.Get(unwrapped)
                }
            }
            case br is ByRefTypeSymbol {
                let unwrapped = UnwrapType_Locked(br.PointeeType)
                return if object.ReferenceEquals(unwrapped, br.PointeeType) {
                    type
                } else {
                    ByRefTypeSymbol.Get(unwrapped)
                }
            }
            case seq is SequenceTypeSymbol {
                let unwrapped = UnwrapType_Locked(seq.ElementType)
                return if object.ReferenceEquals(unwrapped, seq.ElementType) {
                    type
                } else {
                    SequenceTypeSymbol.Get(unwrapped)
                }
            }
            case aseq is AsyncSequenceTypeSymbol {
                let unwrapped = UnwrapType_Locked(aseq.ElementType)
                return if object.ReferenceEquals(unwrapped, aseq.ElementType) {
                    type
                } else {
                    AsyncSequenceTypeSymbol.Get(unwrapped)
                }
            }
            case ch is ChannelTypeSymbol {
                let unwrapped = UnwrapType_Locked(ch.ElementType)
                return if object.ReferenceEquals(unwrapped, ch.ElementType) {
                    type
                } else {
                    ChannelTypeSymbol.Get(unwrapped, ch.Direction)
                }
            }
            case m is MapTypeSymbol {
                let unwrappedK = UnwrapType_Locked(m.KeyType)
                let unwrappedV = UnwrapType_Locked(m.ValueType)
                return if object.ReferenceEquals(unwrappedK, m.KeyType) && object.ReferenceEquals(
                    unwrappedV,
                    m.ValueType
                ) {
                    type
                } else {
                    MapTypeSymbol.Get(unwrappedK, unwrappedV)
                }
            }
            case t is TupleTypeSymbol {
                let unwrappedElems = UnwrapTypeArray_Locked(t.ElementTypes)
                return if unwrappedElems.Equals(t.ElementTypes) {
                    type
                } else {
                    TupleTypeSymbol.Get(unwrappedElems, t.ElementNames)
                }
            }
            case fn is FunctionTypeSymbol {
                let unwrappedParams = UnwrapTypeArray_Locked(fn.ParameterTypes)
                let unwrappedRet = UnwrapType_Locked(fn.ReturnType)
                return if unwrappedParams.Equals(fn.ParameterTypes) && object.ReferenceEquals(
                    unwrappedRet,
                    fn.ReturnType
                ) {
                    type
                } else {
                    FunctionTypeSymbol.Get(unwrappedParams, fn.IsVariadic, unwrappedRet)
                }
            }
            case imp is ImportedTypeSymbol {
                if imp.TypeArguments.IsDefaultOrEmpty {
                    return type
                }
                let unwrappedArgs = UnwrapTypeArray_Locked(imp.TypeArguments)
                return if unwrappedArgs.Equals(imp.TypeArguments) {
                    type
                } else {
                    ImportedTypeSymbol.GetConstructed(imp.Type, imp.OpenDefinition, unwrappedArgs)
                }
            }
            case fp is FunctionPointerTypeSymbol {
                let unwrappedParams = UnwrapTypeArray_Locked(fp.ParameterTypes)
                let unwrappedRet = UnwrapType_Locked(fp.ReturnType)
                return if unwrappedParams.Equals(fp.ParameterTypes) && object.ReferenceEquals(
                    unwrappedRet,
                    fp.ReturnType
                ) {
                    type
                } else {
                    fp.WithSignature(unwrappedParams, unwrappedRet)
                }
            }
            default {
                return type
            }
        }
    }

    private func UnwrapTypeArray_Locked(types ImmutableArray[TypeSymbol]) ImmutableArray[TypeSymbol] {
        if types.IsDefaultOrEmpty {
            return types
        }
        var builder ImmutableArray[TypeSymbol].Builder? = nil
        for var i = 0; i < types.Length; i++ {
            let item = types[i]
            let unwrapped = UnwrapType_Locked(item)
            if !object.ReferenceEquals(unwrapped, item) && builder == nil {
                builder = ImmutableArray.CreateBuilder[TypeSymbol](types.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(types[j])
                }
            }
            builder?.Add(unwrapped)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            types
        }
    }

    internal func MaterializeType_Locked(type TypeSymbol?) TypeSymbol? {
        if type == nil {
            return nil
        }
        return MaterializeSymbol_Locked(type) as TypeSymbol? ?? type
    }

    internal func MaterializeTypeArray_Locked(types ImmutableArray[TypeSymbol]) ImmutableArray[TypeSymbol] {
        if types.IsDefaultOrEmpty {
            return types
        }
        var builder ImmutableArray[TypeSymbol].Builder? = nil
        for var i = 0; i < types.Length; i++ {
            let item = types[i]
            let materialized = MaterializeType_Locked(item) ?? item
            if !object.ReferenceEquals(materialized, item) && builder == nil {
                builder = ImmutableArray.CreateBuilder[TypeSymbol](types.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(types[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            types
        }
    }

    internal func MaterializeInterfaceArray_Locked(interfaces ImmutableArray[InterfaceSymbol]) ImmutableArray[
        InterfaceSymbol
    ] {
        if interfaces.IsDefaultOrEmpty {
            return interfaces
        }
        var builder ImmutableArray[InterfaceSymbol].Builder? = nil
        for var i = 0; i < interfaces.Length; i++ {
            let item = interfaces[i]
            let materialized = MaterializeSymbol_Locked(item) as InterfaceSymbol ?? item
            if !object.ReferenceEquals(materialized, item) && builder == nil {
                builder = ImmutableArray.CreateBuilder[InterfaceSymbol](interfaces.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(interfaces[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            interfaces
        }
    }

    internal func MaterializeFieldInitializerMap(
        initializers ImmutableDictionary[FieldSymbol, BoundExpression]
    ) ImmutableDictionary[FieldSymbol, BoundExpression] {
        if initializers.Count == 0 {
            return initializers
        }
        lock materializeGate {
            var changed = false
            let builder = ImmutableDictionary.CreateBuilder[FieldSymbol, BoundExpression]()
            for kv in initializers {
                let materializedKey = MaterializeSymbol_Locked(kv.Key) as FieldSymbol ?? kv.Key
                if !object.ReferenceEquals(materializedKey, kv.Key) {
                    changed = true
                }
                builder[materializedKey] = kv.Value
            }
            return if changed {
                builder.ToImmutable()
            } else {
                initializers
            }
        }
    }

    internal func MaterializeSymbol(symbol Symbol?) Symbol? {
        if symbol == nil {
            return nil
        }
        // Keep all public cache reads and recursive materialization under materializeGate so a
        // concurrent caller never observes a member whose owning type clone is still initializing (#6269).
        lock materializeGate {
            return MaterializeSymbol_Locked(symbol)
        }
    }

    /// Materializes user symbols and types referenced by a bound node returned from
    /// (cref:SemanticModel.GetBoundNode) so it agrees with (cref:SemanticModel.GetDeclaredSymbol),
    /// (cref:SemanticModel.GetSymbolInfo), and (cref:SemanticModel.GetTypeInfo) on a forked compilation (#6442).
    internal func MaterializeBoundNode(node BoundNode?) BoundNode? {
        if node == nil {
            return nil
        }
        lock materializeGate {
            var cache = materializedBoundNodes
            if cache == nil {
                cache = Dictionary[BoundNode, BoundNode](ReferenceEqualityComparer.Instance)
                materializedBoundNodes = cache
            }
            if cache.TryGetValue(node, out var cached) {
                return cached
            }
            let rewriter = BoundNodeMaterializer(this, cache)
            return rewriter.Materialize(node)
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

    internal func MaterializeEnumMemberArray(members ImmutableArray[EnumMemberSymbol]) ImmutableArray[
        EnumMemberSymbol
    ] {
        if members.IsDefaultOrEmpty {
            return members
        }
        var builder ImmutableArray[EnumMemberSymbol].Builder? = nil
        for var i = 0; i < members.Length; i++ {
            let member = members[i]
            let materialized = MaterializeSymbol_Locked(member) as EnumMemberSymbol ?? member
            if !object.ReferenceEquals(materialized, member) && builder == nil {
                builder = ImmutableArray.CreateBuilder[EnumMemberSymbol](members.Length)
                for var j = 0; j < i; j++ {
                    builder.Add(members[j])
                }
            }
            builder?.Add(materialized)
        }
        return if builder != nil {
            builder.MoveToImmutable()
        } else {
            members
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
            case em is EnumMemberSymbol: em.CloneForForkView(this)
            case del is DelegateTypeSymbol: del.CloneForForkView(this)
            case alias is TypeAliasSymbol: alias.CloneForForkView(this)
            case imp is ImportSymbol: imp.CloneForForkView(this)
            case v is VariableSymbol: v.CloneForForkView(this)
            case composite is TypeSymbol: MaterializeCompositeType_Locked(composite)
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

    private func MaterializeCompositeType_Locked(type TypeSymbol) TypeSymbol {
        switch type {
            case n is NullableTypeSymbol {
                let inner = MaterializeType_Locked(n.UnderlyingType) ?? n.UnderlyingType
                return if object.ReferenceEquals(inner, n.UnderlyingType) {
                    type
                } else {
                    NullableTypeSymbol.Get(inner)
                }
            }
            case p is PlatformTypeSymbol {
                let inner = MaterializeType_Locked(p.UnderlyingType) ?? p.UnderlyingType
                return if object.ReferenceEquals(inner, p.UnderlyingType) {
                    type
                } else {
                    PlatformTypeSymbol.Get(inner)
                }
            }
            case s is SliceTypeSymbol {
                let inner = MaterializeType_Locked(s.ElementType) ?? s.ElementType
                return if object.ReferenceEquals(inner, s.ElementType) {
                    type
                } else {
                    SliceTypeSymbol.Get(inner)
                }
            }
            case a is ArrayTypeSymbol {
                let inner = MaterializeType_Locked(a.ElementType) ?? a.ElementType
                return if object.ReferenceEquals(inner, a.ElementType) {
                    type
                } else {
                    ArrayTypeSymbol.Get(inner, a.Length)
                }
            }
            case r is RectangularArrayTypeSymbol {
                let inner = MaterializeType_Locked(r.ElementType) ?? r.ElementType
                return if object.ReferenceEquals(inner, r.ElementType) {
                    type
                } else {
                    RectangularArrayTypeSymbol.Get(inner, r.Rank)
                }
            }
            case ptr is PointerTypeSymbol {
                let inner = MaterializeType_Locked(ptr.PointeeType) ?? ptr.PointeeType
                return if object.ReferenceEquals(inner, ptr.PointeeType) {
                    type
                } else {
                    PointerTypeSymbol.Get(inner)
                }
            }
            case br is ByRefTypeSymbol {
                let inner = MaterializeType_Locked(br.PointeeType) ?? br.PointeeType
                return if object.ReferenceEquals(inner, br.PointeeType) {
                    type
                } else {
                    ByRefTypeSymbol.Get(inner)
                }
            }
            case seq is SequenceTypeSymbol {
                let inner = MaterializeType_Locked(seq.ElementType) ?? seq.ElementType
                return if object.ReferenceEquals(inner, seq.ElementType) {
                    type
                } else {
                    SequenceTypeSymbol.Get(inner)
                }
            }
            case aseq is AsyncSequenceTypeSymbol {
                let inner = MaterializeType_Locked(aseq.ElementType) ?? aseq.ElementType
                return if object.ReferenceEquals(inner, aseq.ElementType) {
                    type
                } else {
                    AsyncSequenceTypeSymbol.Get(inner)
                }
            }
            case ch is ChannelTypeSymbol {
                let inner = MaterializeType_Locked(ch.ElementType) ?? ch.ElementType
                return if object.ReferenceEquals(inner, ch.ElementType) {
                    type
                } else {
                    ChannelTypeSymbol.Get(inner, ch.Direction)
                }
            }
            case m is MapTypeSymbol {
                let k = MaterializeType_Locked(m.KeyType) ?? m.KeyType
                let v = MaterializeType_Locked(m.ValueType) ?? m.ValueType
                return if object.ReferenceEquals(k, m.KeyType) && object.ReferenceEquals(v, m.ValueType) {
                    type
                } else {
                    MapTypeSymbol.Get(k, v)
                }
            }
            case t is TupleTypeSymbol {
                let elems = MaterializeTypeArray_Locked(t.ElementTypes)
                return if elems.Equals(t.ElementTypes) {
                    type
                } else {
                    TupleTypeSymbol.Get(elems, t.ElementNames)
                }
            }
            case fn is FunctionTypeSymbol {
                let paramTypes = MaterializeTypeArray_Locked(fn.ParameterTypes)
                let retType = MaterializeType_Locked(fn.ReturnType) ?? fn.ReturnType
                return if paramTypes.Equals(fn.ParameterTypes) && object.ReferenceEquals(retType, fn.ReturnType) {
                    type
                } else {
                    FunctionTypeSymbol.Get(paramTypes, fn.IsVariadic, retType)
                }
            }
            case imp is ImportedTypeSymbol {
                if imp.TypeArguments.IsDefaultOrEmpty {
                    return type
                }
                let args = MaterializeTypeArray_Locked(imp.TypeArguments)
                return if args.Equals(imp.TypeArguments) {
                    type
                } else {
                    ImportedTypeSymbol.GetConstructed(imp.Type, imp.OpenDefinition, args)
                }
            }
            case fp is FunctionPointerTypeSymbol {
                let paramTypes = MaterializeTypeArray_Locked(fp.ParameterTypes)
                let retType = MaterializeType_Locked(fp.ReturnType) ?? fp.ReturnType
                return if paramTypes.Equals(fp.ParameterTypes) && object.ReferenceEquals(retType, fp.ReturnType) {
                    type
                } else {
                    fp.WithSignature(paramTypes, retType)
                }
            }
            default {
                return type
            }
        }
    }

    internal func RegisterMaterialized_Locked(original Symbol, clone Symbol) {
        inProgressByOriginal[original] = clone
    }

    private func NeedsTypeMaterialization(type TypeSymbol?, visited HashSet[TypeSymbol]? = nil) bool {
        if type == nil {
            return false
        }
        if needsTypeMemo.TryGetValue(type, out var cached) {
            return cached
        }
        if visited == nil {
            let seen = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            let result = NeedsTypeMaterializationCore(type, seen)
            if result {
                needsTypeMemo[type] = true
            } else {
                for visitedType in seen {
                    needsTypeMemo[visitedType] = false
                }
            }
            return result
        }
        let result = NeedsTypeMaterializationCore(type, visited)
        if result {
            needsTypeMemo[type] = true
        }
        return result
    }

    private func NeedsTypeMaterializationCore(type TypeSymbol, seen HashSet[TypeSymbol]) bool {
        if needsTypeMemo.TryGetValue(type, out var cached) {
            return cached
        }
        if !seen.Add(type) {
            return false
        }
        switch type {
            case s is StructSymbol {
                let target = s.Definition ?? s
                if HasMappedSyntax(target.RawDeclaration) || structMethods.ContainsKey(target) ||
                    staticInitializers.ContainsKey(s) || structStaticFieldInitializers.ContainsKey(s) ||
                    structInstanceFieldInitializers.ContainsKey(s) {
                    return true
                }
                if !s.TypeArguments.IsDefaultOrEmpty {
                    for arg in s.TypeArguments {
                        if NeedsTypeMaterialization(arg, seen) {
                            return true
                        }
                    }
                }
                if !s.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in s.EnclosingTypeArguments {
                        if NeedsTypeMaterialization(arg, seen) {
                            return true
                        }
                    }
                }
                if s.RawAnchoredContainingType is {} owner && NeedsTypeMaterialization(owner, seen) {
                    return true
                }
                if s.BaseClass is {} baseCls && NeedsTypeMaterialization(baseCls, seen) {
                    return true
                }
                if !s.Interfaces.IsDefaultOrEmpty {
                    for iface in s.Interfaces {
                        if NeedsTypeMaterialization(iface, seen) {
                            return true
                        }
                    }
                }
                if !target.Fields.IsDefaultOrEmpty {
                    for field in target.Fields {
                        if HasMappedSyntax(field.RawDeclaration) || NeedsTypeMaterialization(field.Type, seen) {
                            return true
                        }
                    }
                }
                if !target.StaticFields.IsDefaultOrEmpty {
                    for field in target.StaticFields {
                        if HasMappedSyntax(field.RawDeclaration) || NeedsTypeMaterialization(field.Type, seen) {
                            return true
                        }
                    }
                }
                if !target.ConstFields.IsDefaultOrEmpty {
                    for field in target.ConstFields {
                        if HasMappedSyntax(field.RawDeclaration) || NeedsTypeMaterialization(field.Type, seen) {
                            return true
                        }
                    }
                }
                if !target.Properties.IsDefaultOrEmpty {
                    for prop in target.Properties {
                        if PropertyNeedsTypeMaterialization(prop, seen) {
                            return true
                        }
                    }
                }
                if !target.StaticProperties.IsDefaultOrEmpty {
                    for prop in target.StaticProperties {
                        if PropertyNeedsTypeMaterialization(prop, seen) {
                            return true
                        }
                    }
                }
                if !target.Events.IsDefaultOrEmpty {
                    for ev in target.Events {
                        if HasMappedSyntax(ev.RawDeclaration) || eventAccessors.ContainsKey(ev) ||
                            NeedsTypeMaterialization(ev.Type, seen) {
                            return true
                        }
                    }
                }
                if !target.StaticEvents.IsDefaultOrEmpty {
                    for ev in target.StaticEvents {
                        if HasMappedSyntax(ev.RawDeclaration) || eventAccessors.ContainsKey(ev) ||
                            NeedsTypeMaterialization(ev.Type, seen) {
                            return true
                        }
                    }
                }
                if !target.Methods.IsDefaultOrEmpty {
                    for method in target.Methods {
                        if FunctionSignatureNeedsMaterialization(method, seen) {
                            return true
                        }
                    }
                }
                if !target.StaticMethods.IsDefaultOrEmpty {
                    for method in target.StaticMethods {
                        if FunctionSignatureNeedsMaterialization(method, seen) {
                            return true
                        }
                    }
                }
                if !target.ExplicitConstructors.IsDefaultOrEmpty {
                    for ctor in target.ExplicitConstructors {
                        if HasMappedSyntax(ctor.RawDeclaration) ||
                            FunctionSignatureNeedsMaterialization(ctor.Function, seen) {
                            return true
                        }
                    }
                }
                if !target.PrimaryConstructorParameters.IsDefaultOrEmpty {
                    for param in target.PrimaryConstructorParameters {
                        if HasMappedSyntax(param.RawDeclaringSyntax) || NeedsTypeMaterialization(param.Type, seen) {
                            return true
                        }
                    }
                }
                return false
            }
            case iface is InterfaceSymbol {
                let target = iface.Definition ?? iface
                if HasMappedSyntax(target.RawDeclaration) || interfaceStaticFieldInitializers.ContainsKey(iface) {
                    return true
                }
                if !iface.TypeArguments.IsDefaultOrEmpty {
                    for arg in iface.TypeArguments {
                        if NeedsTypeMaterialization(arg, seen) {
                            return true
                        }
                    }
                }
                if !iface.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in iface.EnclosingTypeArguments {
                        if NeedsTypeMaterialization(arg, seen) {
                            return true
                        }
                    }
                }
                if iface.RawAnchoredContainingType is {} owner && NeedsTypeMaterialization(owner, seen) {
                    return true
                }
                if !target.BaseInterfaces.IsDefaultOrEmpty {
                    for baseIface in target.BaseInterfaces {
                        if NeedsTypeMaterialization(baseIface, seen) {
                            return true
                        }
                    }
                }
                if !target.StaticFields.IsDefaultOrEmpty {
                    for field in target.StaticFields {
                        if HasMappedSyntax(field.RawDeclaration) || NeedsTypeMaterialization(field.Type, seen) {
                            return true
                        }
                    }
                }
                if !target.ConstFields.IsDefaultOrEmpty {
                    for field in target.ConstFields {
                        if HasMappedSyntax(field.RawDeclaration) || NeedsTypeMaterialization(field.Type, seen) {
                            return true
                        }
                    }
                }
                if !target.Properties.IsDefaultOrEmpty {
                    for prop in target.Properties {
                        if PropertyNeedsTypeMaterialization(prop, seen) {
                            return true
                        }
                    }
                }
                if !target.Events.IsDefaultOrEmpty {
                    for ev in target.Events {
                        if HasMappedSyntax(ev.RawDeclaration) || eventAccessors.ContainsKey(ev) ||
                            NeedsTypeMaterialization(ev.Type, seen) {
                            return true
                        }
                    }
                }
                if !target.Methods.IsDefaultOrEmpty {
                    for method in target.Methods {
                        if FunctionSignatureNeedsMaterialization(method, seen) {
                            return true
                        }
                    }
                }
                if !target.StaticMethods.IsDefaultOrEmpty {
                    for method in target.StaticMethods {
                        if FunctionSignatureNeedsMaterialization(method, seen) {
                            return true
                        }
                    }
                }
                if !target.PrivateMethods.IsDefaultOrEmpty {
                    for method in target.PrivateMethods {
                        if FunctionSignatureNeedsMaterialization(method, seen) {
                            return true
                        }
                    }
                }
                if !target.StaticPrivateMethods.IsDefaultOrEmpty {
                    for method in target.StaticPrivateMethods {
                        if FunctionSignatureNeedsMaterialization(method, seen) {
                            return true
                        }
                    }
                }
                return false
            }
            case en is EnumSymbol {
                if HasMappedSyntax((en.Definition ?? en).RawDeclaration) {
                    return true
                }
                if !en.EnclosingTypeArguments.IsDefaultOrEmpty {
                    for arg in en.EnclosingTypeArguments {
                        if NeedsTypeMaterialization(arg, seen) {
                            return true
                        }
                    }
                }
                return en.RawAnchoredContainingType is {} owner && NeedsTypeMaterialization(owner, seen)
            }
            case del is DelegateTypeSymbol {
                let target = del.Definition ?? del
                if HasMappedSyntax(target.RawDeclaration) {
                    return true
                }
                for param in target.Parameters {
                    if HasMappedSyntax(param.RawDeclaringSyntax) || NeedsTypeMaterialization(param.Type, seen) {
                        return true
                    }
                }
                if NeedsTypeMaterialization(target.ReturnType, seen) {
                    return true
                }
                if !del.TypeArguments.IsDefaultOrEmpty {
                    for arg in del.TypeArguments {
                        if NeedsTypeMaterialization(arg, seen) {
                            return true
                        }
                    }
                }
                return del.RawAnchoredContainingType is {} owner && NeedsTypeMaterialization(owner, seen)
            }
            case n is NullableTypeSymbol {
                return NeedsTypeMaterialization(n.UnderlyingType, seen)
            }
            case p is PlatformTypeSymbol {
                return NeedsTypeMaterialization(p.UnderlyingType, seen)
            }
            case s is SliceTypeSymbol {
                return NeedsTypeMaterialization(s.ElementType, seen)
            }
            case a is ArrayTypeSymbol {
                return NeedsTypeMaterialization(a.ElementType, seen)
            }
            case r is RectangularArrayTypeSymbol {
                return NeedsTypeMaterialization(r.ElementType, seen)
            }
            case ptr is PointerTypeSymbol {
                return NeedsTypeMaterialization(ptr.PointeeType, seen)
            }
            case br is ByRefTypeSymbol {
                return NeedsTypeMaterialization(br.PointeeType, seen)
            }
            case seq is SequenceTypeSymbol {
                return NeedsTypeMaterialization(seq.ElementType, seen)
            }
            case aseq is AsyncSequenceTypeSymbol {
                return NeedsTypeMaterialization(aseq.ElementType, seen)
            }
            case ch is ChannelTypeSymbol {
                return NeedsTypeMaterialization(ch.ElementType, seen)
            }
            case m is MapTypeSymbol {
                return NeedsTypeMaterialization(m.KeyType, seen) || NeedsTypeMaterialization(m.ValueType, seen)
            }
            case t is TupleTypeSymbol {
                for elem in t.ElementTypes {
                    if NeedsTypeMaterialization(elem, seen) {
                        return true
                    }
                }
                return false
            }
            case fn is FunctionTypeSymbol {
                if NeedsTypeMaterialization(fn.ReturnType, seen) {
                    return true
                }
                for param in fn.ParameterTypes {
                    if NeedsTypeMaterialization(param, seen) {
                        return true
                    }
                }
                return false
            }
            case imp is ImportedTypeSymbol {
                if !imp.TypeArguments.IsDefaultOrEmpty {
                    for arg in imp.TypeArguments {
                        if NeedsTypeMaterialization(arg, seen) {
                            return true
                        }
                    }
                }
                return false
            }
            case fp is FunctionPointerTypeSymbol {
                if NeedsTypeMaterialization(fp.ReturnType, seen) {
                    return true
                }
                if !fp.ParameterTypes.IsDefaultOrEmpty {
                    for param in fp.ParameterTypes {
                        if NeedsTypeMaterialization(param, seen) {
                            return true
                        }
                    }
                }
                return false
            }
            default {
                return false
            }
        }
    }

    private func FunctionSignatureNeedsMaterialization(fn FunctionSymbol?, seen HashSet[TypeSymbol]) bool {
        if fn == nil {
            return false
        }
        if HasMappedSyntax(fn.RawDeclaration) || stateMachineTypes.ContainsKey(fn) ||
            NeedsTypeMaterialization(fn.Type, seen) ||
            NeedsTypeMaterialization(fn.ExplicitInterfaceClauseTarget, seen) ||
            NeedsTypeMaterialization(fn.ExplicitInterfaceSlotContainingType, seen) ||
            NeedsTypeMaterialization(fn.ExternalOverrideContainingType, seen) ||
            (
            fn.OverriddenMethod is {} ov &&
                (HasMappedSyntax(ov.RawDeclaration) || NeedsTypeMaterialization(ov.RawAnchoredContainingType, seen))
        ) ||
            (
            fn.ExplicitInterfaceMember is {} em &&
                (HasMappedSyntax(em.RawDeclaration) || NeedsTypeMaterialization(em.RawAnchoredContainingType, seen))
        ) {
            return true
        }
        for param in fn.Parameters {
            if HasMappedSyntax(param.RawDeclaringSyntax) || NeedsTypeMaterialization(param.Type, seen) {
                return true
            }
        }
        return false
    }

    private func PropertyNeedsTypeMaterialization(prop PropertySymbol, seen HashSet[TypeSymbol]) bool {
        if HasMappedSyntax(prop.RawDeclaration) || propertyAccessors.ContainsKey(prop) ||
            NeedsTypeMaterialization(prop.Type, seen) ||
            NeedsTypeMaterialization(prop.ExplicitInterfaceClauseTarget, seen) ||
            NeedsTypeMaterialization(prop.ExplicitInterfaceSlotContainingType, seen) ||
            NeedsTypeMaterialization(prop.ExternalOverrideContainingType, seen) ||
            (
            prop.OverriddenProperty is {} ov &&
                (HasMappedSyntax(ov.RawDeclaration) || NeedsTypeMaterialization(ov.RawAnchoredContainingType, seen))
        ) ||
            (
            prop.ExplicitInterfaceMember is {} em &&
                (HasMappedSyntax(em.RawDeclaration) || NeedsTypeMaterialization(em.RawAnchoredContainingType, seen))
        ) {
            return true
        }
        for param in prop.Parameters {
            if HasMappedSyntax(param.RawDeclaringSyntax) || NeedsTypeMaterialization(param.Type, seen) {
                return true
            }
        }
        return false
    }

    private func NeedsMaterialization(symbol Symbol) bool {
        switch symbol {
            case t is TypeSymbol {
                return NeedsTypeMaterialization(t)
            }
            case fn is FunctionSymbol {
                if HasMappedSyntax(fn.RawDeclaration) || stateMachineTypes.ContainsKey(fn) {
                    return true
                }
                if NeedsTypeMaterialization(fn.ReceiverType) ||
                    NeedsTypeMaterialization(fn.StaticOwnerType) ||
                    NeedsTypeMaterialization(fn.ExtensionReceiverType) ||
                    NeedsTypeMaterialization(fn.RawAnchoredContainingType) ||
                    NeedsTypeMaterialization(fn.Type) ||
                    NeedsTypeMaterialization(fn.ExplicitInterfaceClauseTarget) ||
                    NeedsTypeMaterialization(fn.ExplicitInterfaceSlotContainingType) ||
                    NeedsTypeMaterialization(fn.ExternalOverrideContainingType) ||
                    (
                    fn.OverriddenMethod is {} ov &&
                        (HasMappedSyntax(ov.RawDeclaration) || NeedsTypeMaterialization(ov.RawAnchoredContainingType))
                ) ||
                    (
                    fn.ExplicitInterfaceMember is {} em &&
                        (HasMappedSyntax(em.RawDeclaration) || NeedsTypeMaterialization(em.RawAnchoredContainingType))
                ) ||
                    (fn.ThisParameter is {} tp && NeedsTypeMaterialization(tp.Type)) ||
                    (
                    fn.ExplicitReceiverParameter is {} erp &&
                        (HasMappedSyntax(erp.RawDeclaringSyntax) || NeedsTypeMaterialization(erp.Type))
                ) {
                    return true
                }
                for param in fn.Parameters {
                    if HasMappedSyntax(param.RawDeclaringSyntax) || NeedsTypeMaterialization(param.Type) {
                        return true
                    }
                }
                return false
            }
            case em is EnumMemberSymbol {
                return NeedsTypeMaterialization(em.EnumType) || NeedsTypeMaterialization(em.RawAnchoredContainingType)
            }
            case p is ParameterSymbol {
                return HasMappedSyntax(p.RawDeclaringSyntax) || NeedsTypeMaterialization(p.Type)
            }
            case f is FieldSymbol {
                return HasMappedSyntax(f.RawDeclaration) ||
                    NeedsTypeMaterialization(f.RawAnchoredContainingType) ||
                    NeedsTypeMaterialization(f.Type)
            }
            case prop is PropertySymbol {
                if HasMappedSyntax(prop.RawDeclaration) || propertyAccessors.ContainsKey(prop) ||
                    NeedsTypeMaterialization(prop.RawAnchoredContainingType) ||
                    NeedsTypeMaterialization(prop.Type) ||
                    NeedsTypeMaterialization(prop.ExplicitInterfaceClauseTarget) ||
                    NeedsTypeMaterialization(prop.ExplicitInterfaceSlotContainingType) ||
                    NeedsTypeMaterialization(prop.ExternalOverrideContainingType) ||
                    (
                    prop.OverriddenProperty is {} ov &&
                        (HasMappedSyntax(ov.RawDeclaration) || NeedsTypeMaterialization(ov.RawAnchoredContainingType))
                ) ||
                    (
                    prop.ExplicitInterfaceMember is {} em &&
                        (HasMappedSyntax(em.RawDeclaration) || NeedsTypeMaterialization(em.RawAnchoredContainingType))
                ) {
                    return true
                }
                for param in prop.Parameters {
                    if HasMappedSyntax(param.RawDeclaringSyntax) || NeedsTypeMaterialization(param.Type) {
                        return true
                    }
                }
                return false
            }
            case ev is EventSymbol {
                return HasMappedSyntax(ev.RawDeclaration) || eventAccessors.ContainsKey(ev) ||
                    NeedsTypeMaterialization(ev.RawAnchoredContainingType) ||
                    NeedsTypeMaterialization(ev.Type) ||
                    NeedsTypeMaterialization(ev.ExplicitInterfaceClauseTarget) ||
                    NeedsTypeMaterialization(ev.ExplicitInterfaceSlotContainingType) ||
                    NeedsTypeMaterialization(ev.ExternalOverrideContainingType) ||
                    (
                    ev.OverriddenEvent is {} ov &&
                        (HasMappedSyntax(ov.RawDeclaration) || NeedsTypeMaterialization(ov.RawAnchoredContainingType))
                ) ||
                    (
                    ev.ExplicitInterfaceMember is {} em &&
                        (HasMappedSyntax(em.RawDeclaration) || NeedsTypeMaterialization(em.RawAnchoredContainingType))
                )
            }
            case alias is TypeAliasSymbol {
                return HasMappedSyntax(alias.RawDeclaration) || NeedsTypeMaterialization(alias.Target)
            }
            case imp is ImportSymbol {
                return HasMappedSyntax(imp.RawDeclaration)
            }
            case v is VariableSymbol {
                return HasMappedSyntax(v.RawDeclaringSyntax) || NeedsTypeMaterialization(v.Type)
            }
            default {
                return false
            }
        }
    }

    private sealed class BoundNodeMaterializer : BoundTreeRewriter {
        private let overlay SymbolMemberOverlay
        private let cache Dictionary[BoundNode, BoundNode]

        internal init(overlay SymbolMemberOverlay, cache Dictionary[BoundNode, BoundNode]) {
            this.overlay = overlay
            this.cache = cache
        }

        internal func Materialize(node BoundNode) BoundNode -> switch node {
            case expr is BoundExpression: RewriteExpression(expr)
            case stmt is BoundStatement: RewriteStatement(stmt)
            case pattern is BoundPattern: RewritePattern(pattern)
            default: node
        }

        override func RewriteExpression(node BoundExpression) BoundExpression {
            if cache.TryGetValue(node, out var cached) && cached is BoundExpression cachedExpr {
                return cachedExpr
            }
            let rewritten = base.RewriteExpression(node)
            cache[node] = rewritten
            if !object.ReferenceEquals(rewritten, node) {
                cache[rewritten] = rewritten
            }
            return rewritten
        }

        override func RewriteStatement(node BoundStatement) BoundStatement {
            if cache.TryGetValue(node, out var cached) && cached is BoundStatement cachedStmt {
                return cachedStmt
            }
            let rewritten = base.RewriteStatement(node)
            cache[node] = rewritten
            if !object.ReferenceEquals(rewritten, node) {
                cache[rewritten] = rewritten
            }
            return rewritten
        }

        private func MatSym[T Symbol](symbol T) T -> overlay.MaterializeSymbol_Locked(symbol) as T ?? symbol

        private func MatSymOpt[T Symbol](symbol T?) T? -> if symbol != nil {
            overlay.MaterializeSymbol_Locked(symbol) as T? ?? symbol
        } else {
            default(T?)
        }

        private func MatType(type TypeSymbol) TypeSymbol -> overlay.MaterializeType_Locked(type) ?? type

        private func MatTypeOpt(type TypeSymbol?) TypeSymbol? -> overlay.MaterializeType_Locked(type)

        private func MatTypeArray(types ImmutableArray[TypeSymbol]) ImmutableArray[TypeSymbol] ->
        overlay.MaterializeTypeArray_Locked(types)

        private func MatExprArray(expressions ImmutableArray[BoundExpression]) ImmutableArray[BoundExpression] {
            var builder ImmutableArray[BoundExpression].Builder? = nil
            for var i = 0; i < expressions.Length; i++ {
                let oldExpr = expressions[i]
                let newExpr = RewriteExpression(oldExpr)
                if !object.ReferenceEquals(newExpr, oldExpr) && builder == nil {
                    builder = ImmutableArray.CreateBuilder[BoundExpression](expressions.Length)
                    for var j = 0; j < i; j++ {
                        builder.Add(expressions[j])
                    }
                }
                builder?.Add(newExpr)
            }
            return if builder != nil {
                builder.MoveToImmutable()
            } else {
                expressions
            }
        }

        private func MatStmtArray(statements ImmutableArray[BoundStatement]) ImmutableArray[BoundStatement] {
            if statements.IsDefaultOrEmpty {
                return statements
            }
            var builder ImmutableArray[BoundStatement].Builder? = nil
            for var i = 0; i < statements.Length; i++ {
                let oldStmt = statements[i]
                let newStmt = RewriteStatement(oldStmt)
                if !object.ReferenceEquals(newStmt, oldStmt) && builder == nil {
                    builder = ImmutableArray.CreateBuilder[BoundStatement](statements.Length)
                    for var j = 0; j < i; j++ {
                        builder.Add(statements[j])
                    }
                }
                builder?.Add(newStmt)
            }
            return if builder != nil {
                builder.MoveToImmutable()
            } else {
                statements
            }
        }

        private func CopyCallMeta(
            source BoundCallOperationExpression,
            target BoundCallOperationExpression,
            elidedStmts ImmutableArray[BoundStatement]
        ) {
            target.IsElidedConditionalCall = source.IsElidedConditionalCall
            target.ConditionalElisionChecked = source.ConditionalElisionChecked
            if !elidedStmts.IsDefaultOrEmpty {
                target.ElidedSourceStatements = elidedStmts
            }
            source.CopyMemberGroupTo(target)
            source.CopyStaticQualifierTo(target)
            source.CopyLogicalCompletionTo(target)
        }

        protected override func RewriteVariableDeclaration(node BoundVariableDeclaration) BoundStatement {
            let variable = MatSym(node.Variable)
            let initExpr = if node.Initializer != nil {
                RewriteExpression(node.Initializer)
            } else {
                default(BoundExpression?)
            }
            if object.ReferenceEquals(variable, node.Variable) && object.ReferenceEquals(initExpr, node.Initializer) {
                return node
            }
            return BoundVariableDeclaration(node.Syntax, variable, initExpr, node.ConstantValue)
        }

        protected override func RewriteVariableExpression(node BoundVariableExpression) BoundExpression {
            let variable = MatSym(node.Variable)
            let narrowed = MatTypeOpt(node.NarrowedType)
            if object.ReferenceEquals(variable, node.Variable) && object.ReferenceEquals(narrowed, node.NarrowedType) {
                return node
            }
            return BoundVariableExpression(node.Syntax, variable, narrowed)
        }

        protected override func RewriteAssignmentExpression(node BoundAssignmentExpression) BoundExpression {
            let variable = MatSym(node.Variable)
            let expr = RewriteExpression(node.Expression)
            if object.ReferenceEquals(variable, node.Variable) && object.ReferenceEquals(expr, node.Expression) {
                return node
            }
            return BoundAssignmentExpression(node.Syntax, variable, expr)
        }

        protected override func RewriteLiteralExpression(node BoundLiteralExpression) BoundExpression {
            let type = MatType(node.Type)
            if object.ReferenceEquals(type, node.Type) {
                return node
            }
            return BoundLiteralExpression(node.Syntax, node.Value, type, node.ImportedConstantField)
        }

        protected override func RewriteDefaultExpression(node BoundDefaultExpression) BoundExpression {
            let type = MatType(node.Type)
            if object.ReferenceEquals(type, node.Type) {
                return node
            }
            return BoundDefaultExpression(node.Syntax, type)
        }

        protected override func RewriteConversionExpression(node BoundConversionExpression) BoundExpression {
            let expr = RewriteExpression(node.Expression)
            let type = MatType(node.Type)
            if object.ReferenceEquals(expr, node.Expression) && object.ReferenceEquals(type, node.Type) {
                return node
            }
            let copy = BoundConversionExpression(node.Syntax, type, expr, node.IsChecked){
                IsPatternInputConversion = node.IsPatternInputConversion
            }
            if node.ImplicitConversionOperand != nil && object.ReferenceEquals(
                node.ImplicitConversionOperand,
                node.Expression
            ) {
                copy.ImplicitConversionOperand = expr
            }
            return copy
        }

        protected override func RewriteCallExpression(node BoundCallExpression) BoundExpression {
            let fn = MatSym(node.Function)
            let args = MatExprArray(node.Arguments)
            let retType = MatTypeOpt(node.ReturnType)
            let ownerStruct = MatSymOpt(node.StaticGenericOwnerType)
            let ownerIface = MatSymOpt(node.StaticGenericInterfaceOwnerType)
            let typeArgs = MatTypeArray(node.MethodTypeArguments)
            let elidedStmts = MatStmtArray(node.ElidedSourceStatements)
            if object.ReferenceEquals(fn, node.Function) && args.Equals(node.Arguments) && object.ReferenceEquals(
                retType,
                node.ReturnType
            ) &&
                object.ReferenceEquals(ownerStruct, node.StaticGenericOwnerType) && object.ReferenceEquals(
                ownerIface,
                node.StaticGenericInterfaceOwnerType
            ) &&
                typeArgs.Equals(node.MethodTypeArguments) && elidedStmts.Equals(node.ElidedSourceStatements) {
                return node
            }
            let copy = BoundCallExpression(node.Syntax, fn, args, retType, node.IsConditionalElided){
                StaticGenericOwnerType = ownerStruct,
                StaticGenericInterfaceOwnerType = ownerIface,
                MethodTypeArguments = typeArgs
            }
            CopyCallMeta(node, copy, elidedStmts)
            return copy
        }

        protected override func RewriteUserInstanceCallExpression(
            node BoundUserInstanceCallExpression
        ) BoundExpression {
            let receiver = RewriteExpression(node.Receiver)
            let method = MatSym(node.Method)
            let args = MatExprArray(node.Arguments)
            let typeArgs = MatTypeArray(node.MethodTypeArguments)
            let constrainedIface = MatTypeOpt(node.ConstrainedInterfaceType)
            let matReturn = if node.IsElidedConditionalCall {
                default(TypeSymbol?)
            } else {
                MatType(node.Type)
            }
            let elidedStmts = MatStmtArray(node.ElidedSourceStatements)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(method, node.Method) &&
                args.Equals(node.Arguments) && typeArgs.Equals(node.MethodTypeArguments) && object.ReferenceEquals(
                constrainedIface,
                node.ConstrainedInterfaceType
            ) &&
                (node.IsElidedConditionalCall || object.ReferenceEquals(matReturn, node.Type)) &&
                elidedStmts.Equals(node.ElidedSourceStatements) {
                return node
            }
            let copy = BoundUserInstanceCallExpression(
                node.Syntax,
                receiver,
                method,
                args,
                matReturn,
                node.ConstrainedReceiverTypeParameter,
                constrainedIface
            ){MethodTypeArguments = typeArgs}
            CopyCallMeta(node, copy, elidedStmts)
            return copy
        }

        protected override func RewriteBaseInterfaceCallExpression(
            node BoundBaseInterfaceCallExpression
        ) BoundExpression {
            let receiver = RewriteExpression(node.Receiver)
            let iface = MatSym(node.Interface)
            let method = MatSym(node.Method)
            let propSym = MatSymOpt(node.Property)
            let args = MatExprArray(node.Arguments)
            let typeArgs = MatTypeArray(node.MethodTypeArguments)
            let matReturn = if node.IsElidedConditionalCall {
                default(TypeSymbol?)
            } else {
                MatType(node.Type)
            }
            let elidedStmts = MatStmtArray(node.ElidedSourceStatements)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(iface, node.Interface) &&
                object.ReferenceEquals(method, node.Method) && object.ReferenceEquals(propSym, node.Property) &&
                args.Equals(node.Arguments) && typeArgs.Equals(node.MethodTypeArguments) &&
                (node.IsElidedConditionalCall || object.ReferenceEquals(matReturn, node.Type)) &&
                elidedStmts.Equals(node.ElidedSourceStatements) {
                return node
            }
            let copy = BoundBaseInterfaceCallExpression(
                node.Syntax,
                receiver,
                iface,
                method,
                args,
                matReturn,
                propSym,
                node.IsSetterAccessor
            ){MethodTypeArguments = typeArgs}
            CopyCallMeta(node, copy, elidedStmts)
            return copy
        }

        protected override func RewriteBaseClassCallExpression(node BoundBaseClassCallExpression) BoundExpression {
            let receiver = RewriteExpression(node.Receiver)
            let baseClass = MatSym(node.BaseClass)
            let method = MatSymOpt(node.Method)
            let propSym = MatSymOpt(node.Property)
            let args = MatExprArray(node.Arguments)
            let typeArgs = MatTypeArray(node.MethodTypeArguments)
            let matReturn = MatType(node.Type)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(baseClass, node.BaseClass) &&
                object.ReferenceEquals(method, node.Method) && object.ReferenceEquals(propSym, node.Property) &&
                args.Equals(node.Arguments) && typeArgs.Equals(node.MethodTypeArguments) && object.ReferenceEquals(
                matReturn,
                node.Type
            ) {
                return node
            }
            let copy = BoundBaseClassCallExpression(
                node.Syntax,
                receiver,
                baseClass,
                method,
                args,
                matReturn,
                propSym,
                node.IsSetterAccessor
            ){MethodTypeArguments = typeArgs}
            node.CopyMemberGroupTo(copy)
            return copy
        }

        protected override func RewriteFieldAccessExpression(node BoundFieldAccessExpression) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let structType = MatSymOpt(node.StructType)
            let ifaceType = MatSymOpt(node.InterfaceType)
            let field = MatSym(node.Field)
            let substType = MatTypeOpt(node.SubstitutedType)
            let narrowed = MatTypeOpt(node.NarrowedType)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(structType, node.StructType) &&
                object.ReferenceEquals(ifaceType, node.InterfaceType) && object.ReferenceEquals(field, node.Field) &&
                object.ReferenceEquals(substType, node.SubstitutedType) && object.ReferenceEquals(
                narrowed,
                node.NarrowedType
            ) {
                return node
            }
            return if ifaceType != nil {
                BoundFieldAccessExpression(node.Syntax, field, ifaceType, substType, narrowed)
            } else {
                BoundFieldAccessExpression(node.Syntax, receiver, structType, field, substType, narrowed)
            }
        }

        protected override func RewritePropertyAccessExpression(node BoundPropertyAccessExpression) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let structType = MatSymOpt(node.StructType)
            let ifaceType = MatSymOpt(node.InterfaceType)
            let propSym = MatSym(node.Property)
            let substType = MatTypeOpt(node.SubstitutedType)
            let narrowed = MatTypeOpt(node.NarrowedType)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(structType, node.StructType) &&
                object.ReferenceEquals(ifaceType, node.InterfaceType) && object.ReferenceEquals(
                propSym,
                node.Property
            ) &&
                object.ReferenceEquals(substType, node.SubstitutedType) && object.ReferenceEquals(
                narrowed,
                node.NarrowedType
            ) {
                return node
            }
            return BoundPropertyAccessExpression(
                node.Syntax,
                receiver,
                structType,
                propSym,
                substType,
                narrowed,
                ifaceType
            )
        }

        protected override func RewriteNullConditionalAccessExpression(
            node BoundNullConditionalAccessExpression
        ) BoundExpression {
            let receiver = RewriteExpression(node.Receiver)
            let capture = MatSym(node.Capture)
            let whenNotNull = RewriteExpression(node.WhenNotNull)
            let type = MatType(node.Type)
            let resultSlot = MatSymOpt(node.ResultSlot)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(capture, node.Capture) &&
                object.ReferenceEquals(whenNotNull, node.WhenNotNull) && object.ReferenceEquals(type, node.Type) &&
                object.ReferenceEquals(resultSlot, node.ResultSlot) {
                return node
            }
            return BoundNullConditionalAccessExpression(node.Syntax, receiver, capture, whenNotNull, type, resultSlot)
        }

        protected override func RewriteBlockExpression(node BoundBlockExpression) BoundExpression {
            let stmts = MatStmtArray(node.Statements)
            let expr = RewriteExpression(node.Expression)
            let captured = if node.CapturedIndexExpression is {} capturedExpr {
                RewriteExpression(capturedExpr)
            } else {
                default(BoundExpression?)
            }
            if stmts.Equals(node.Statements) && object.ReferenceEquals(expr, node.Expression) && object.ReferenceEquals(
                captured,
                node.CapturedIndexExpression
            ) {
                return node
            }
            return BoundBlockExpression(node.Syntax, stmts, expr){CapturedIndexExpression = captured}
        }

        protected override func RewriteConstructorCallExpression(node BoundConstructorCallExpression) BoundExpression {
            let structType = MatSym(node.StructType)
            let args = MatExprArray(node.Arguments)
            let ctor = if node.SelectedConstructor is {} selectedCtor {
                overlay.MaterializeConstructor_Locked(selectedCtor)
            } else {
                default(ConstructorSymbol?)
            }
            if object.ReferenceEquals(structType, node.StructType) && args.Equals(node.Arguments) &&
                object.ReferenceEquals(ctor, node.SelectedConstructor) {
                return node
            }
            return BoundConstructorCallExpression(node.Syntax, structType, args, ctor){
                ConstructorGroup = node.ConstructorGroup
            }
        }

        protected override func RewriteArrayCreationExpression(node BoundArrayCreationExpression) BoundExpression {
            let container = MatType(node.ContainerType)
            if container is RectangularArrayTypeSymbol rectangular {
                let dims = MatExprArray(node.DimensionExpressions)
                let elems = MatExprArray(node.Elements)
                if object.ReferenceEquals(container, node.ContainerType) && dims.Equals(node.DimensionExpressions) &&
                    elems.Equals(node.Elements) {
                    return node
                }
                return BoundArrayCreationExpression.CreateRectangular(
                    node.Syntax,
                    rectangular,
                    dims,
                    elems,
                    node.RectangularLengths
                )
            }
            if node.LengthExpression != nil {
                let len = RewriteExpression(node.LengthExpression)
                if object.ReferenceEquals(container, node.ContainerType) && object.ReferenceEquals(
                    len,
                    node.LengthExpression
                ) {
                    return node
                }
                return BoundArrayCreationExpression(node.Syntax, container, len)
            }
            let elems = MatExprArray(node.Elements)
            if object.ReferenceEquals(container, node.ContainerType) && elems.Equals(node.Elements) {
                return node
            }
            return BoundArrayCreationExpression(node.Syntax, container, elems)
        }

        protected override func RewriteTupleLiteralExpression(node BoundTupleLiteralExpression) BoundExpression {
            let tupleType = MatType(node.TupleType) as TupleTypeSymbol ?? node.TupleType
            let elems = MatExprArray(node.Elements)
            if object.ReferenceEquals(tupleType, node.TupleType) && elems.Equals(node.Elements) {
                return node
            }
            return BoundTupleLiteralExpression(node.Syntax, tupleType, elems, node.NarrowedElementReads)
        }

        protected override func RewriteTupleElementAccessExpression(
            node BoundTupleElementAccessExpression
        ) BoundExpression {
            let receiver = RewriteExpression(node.Receiver)
            let tupleType = MatType(node.TupleType) as TupleTypeSymbol ?? node.TupleType
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(tupleType, node.TupleType) {
                return node
            }
            return BoundTupleElementAccessExpression(node.Syntax, receiver, tupleType, node.Index)
        }

        protected override func RewriteIndexExpression(node BoundIndexExpression) BoundExpression {
            let target = RewriteExpression(node.Target)
            let indices = MatExprArray(node.Indices)
            let resultType = MatType(node.Type)
            if object.ReferenceEquals(target, node.Target) && indices.Equals(node.Indices) && object.ReferenceEquals(
                resultType,
                node.Type
            ) {
                return node
            }
            return BoundIndexExpression(node.Syntax, target, indices, resultType)
        }

        protected override func RewriteConditionalExpression(node BoundConditionalExpression) BoundExpression {
            let cond = RewriteExpression(node.Condition)
            let whenTrue = RewriteExpression(node.WhenTrue)
            let whenFalse = RewriteExpression(node.WhenFalse)
            let type = MatType(node.Type)
            if object.ReferenceEquals(cond, node.Condition) && object.ReferenceEquals(whenTrue, node.WhenTrue) &&
                object.ReferenceEquals(whenFalse, node.WhenFalse) && object.ReferenceEquals(type, node.Type) {
                return node
            }
            return BoundConditionalExpression(node.Syntax, cond, whenTrue, whenFalse, type)
        }

        protected override func RewriteMethodGroupExpression(node BoundMethodGroupExpression) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let owner = MatSymOpt(node.StaticOwnerType)
            let fn = MatSymOpt(node.Function)
            let fnType = MatTypeOpt(node.FunctionType) as FunctionTypeSymbol?
            let typeArgs = MatTypeArray(node.MethodTypeArguments)
            if fnType != nil && fn != nil {
                if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(
                    owner,
                    node.StaticOwnerType
                ) &&
                    object.ReferenceEquals(fn, node.Function) && object.ReferenceEquals(fnType, node.FunctionType) &&
                    typeArgs.Equals(node.MethodTypeArguments) {
                    return node
                }
                return BoundMethodGroupExpression(node.Syntax, receiver, fn, fnType, owner, typeArgs){
                    ForceNonVirtualDispatch = node.ForceNonVirtualDispatch,
                    HasTargetDelegateType = node.HasTargetDelegateType
                }
            }
            let candidates = overlay.MaterializeFunctionArray(node.Candidates)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(owner, node.StaticOwnerType) &&
                candidates.Equals(node.Candidates) {
                return node
            }
            return BoundMethodGroupExpression(node.Syntax, receiver, candidates, owner){
                ForceNonVirtualDispatch = node.ForceNonVirtualDispatch,
                HasTargetDelegateType = node.HasTargetDelegateType
            }
        }

        protected override func RewriteIndirectCallExpression(node BoundIndirectCallExpression) BoundExpression {
            let target = RewriteExpression(node.Target)
            let fnType = MatType(node.FunctionType) as FunctionTypeSymbol ?? node.FunctionType
            let args = MatExprArray(node.Arguments)
            if object.ReferenceEquals(target, node.Target) && object.ReferenceEquals(fnType, node.FunctionType) &&
                args.Equals(node.Arguments) {
                return node
            }
            return BoundIndirectCallExpression(node.Syntax, target, fnType, args, node.ArgumentRefKinds)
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

    internal func ResolveNonNullSyntax[TNode SyntaxNode](node TNode) TNode {
        let overlay = current
        if overlay == nil || node == nil {
            return node
        }
        return overlay.ResolveNonNullSyntax(node)
    }
}

/// Emission-local store for nested-generic reified type parameter vectors so concurrent
/// emissions never mutate shared base symbols (#6269).
internal class EmitTypeParameterOverlay {
    private let structTypeParams ConcurrentDictionary[
        StructSymbol,
        ImmutableArray[TypeParameterSymbol]
    ] = ConcurrentDictionary[StructSymbol, ImmutableArray[TypeParameterSymbol]](ReferenceEqualityComparer.Instance)
    private let enumTypeParams ConcurrentDictionary[
        EnumSymbol,
        ImmutableArray[TypeParameterSymbol]
    ] = ConcurrentDictionary[EnumSymbol, ImmutableArray[TypeParameterSymbol]](ReferenceEqualityComparer.Instance)
    private let interfaceTypeParams ConcurrentDictionary[
        InterfaceSymbol,
        ImmutableArray[TypeParameterSymbol]
    ] = ConcurrentDictionary[InterfaceSymbol, ImmutableArray[TypeParameterSymbol]](ReferenceEqualityComparer.Instance)

    internal func SetStructTypeParameters(symbol StructSymbol, parameters ImmutableArray[TypeParameterSymbol]) {
        structTypeParams[symbol] = parameters
    }

    internal func TryGetStructTypeParameters(
        symbol StructSymbol,
        out parameters ImmutableArray[TypeParameterSymbol]
    ) bool {
        if structTypeParams.Count > 0 && structTypeParams.TryGetValue(symbol, out parameters) {
            return true
        }
        parameters = ImmutableArray[TypeParameterSymbol].Empty
        return false
    }

    internal func SetEnumTypeParameters(symbol EnumSymbol, parameters ImmutableArray[TypeParameterSymbol]) {
        enumTypeParams[symbol] = parameters
    }

    internal func TryGetEnumTypeParameters(symbol EnumSymbol, out parameters ImmutableArray[TypeParameterSymbol]) bool {
        if enumTypeParams.Count > 0 && enumTypeParams.TryGetValue(symbol, out parameters) {
            return true
        }
        parameters = ImmutableArray[TypeParameterSymbol].Empty
        return false
    }

    internal func SetInterfaceTypeParameters(symbol InterfaceSymbol, parameters ImmutableArray[TypeParameterSymbol]) {
        interfaceTypeParams[symbol] = parameters
    }

    internal func TryGetInterfaceTypeParameters(
        symbol InterfaceSymbol,
        out parameters ImmutableArray[TypeParameterSymbol]
    ) bool {
        if interfaceTypeParams.Count > 0 && interfaceTypeParams.TryGetValue(symbol, out parameters) {
            return true
        }
        parameters = ImmutableArray[TypeParameterSymbol].Empty
        return false
    }
}

/// Ambient thread-local scope for (cref:EmitTypeParameterOverlay) during metadata emission (#6269).
internal shared class EmitTypeParameterContext {
    @ThreadStatic
    private var current EmitTypeParameterOverlay?

    internal struct Scope : IDisposable {
        private let previous EmitTypeParameterOverlay?
        private let active bool

        internal init(previous EmitTypeParameterOverlay?, active bool) {
            this.previous = previous
            this.active = active
        }

        func Dispose() {
            if active {
                EmitTypeParameterContext.current = previous
            }
        }
    }

    internal prop Active EmitTypeParameterOverlay? -> current

    internal func Enter(overlay EmitTypeParameterOverlay?) Scope {
        let previous = current
        if object.ReferenceEquals(previous, overlay) {
            return Scope(previous, active: false)
        }
        current = overlay
        return Scope(previous, active: true)
    }
}
