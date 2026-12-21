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
    private var hasStructMethods int32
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
    private let topLevelDiagnosticRelocator((Diagnostic) -> Diagnostic?)?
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
        ),
        topLevelDiagnosticRelocator((Diagnostic) -> Diagnostic?)? = nil
    ) {
        this.syntaxMap = syntaxMap
        this.propertyAccessors = propertyAccessors
        this.eventAccessors = eventAccessors
        this.structMethods = ConcurrentDictionary[StructSymbol, StructMethodOverlay](
            structMethods,
            ReferenceEqualityComparer.Instance
        )
        this.hasStructMethods = if structMethods.Count > 0 {
            1
        } else {
            0
        }
        this.repointedTrees = repointedTrees
        this.topLevelDiagnosticRelocator = topLevelDiagnosticRelocator
    }

    internal prop TopLevelDiagnosticRelocator((Diagnostic) -> Diagnostic?)? -> topLevelDiagnosticRelocator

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
        if Volatile.Read(&hasStructMethods) == 0 {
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
        Volatile.Write(&hasStructMethods, 1)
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
        Volatile.Write(&hasStructMethods, 1)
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
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let unwrapped = UnwrapType_Locked(nullableUnderlying)
            return if object.ReferenceEquals(unwrapped, nullableUnderlying) {
                type
            } else {
                NullableTypeSymbol.Get(unwrapped)
            }
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            let unwrapped = UnwrapType_Locked(platformUnderlying)
            return if object.ReferenceEquals(unwrapped, platformUnderlying) {
                type
            } else {
                PlatformTypeSymbol.Get(unwrapped)
            }
        }
        switch type {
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

    internal func MaterializeNullableTypeArray_Locked(types ImmutableArray[TypeSymbol?]) ImmutableArray[TypeSymbol?] {
        if types.IsDefaultOrEmpty {
            return types
        }
        var builder ImmutableArray[TypeSymbol?].Builder? = nil
        for var i = 0; i < types.Length; i++ {
            let item = types[i]
            let materialized = MaterializeType_Locked(item)
            if !object.ReferenceEquals(materialized, item) && builder == nil {
                builder = ImmutableArray.CreateBuilder[TypeSymbol?](types.Length)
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
            case impCls is ImportedClassSymbol: impCls.CloneForForkView(this)
            case impFn is ImportedFunctionSymbol: impFn.CloneForForkView(this)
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
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            let inner = MaterializeType_Locked(nullableUnderlying) ?? nullableUnderlying
            return if object.ReferenceEquals(inner, nullableUnderlying) {
                type
            } else {
                NullableTypeSymbol.Get(inner)
            }
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            let inner = MaterializeType_Locked(platformUnderlying) ?? platformUnderlying
            return if object.ReferenceEquals(inner, platformUnderlying) {
                type
            } else {
                PlatformTypeSymbol.Get(inner)
            }
        }
        switch type {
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
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return NeedsTypeMaterialization(nullableUnderlying, seen)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return NeedsTypeMaterialization(platformUnderlying, seen)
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
                            (
                                HasMappedSyntax(ov.RawDeclaration) ||
                                    NeedsTypeMaterialization(ov.RawAnchoredContainingType)
                            )
                    ) ||
                    (
                        fn.ExplicitInterfaceMember is {} em &&
                            (
                                HasMappedSyntax(em.RawDeclaration) ||
                                    NeedsTypeMaterialization(em.RawAnchoredContainingType)
                            )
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
                            (
                                HasMappedSyntax(ov.RawDeclaration) ||
                                    NeedsTypeMaterialization(ov.RawAnchoredContainingType)
                            )
                    ) ||
                    (
                        prop.ExplicitInterfaceMember is {} em &&
                            (
                                HasMappedSyntax(em.RawDeclaration) ||
                                    NeedsTypeMaterialization(em.RawAnchoredContainingType)
                            )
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
                            (
                                HasMappedSyntax(ov.RawDeclaration) ||
                                    NeedsTypeMaterialization(ov.RawAnchoredContainingType)
                            )
                    ) ||
                    (
                        ev.ExplicitInterfaceMember is {} em &&
                            (
                                HasMappedSyntax(em.RawDeclaration) ||
                                    NeedsTypeMaterialization(em.RawAnchoredContainingType)
                            )
                    )
            }
            case alias is TypeAliasSymbol {
                return HasMappedSyntax(alias.RawDeclaration) || NeedsTypeMaterialization(alias.Target)
            }
            case imp is ImportSymbol {
                return HasMappedSyntax(imp.RawDeclaration)
            }
            case impCls is ImportedClassSymbol {
                return HasMappedSyntax(impCls.Declaration) ||
                    NeedsTypeMaterialization(impCls.SymbolicReceiver) ||
                    NeedsTypeMaterialization(impCls.ConstructedReceiver)
            }
            case impFn is ImportedFunctionSymbol {
                if HasMappedSyntax(impFn.Declaration) ||
                    NeedsTypeMaterialization(impFn.Type) ||
                    NeedsTypeMaterialization(impFn.SignatureReceiverType) ||
                    NeedsTypeMaterialization(impFn.AssociatedExtensionReceiverType) ||
                    NeedsMaterialization(impFn.ImportedClass) {
                    return true
                }
                if !impFn.SignatureMethodTypeArguments.IsDefaultOrEmpty {
                    for arg in impFn.SignatureMethodTypeArguments {
                        if NeedsTypeMaterialization(arg) {
                            return true
                        }
                    }
                }
                return false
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
            var rewritten BoundExpression
            if node is BoundTypeOfExpression typeOfExpr {
                let operandType = MatType(typeOfExpr.OperandType)
                let sysType = MatType(typeOfExpr.Type)
                rewritten = if object.ReferenceEquals(operandType, typeOfExpr.OperandType) && object.ReferenceEquals(
                    sysType,
                    typeOfExpr.Type
                ) {
                    node
                } else {
                    BoundTypeOfExpression(typeOfExpr.Syntax, operandType, sysType)
                }
            } else if node is BoundSizeOfExpression sizeOfExpr {
                let measured = MatType(sizeOfExpr.MeasuredType)
                rewritten = if object.ReferenceEquals(measured, sizeOfExpr.MeasuredType) {
                    node
                } else {
                    BoundSizeOfExpression(sizeOfExpr.Syntax, measured)
                }
            } else if node is BoundFunctionPointerFromMethodExpression fpExpr {
                let method = MatSym(fpExpr.Method)
                let fpType = MatType(fpExpr.FunctionPointerType) as FunctionPointerTypeSymbol ??
                    fpExpr.FunctionPointerType
                rewritten = if object.ReferenceEquals(method, fpExpr.Method) && object.ReferenceEquals(
                    fpType,
                    fpExpr.FunctionPointerType
                ) {
                    node
                } else {
                    BoundFunctionPointerFromMethodExpression(fpExpr.Syntax, method, fpType)
                }
            } else {
                rewritten = base.RewriteExpression(node)
            }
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

        private func MatNullableTypeArray(types ImmutableArray[TypeSymbol?]) ImmutableArray[TypeSymbol?] ->
        overlay.MaterializeNullableTypeArray_Locked(types)

        private func MatSymArray[T Symbol](symbols ImmutableArray[T]) ImmutableArray[T] {
            if symbols.IsDefaultOrEmpty {
                return symbols
            }
            var builder ImmutableArray[T].Builder? = nil
            for var i = 0; i < symbols.Length; i++ {
                let item = symbols[i]
                let materialized = MatSym(item)
                if !object.ReferenceEquals(materialized, item) && builder == nil {
                    builder = ImmutableArray.CreateBuilder[T](symbols.Length)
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
            return node.WithType(type)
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
                ConstructorGroup = node.ConstructorGroup,
                RichObjectPlan = node.RichObjectPlan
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

        protected override func RewriteUnaryExpression(node BoundUnaryExpression) BoundExpression {
            let operand = RewriteExpression(node.Operand)
            let op = node.Op.WithTypes(MatType(node.Op.OperandType), MatType(node.Op.Type))
            if object.ReferenceEquals(operand, node.Operand) && object.ReferenceEquals(op, node.Op) {
                return node
            }
            return BoundUnaryExpression(node.Syntax, op, operand, node.IsChecked, node.PlatformCheckMessage){
                IsConversionUnwrap = node.IsConversionUnwrap,
                IsNarrowingUnwrap = node.IsNarrowingUnwrap
            }
        }

        protected override func RewriteBinaryExpression(node BoundBinaryExpression) BoundExpression {
            let left = RewriteExpression(node.Left)
            let right = RewriteExpression(node.Right)
            let op = node.Op.WithTypes(MatType(node.Op.LeftType), MatType(node.Op.RightType), MatType(node.Op.Type))
            if object.ReferenceEquals(left, node.Left) && object.ReferenceEquals(right, node.Right) &&
                object.ReferenceEquals(op, node.Op) {
                return node
            }
            return BoundBinaryExpression(node.Syntax, left, op, right, node.IsChecked)
        }

        protected override func RewriteClrConstructorCallExpression(
            node BoundClrConstructorCallExpression
        ) BoundExpression {
            let args = MatExprArray(node.Arguments)
            let type = MatType(node.Type)
            if args.Equals(node.Arguments) && object.ReferenceEquals(type, node.Type) {
                return node
            }
            return node.WithArgumentsAndType(args, type)
        }

        protected override func RewriteClrStaticCallExpression(node BoundClrStaticCallExpression) BoundExpression {
            let args = MatExprArray(node.Arguments)
            let retType = if node.IsElidedConditionalCall {
                node.Type
            } else {
                MatType(node.Type)
            }
            let elidedStmts = MatStmtArray(node.ElidedSourceStatements)
            if args.Equals(node.Arguments) && object.ReferenceEquals(retType, node.Type) && elidedStmts.Equals(
                node.ElidedSourceStatements
            ) {
                return node
            }
            let copy = BoundClrStaticCallExpression(node.Syntax, node.Method, retType, args, node.ArgumentRefKinds)
            CopyCallMeta(node, copy, elidedStmts)
            return copy
        }

        protected override func RewriteImportedCallExpression(node BoundImportedCallExpression) BoundExpression {
            let fn = MatSym(node.Function)
            let args = MatExprArray(node.Arguments)
            let typeArgs = MatNullableTypeArray(node.TypeArgumentSymbols)
            let staticContainer = MatTypeOpt(node.StaticContainerType)
            let rawType = MatType(node.RawType)
            let elidedStmts = MatStmtArray(node.ElidedSourceStatements)
            if object.ReferenceEquals(fn, node.Function) && args.Equals(node.Arguments) && typeArgs.Equals(
                node.TypeArgumentSymbols
            ) &&
                object.ReferenceEquals(staticContainer, node.StaticContainerType) && object.ReferenceEquals(
                rawType,
                node.RawType
            ) &&
                elidedStmts.Equals(node.ElidedSourceStatements) {
                return node
            }
            let copy = node.WithMaterialized(fn, args, typeArgs, staticContainer, rawType)
            CopyCallMeta(node, copy, elidedStmts)
            return copy
        }

        protected override func RewriteImportedInstanceCallExpression(
            node BoundImportedInstanceCallExpression
        ) BoundExpression {
            let receiver = RewriteExpression(node.Receiver)
            let args = MatExprArray(node.Arguments)
            let typeArgs = MatNullableTypeArray(node.TypeArgumentSymbols)
            let constrainedIface = MatTypeOpt(node.ConstrainedInterfaceType)
            let retType = if node.IsElidedConditionalCall {
                node.Type
            } else {
                MatType(node.Type)
            }
            let elidedStmts = MatStmtArray(node.ElidedSourceStatements)
            if object.ReferenceEquals(receiver, node.Receiver) && args.Equals(node.Arguments) && typeArgs.Equals(
                node.TypeArgumentSymbols
            ) &&
                object.ReferenceEquals(constrainedIface, node.ConstrainedInterfaceType) && object.ReferenceEquals(
                retType,
                node.Type
            ) &&
                elidedStmts.Equals(node.ElidedSourceStatements) {
                return node
            }
            let copy = BoundImportedInstanceCallExpression(
                node.Syntax,
                receiver,
                node.Method,
                retType,
                args,
                node.ArgumentRefKinds,
                typeArgs,
                node.ConstrainedReceiverTypeParameter,
                constrainedIface,
                node.IsNonVirtualBaseCall
            ){NonVirtualBaseTargetType = node.NonVirtualBaseTargetType, AssociatedProperty = node.AssociatedProperty}
            node.CopySignatureReturnTypeTo(copy)
            CopyCallMeta(node, copy, elidedStmts)
            return copy
        }

        protected override func RewriteConstrainedStaticCallExpression(
            node BoundConstrainedStaticCallExpression
        ) BoundExpression {
            let args = MatExprArray(node.Arguments)
            let retType = MatType(node.ReturnType)
            let ifaceMethod = MatSymOpt(node.InterfaceMethod)
            let constrainedIface = MatTypeOpt(node.ConstrainedInterfaceType)
            let typeArgs = MatNullableTypeArray(node.TypeArgumentSymbols)
            let elidedStmts = MatStmtArray(node.ElidedSourceStatements)
            if args.Equals(node.Arguments) && object.ReferenceEquals(retType, node.ReturnType) &&
                object.ReferenceEquals(ifaceMethod, node.InterfaceMethod) && object.ReferenceEquals(
                constrainedIface,
                node.ConstrainedInterfaceType
            ) &&
                typeArgs.Equals(node.TypeArgumentSymbols) && elidedStmts.Equals(node.ElidedSourceStatements) {
                return node
            }
            let copy = if ifaceMethod != nil {
                BoundConstrainedStaticCallExpression(node.Syntax, node.TypeParameter, ifaceMethod, args, retType)
            } else {
                BoundConstrainedStaticCallExpression(
                    node.Syntax,
                    node.TypeParameter,
                    node.ClrMethod!!,
                    args,
                    node.ArgumentRefKinds,
                    retType,
                    constrainedIface!!,
                    typeArgs
                )
            }
            CopyCallMeta(node, copy, elidedStmts)
            return copy
        }

        protected override func RewriteClrPropertyAccessExpression(
            node BoundClrPropertyAccessExpression
        ) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let type = MatType(node.Type)
            let staticContainer = MatTypeOpt(node.StaticContainerType)
            let constrainedIface = MatTypeOpt(node.ConstrainedInterfaceType)
            let narrowed = MatTypeOpt(node.NarrowedType)
            let declared = MatTypeOpt(node.DeclaredType)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(type, node.Type) &&
                object.ReferenceEquals(staticContainer, node.StaticContainerType) && object.ReferenceEquals(
                constrainedIface,
                node.ConstrainedInterfaceType
            ) &&
                object.ReferenceEquals(narrowed, node.NarrowedType) && object.ReferenceEquals(
                declared,
                node.DeclaredType
            ) {
                return node
            }
            return BoundClrPropertyAccessExpression(
                node.Syntax,
                receiver,
                node.Member,
                type,
                staticContainer,
                node.ConstrainedReceiverTypeParameter,
                constrainedIface,
                node.IsAddressableStaticField,
                node.IsReadOnlySubmissionGlobal
            ){NarrowedType = narrowed, DeclaredType = declared}
        }

        protected override func RewriteClrPropertyAssignmentExpression(
            node BoundClrPropertyAssignmentExpression
        ) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let value = RewriteExpression(node.Value)
            let type = MatType(node.Type)
            let staticContainer = MatTypeOpt(node.StaticContainerType)
            let constrainedIface = MatTypeOpt(node.ConstrainedInterfaceType)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(value, node.Value) &&
                object.ReferenceEquals(type, node.Type) && object.ReferenceEquals(
                staticContainer,
                node.StaticContainerType
            ) &&
                object.ReferenceEquals(constrainedIface, node.ConstrainedInterfaceType) {
                return node
            }
            return BoundClrPropertyAssignmentExpression(
                node.Syntax,
                receiver,
                node.Member,
                value,
                type,
                staticContainer,
                node.ConstrainedReceiverTypeParameter,
                constrainedIface
            )
        }

        protected override func RewriteClrIndexExpression(node BoundClrIndexExpression) BoundExpression {
            let target = RewriteExpression(node.Target)
            let args = MatExprArray(node.Arguments)
            let type = MatType(node.Type)
            let constrainedIface = MatTypeOpt(node.ConstrainedInterfaceType)
            if object.ReferenceEquals(target, node.Target) && args.Equals(node.Arguments) && object.ReferenceEquals(
                type,
                node.Type
            ) &&
                object.ReferenceEquals(constrainedIface, node.ConstrainedInterfaceType) {
                return node
            }
            return BoundClrIndexExpression(
                node.Syntax,
                target,
                node.Indexer,
                args,
                type,
                node.ConstrainedReceiverTypeParameter,
                constrainedIface
            )
        }

        protected override func RewriteClrIndexAssignmentExpression(
            node BoundClrIndexAssignmentExpression
        ) BoundExpression {
            let targetExpr = if node.TargetExpression != nil {
                RewriteExpression(node.TargetExpression)
            } else {
                default(BoundExpression?)
            }
            let targetVar = MatSymOpt(node.Target)
            let args = MatExprArray(node.Arguments)
            let value = RewriteExpression(node.Value)
            let type = MatType(node.Type)
            let constrainedIface = MatTypeOpt(node.ConstrainedInterfaceType)
            if object.ReferenceEquals(targetExpr, node.TargetExpression) && object.ReferenceEquals(
                targetVar,
                node.Target
            ) &&
                args.Equals(node.Arguments) && object.ReferenceEquals(value, node.Value) && object.ReferenceEquals(
                type,
                node.Type
            ) &&
                object.ReferenceEquals(constrainedIface, node.ConstrainedInterfaceType) {
                return node
            }
            if targetExpr != nil {
                return BoundClrIndexAssignmentExpression.WithExpressionTarget(
                    node.Syntax,
                    targetExpr,
                    node.Indexer,
                    args,
                    value,
                    type,
                    node.ConstrainedReceiverTypeParameter,
                    constrainedIface
                )
            }
            return BoundClrIndexAssignmentExpression(
                node.Syntax,
                targetVar!!,
                node.Indexer,
                args,
                value,
                type,
                node.ConstrainedReceiverTypeParameter,
                constrainedIface
            )
        }

        protected override func RewriteClrEventSubscriptionExpression(
            node BoundClrEventSubscriptionExpression
        ) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let handler = RewriteExpression(node.Handler)
            let constrainedIface = MatTypeOpt(node.ConstrainedInterfaceType)
            let eventContaining = MatTypeOpt(node.EventContainingType)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(handler, node.Handler) &&
                object.ReferenceEquals(constrainedIface, node.ConstrainedInterfaceType) && object.ReferenceEquals(
                eventContaining,
                node.EventContainingType
            ) {
                return node
            }
            return BoundClrEventSubscriptionExpression(
                node.Syntax,
                receiver,
                node.Event,
                handler,
                node.IsAdd,
                node.ConstrainedReceiverTypeParameter,
                constrainedIface,
                eventContaining
            ){IsNonVirtualBaseCall = node.IsNonVirtualBaseCall}
        }

        protected override func RewriteClrBinaryOperatorExpression(
            node BoundClrBinaryOperatorExpression
        ) BoundExpression {
            let left = RewriteExpression(node.Left)
            let right = RewriteExpression(node.Right)
            let fn = MatSymOpt(node.Function)
            let owner = MatSymOpt(node.FunctionOwnerType)
            let type = MatType(node.Type)
            if object.ReferenceEquals(left, node.Left) && object.ReferenceEquals(right, node.Right) &&
                object.ReferenceEquals(fn, node.Function) && object.ReferenceEquals(owner, node.FunctionOwnerType) &&
                object.ReferenceEquals(type, node.Type) {
                return node
            }
            return if fn != nil {
                BoundClrBinaryOperatorExpression(node.Syntax, node.OperatorKind, left, right, fn, owner, type)
            } else {
                BoundClrBinaryOperatorExpression(node.Syntax, node.OperatorKind, left, right, node.Method, type)
            }
        }

        protected override func RewriteClrUnaryOperatorExpression(
            node BoundClrUnaryOperatorExpression
        ) BoundExpression {
            let operand = RewriteExpression(node.Operand)
            let type = MatType(node.Type)
            if object.ReferenceEquals(operand, node.Operand) && object.ReferenceEquals(type, node.Type) {
                return node
            }
            return BoundClrUnaryOperatorExpression(node.Syntax, node.OperatorKind, operand, node.Method, type)
        }

        protected override func RewriteClrConversionCallExpression(
            node BoundClrConversionCallExpression
        ) BoundExpression {
            let source = RewriteExpression(node.Source)
            let fn = MatSymOpt(node.Function)
            let owner = MatSymOpt(node.FunctionOwnerType)
            let type = MatType(node.Type)
            if object.ReferenceEquals(source, node.Source) && object.ReferenceEquals(fn, node.Function) &&
                object.ReferenceEquals(owner, node.FunctionOwnerType) && object.ReferenceEquals(type, node.Type) {
                return node
            }
            return node.WithMaterialized(source, fn, owner, type)
        }

        protected override func RewriteClrMethodGroupExpression(node BoundClrMethodGroupExpression) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let delegateType = MatTypeOpt(node.DelegateType)
            let declaringTypeSym = MatTypeOpt(node.DeclaringTypeSymbol)
            let symTypeArgs = MatNullableTypeArray(node.SymbolicMethodTypeArguments)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(
                delegateType,
                node.DelegateType
            ) &&
                object.ReferenceEquals(declaringTypeSym, node.DeclaringTypeSymbol) && symTypeArgs.Equals(
                node.SymbolicMethodTypeArguments
            ) {
                return node
            }
            return if node.ResolvedMethod != nil {
                BoundClrMethodGroupExpression(node.Syntax, receiver, node.ResolvedMethod, delegateType!!, symTypeArgs){
                    DeclaringTypeSymbol = declaringTypeSym
                }
            } else {
                BoundClrMethodGroupExpression(
                    node.Syntax,
                    receiver,
                    node.DeclaringType,
                    node.MethodName,
                    node.Candidates
                ){DeclaringTypeSymbol = declaringTypeSym}
            }
        }

        protected override func RewriteFieldAssignmentExpression(node BoundFieldAssignmentExpression) BoundExpression {
            let field = MatSym(node.Field)
            let structType = MatSymOpt(node.StructType)
            let ifaceType = MatSymOpt(node.InterfaceType)
            let resultType = MatTypeOpt(node.ResultType)
            if node.ReceiverExpression != nil {
                let receiverExpr = RewriteExpression(node.ReceiverExpression)
                let value = RewriteExpression(node.Value)
                if object.ReferenceEquals(receiverExpr, node.ReceiverExpression) && object.ReferenceEquals(
                    value,
                    node.Value
                ) &&
                    object.ReferenceEquals(field, node.Field) && object.ReferenceEquals(structType, node.StructType) &&
                    object.ReferenceEquals(resultType, node.ResultType) {
                    return node
                }
                return BoundFieldAssignmentExpression.WithExpressionReceiver(
                    node.Syntax,
                    receiverExpr,
                    structType!!,
                    field,
                    value,
                    resultType
                )
            }
            let receiverVar = MatSymOpt(node.Receiver)
            let value = RewriteExpression(node.Value)
            if object.ReferenceEquals(receiverVar, node.Receiver) && object.ReferenceEquals(value, node.Value) &&
                object.ReferenceEquals(field, node.Field) && object.ReferenceEquals(structType, node.StructType) &&
                object.ReferenceEquals(ifaceType, node.InterfaceType) && object.ReferenceEquals(
                resultType,
                node.ResultType
            ) {
                return node
            }
            return if ifaceType != nil {
                BoundFieldAssignmentExpression(node.Syntax, field, ifaceType, value, resultType)
            } else {
                BoundFieldAssignmentExpression(node.Syntax, receiverVar, structType!!, field, value, resultType)
            }
        }

        protected override func RewritePropertyAssignmentExpression(
            node BoundPropertyAssignmentExpression
        ) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let value = RewriteExpression(node.Value)
            let structType = MatSymOpt(node.StructType)
            let ifaceType = MatSymOpt(node.InterfaceType)
            let propSym = MatSym(node.Property)
            let substType = MatTypeOpt(node.SubstitutedType)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(value, node.Value) &&
                object.ReferenceEquals(structType, node.StructType) && object.ReferenceEquals(
                ifaceType,
                node.InterfaceType
            ) &&
                object.ReferenceEquals(propSym, node.Property) && object.ReferenceEquals(
                substType,
                node.SubstitutedType
            ) {
                return node
            }
            return BoundPropertyAssignmentExpression(
                node.Syntax,
                receiver,
                structType,
                propSym,
                value,
                substType,
                ifaceType
            )
        }

        protected override func RewriteEventSubscriptionExpression(
            node BoundEventSubscriptionExpression
        ) BoundExpression {
            let receiver = if node.Receiver != nil {
                RewriteExpression(node.Receiver)
            } else {
                default(BoundExpression?)
            }
            let handler = RewriteExpression(node.Handler)
            let structType = MatType(node.StructType)
            let ev = MatSym(node.Event)
            let eventType = MatType(node.EventType)
            if object.ReferenceEquals(receiver, node.Receiver) && object.ReferenceEquals(handler, node.Handler) &&
                object.ReferenceEquals(structType, node.StructType) && object.ReferenceEquals(ev, node.Event) &&
                object.ReferenceEquals(eventType, node.EventType) {
                return node
            }
            return BoundEventSubscriptionExpression(
                node.Syntax,
                receiver,
                structType,
                ev,
                handler,
                node.IsAdd,
                eventType
            ){IsNonVirtualBaseCall = node.IsNonVirtualBaseCall}
        }

        protected override func RewriteIndexAssignmentExpression(node BoundIndexAssignmentExpression) BoundExpression {
            let targetExpr = if node.TargetExpression != nil {
                RewriteExpression(node.TargetExpression)
            } else {
                default(BoundExpression?)
            }
            let targetVar = MatSymOpt(node.Target)
            let indices = MatExprArray(node.Indices)
            let value = RewriteExpression(node.Value)
            let type = MatType(node.Type)
            if object.ReferenceEquals(targetExpr, node.TargetExpression) && object.ReferenceEquals(
                targetVar,
                node.Target
            ) &&
                indices.Equals(node.Indices) && object.ReferenceEquals(value, node.Value) && object.ReferenceEquals(
                type,
                node.Type
            ) {
                return node
            }
            if targetExpr != nil {
                return BoundIndexAssignmentExpression.WithExpressionTarget(
                    node.Syntax,
                    targetExpr,
                    indices,
                    value,
                    type
                )
            }
            return BoundIndexAssignmentExpression(node.Syntax, targetVar!!, indices, value, type)
        }

        protected override func RewriteStructLiteralExpression(node BoundStructLiteralExpression) BoundExpression {
            let structType = MatSym(node.StructType)
            let resultType = MatTypeOpt(node.ResultType)
            let copySource = if node.CopySource != nil {
                RewriteExpression(node.CopySource)
            } else {
                default(BoundExpression?)
            }
            var initBuilder ImmutableArray[BoundFieldInitializer].Builder? = nil
            for var i = 0; i < node.Initializers.Length; i++ {
                let initItem = node.Initializers[i]
                let newField = MatSymOpt(initItem.Field)
                let newDeclaring = MatSymOpt(initItem.FieldDeclaringType)
                let newProp = MatSymOpt(initItem.Property)
                let newValue = RewriteExpression(initItem.Value)
                let changed = !object.ReferenceEquals(newField, initItem.Field) || !object.ReferenceEquals(
                    newDeclaring,
                    initItem.FieldDeclaringType
                ) ||
                    !object.ReferenceEquals(newProp, initItem.Property) || !object.ReferenceEquals(
                    newValue,
                    initItem.Value
                )
                if changed && initBuilder == nil {
                    initBuilder = ImmutableArray.CreateBuilder[BoundFieldInitializer](node.Initializers.Length)
                    for var j = 0; j < i; j++ {
                        initBuilder.Add(node.Initializers[j])
                    }
                }
                initBuilder?.Add(
                    if !changed {
                        initItem
                    } else if newField != nil {
                        BoundFieldInitializer(newField, newValue, newDeclaring){
                            IsDeclarationInitializer = initItem.IsDeclarationInitializer
                        }
                    } else {
                        BoundFieldInitializer(newProp!!, newValue){
                            IsDeclarationInitializer = initItem.IsDeclarationInitializer
                        }
                    }
                )
            }
            if object.ReferenceEquals(structType, node.StructType) && object.ReferenceEquals(
                resultType,
                node.ResultType
            ) &&
                object.ReferenceEquals(copySource, node.CopySource) && initBuilder == nil {
                return node
            }
            return node.Rebuild(
                node.Syntax,
                structType,
                initBuilder?.MoveToImmutable() ?? node.Initializers,
                copySource,
                node.IsZeroInitialization,
                resultType
            )
        }

        protected override func RewriteConstructorChainingExpression(
            node BoundConstructorChainingExpression
        ) BoundExpression {
            let ctor = overlay.MaterializeConstructor_Locked(node.SelectedConstructor)
            let args = MatExprArray(node.Arguments)
            if object.ReferenceEquals(ctor, node.SelectedConstructor) && args.Equals(node.Arguments) {
                return node
            }
            return BoundConstructorChainingExpression(node.Syntax, ctor, args)
        }

        protected override func RewriteFunctionPointerInvocationExpression(
            node BoundFunctionPointerInvocationExpression
        ) BoundExpression {
            let pointer = RewriteExpression(node.Pointer)
            let args = MatExprArray(node.Arguments)
            let fpType = MatType(node.FunctionPointerType) as FunctionPointerTypeSymbol ?? node.FunctionPointerType
            if object.ReferenceEquals(pointer, node.Pointer) && args.Equals(node.Arguments) && object.ReferenceEquals(
                fpType,
                node.FunctionPointerType
            ) {
                return node
            }
            return BoundFunctionPointerInvocationExpression(node.Syntax, pointer, args, fpType)
        }

        protected override func RewriteAwaitExpression(node BoundAwaitExpression) BoundExpression {
            let expr = RewriteExpression(node.Expression)
            let type = MatType(node.Type)
            let awaiterType = MatTypeOpt(node.AwaiterTypeSymbol)
            if object.ReferenceEquals(expr, node.Expression) && object.ReferenceEquals(type, node.Type) &&
                object.ReferenceEquals(awaiterType, node.AwaiterTypeSymbol) {
                return node
            }
            let copy = BoundAwaitExpression(node.Syntax, expr, type, awaiterType)
            node.CopyImplicitCompletionTo(copy)
            return copy
        }

        protected override func RewriteSwitchExpression(node BoundSwitchExpression) BoundExpression {
            let discriminant = RewriteExpression(node.Discriminant)
            var builder ImmutableArray[BoundSwitchExpressionArm].Builder? = nil
            for var i = 0; i < node.Arms.Length; i++ {
                let arm = node.Arms[i]
                let pattern = if arm.Pattern != nil {
                    RewritePattern(arm.Pattern)
                } else {
                    default(BoundPattern?)
                }
                let guard_ = if arm.Guard != nil {
                    RewriteExpression(arm.Guard)
                } else {
                    default(BoundExpression?)
                }
                let result = RewriteExpression(arm.Result)
                if builder == nil &&
                    (
                        !object.ReferenceEquals(pattern, arm.Pattern) || !object.ReferenceEquals(guard_, arm.Guard) ||
                            !object.ReferenceEquals(result, arm.Result)
                    ) {
                    builder = ImmutableArray.CreateBuilder[BoundSwitchExpressionArm](node.Arms.Length)
                    for var j = 0; j < i; j++ {
                        builder.Add(node.Arms[j])
                    }
                }
                builder?.Add(BoundSwitchExpressionArm(arm.Syntax, pattern, guard_, result))
            }
            let type = MatType(node.Type)
            if object.ReferenceEquals(discriminant, node.Discriminant) && builder == nil && object.ReferenceEquals(
                type,
                node.Type
            ) {
                return node
            }
            return BoundSwitchExpression(node.Syntax, discriminant, builder?.MoveToImmutable() ?? node.Arms, type)
        }

        protected override func RewriteManagedReferenceExpression(
            node BoundManagedReferenceExpression
        ) BoundExpression {
            let location = RewriteExpression(node.Location)
            let type = MatType(node.Type)
            if object.ReferenceEquals(location, node.Location) && object.ReferenceEquals(type, node.Type) {
                return node
            }
            return BoundManagedReferenceExpression(node.Syntax, location, type, node.IsReadOnly, node.RetainForCapture)
        }

        protected override func RewriteConditionalAddressExpression(
            node BoundConditionalAddressExpression
        ) BoundExpression {
            let cond = RewriteExpression(node.Condition)
            let whenTrue = RewriteExpression(node.WhenTrueOperand)
            let whenFalse = RewriteExpression(node.WhenFalseOperand)
            let pointee = MatType(node.PointeeType)
            if object.ReferenceEquals(cond, node.Condition) && object.ReferenceEquals(whenTrue, node.WhenTrueOperand) &&
                object.ReferenceEquals(whenFalse, node.WhenFalseOperand) && object.ReferenceEquals(
                pointee,
                node.PointeeType
            ) {
                return node
            }
            return BoundConditionalAddressExpression(node.Syntax, cond, whenTrue, whenFalse, pointee, node.IsReadOnly)
        }

        protected override func RewriteStackAllocExpression(node BoundStackAllocExpression) BoundExpression {
            let count = RewriteExpression(node.Count)
            let elems = MatExprArray(node.InitializerElements)
            let resultType = MatType(node.ResultType)
            let elemType = MatType(node.ElementType)
            if object.ReferenceEquals(count, node.Count) && elems.Equals(node.InitializerElements) &&
                object.ReferenceEquals(resultType, node.ResultType) && object.ReferenceEquals(
                elemType,
                node.ElementType
            ) {
                return node
            }
            return BoundStackAllocExpression(node.Syntax, resultType, elemType, count, node.IsPointerForm, elems)
        }

        protected override func RewriteMapLiteralExpression(node BoundMapLiteralExpression) BoundExpression {
            let mapType = MatType(node.MapType) as MapTypeSymbol ?? node.MapType
            var builder ImmutableArray[BoundMapEntry].Builder? = nil
            for var i = 0; i < node.Entries.Length; i++ {
                let entry = node.Entries[i]
                let newKey = RewriteExpression(entry.Key)
                let newVal = RewriteExpression(entry.Value)
                if (!object.ReferenceEquals(newKey, entry.Key) || !object.ReferenceEquals(newVal, entry.Value)) &&
                    builder == nil {
                    builder = ImmutableArray.CreateBuilder[BoundMapEntry](node.Entries.Length)
                    for var j = 0; j < i; j++ {
                        builder.Add(node.Entries[j])
                    }
                }
                builder?.Add(
                    if object.ReferenceEquals(newKey, entry.Key) && object.ReferenceEquals(newVal, entry.Value) {
                        entry
                    } else {
                        BoundMapEntry(newKey, newVal)
                    }
                )
            }
            if object.ReferenceEquals(mapType, node.MapType) && builder == nil {
                return node
            }
            return BoundMapLiteralExpression(node.Syntax, mapType, builder?.MoveToImmutable() ?? node.Entries)
        }

        protected override func RewriteSpillSequenceExpression(node BoundSpillSequenceExpression) BoundExpression {
            let locals = MatSymArray(node.Locals)
            let sideEffects = MatStmtArray(node.SideEffects)
            let value = RewriteExpression(node.Value)
            if locals.Equals(node.Locals) && sideEffects.Equals(node.SideEffects) && object.ReferenceEquals(
                value,
                node.Value
            ) {
                return node
            }
            return BoundSpillSequenceExpression(node.Syntax, locals, sideEffects, value)
        }

        protected override func RewriteAsExpression(node BoundAsExpression) BoundExpression {
            let expr = RewriteExpression(node.Expression)
            let targetType = MatType(node.TargetType)
            if object.ReferenceEquals(expr, node.Expression) && object.ReferenceEquals(targetType, node.TargetType) {
                return node
            }
            return BoundAsExpression(node.Syntax, expr, targetType)
        }

        protected override func RewriteIsExpression(node BoundIsExpression) BoundExpression {
            let expr = RewriteExpression(node.Expression)
            let pattern = RewritePattern(node.Pattern)
            if object.ReferenceEquals(expr, node.Expression) && object.ReferenceEquals(pattern, node.Pattern) {
                return node
            }
            return BoundIsExpression(node.Syntax, expr, pattern)
        }

        protected override func RewriteFunctionLiteralExpression(node BoundFunctionLiteralExpression) BoundExpression {
            let fn = MatSym(node.Function)
            let fnType = MatType(node.FunctionType) as FunctionTypeSymbol ?? node.FunctionType
            let body = cast[BoundBlockStatement](RewriteStatement(node.Body))
            let captured = MatSymArray(node.CapturedVariables)
            let closedArg = if node.ClosedFirstArgument != nil {
                RewriteExpression(node.ClosedFirstArgument)
            } else {
                default(BoundExpression?)
            }
            let runtimeStaticOwner = MatTypeOpt(node.RuntimeInternStaticOwner)
            let runtimeTypeArgs = MatNullableTypeArray(node.RuntimeInternStaticMethodTypeArguments)
            if object.ReferenceEquals(fn, node.Function) && object.ReferenceEquals(fnType, node.FunctionType) &&
                object.ReferenceEquals(body, node.Body) && captured.Equals(node.CapturedVariables) &&
                object.ReferenceEquals(closedArg, node.ClosedFirstArgument) && object.ReferenceEquals(
                runtimeStaticOwner,
                node.RuntimeInternStaticOwner
            ) &&
                runtimeTypeArgs.Equals(node.RuntimeInternStaticMethodTypeArguments) {
                return node
            }
            return node.WithMaterialized(fn, fnType, body, captured, closedArg, runtimeStaticOwner, runtimeTypeArgs)
        }

        protected override func RewriteLocalFunctionDeclaration(node BoundLocalFunctionDeclaration) BoundStatement {
            let literal = cast[BoundFunctionLiteralExpression](RewriteExpression(node.Literal))
            if object.ReferenceEquals(literal, node.Literal) {
                return node
            }
            return BoundLocalFunctionDeclaration(node.Syntax, literal)
        }

        protected override func RewriteForEllipsisStatement(node BoundForEllipsisStatement) BoundStatement {
            let variable = MatSym(node.Variable)
            let lower = RewriteExpression(node.LowerBound)
            let upper = RewriteExpression(node.UpperBound)
            let body = RewriteStatement(node.Body)
            if object.ReferenceEquals(variable, node.Variable) && object.ReferenceEquals(lower, node.LowerBound) &&
                object.ReferenceEquals(upper, node.UpperBound) && object.ReferenceEquals(body, node.Body) {
                return node
            }
            return BoundForEllipsisStatement(
                node.Syntax,
                variable,
                lower,
                upper,
                body,
                node.BreakLabel,
                node.ContinueLabel
            )
        }

        protected override func RewriteForRangeStatement(node BoundForRangeStatement) BoundStatement {
            let keyVar = MatSymOpt(node.KeyVariable)
            let valueVar = MatSym(node.ValueVariable)
            let collection = RewriteExpression(node.Collection)
            let body = RewriteStatement(node.Body)
            if object.ReferenceEquals(keyVar, node.KeyVariable) && object.ReferenceEquals(
                valueVar,
                node.ValueVariable
            ) &&
                object.ReferenceEquals(collection, node.Collection) && object.ReferenceEquals(body, node.Body) {
                return node
            }
            return BoundForRangeStatement(
                node.Syntax,
                keyVar,
                valueVar,
                collection,
                node.IterationKind,
                body,
                node.BreakLabel,
                node.ContinueLabel,
                node.EnumerationWithCollection(collection)
            )
        }

        protected override func RewriteAwaitForRangeStatement(node BoundAwaitForRangeStatement) BoundStatement {
            let valueVar = MatSym(node.ValueVariable)
            let stream = RewriteExpression(node.Stream)
            let body = RewriteStatement(node.Body)
            if object.ReferenceEquals(valueVar, node.ValueVariable) && object.ReferenceEquals(stream, node.Stream) &&
                object.ReferenceEquals(body, node.Body) {
                return node
            }
            return BoundAwaitForRangeStatement(node.Syntax, valueVar, stream, body, node.BreakLabel, node.ContinueLabel)
        }

        protected override func RewriteFixedStatement(node BoundFixedStatement) BoundStatement {
            let pinnedVar = MatSym(node.PinnedVariable)
            let ptrVar = MatSym(node.PointerVariable)
            let sourceVar = MatSymOpt(node.SourceVariable)
            let source = RewriteExpression(node.PinnedSource)
            let body = RewriteStatement(node.Body)
            if object.ReferenceEquals(pinnedVar, node.PinnedVariable) && object.ReferenceEquals(
                ptrVar,
                node.PointerVariable
            ) &&
                object.ReferenceEquals(sourceVar, node.SourceVariable) && object.ReferenceEquals(
                source,
                node.PinnedSource
            ) &&
                object.ReferenceEquals(body, node.Body) {
                return node
            }
            return BoundFixedStatement(node.Syntax, node.PinKind, pinnedVar, ptrVar, source, body, sourceVar){
                PinnableMethod = node.PinnableMethod,
                MetadataPinnableMethod = node.MetadataPinnableMethod
            }
        }

        protected override func RewriteTryStatement(node BoundTryStatement) BoundStatement {
            let tryBlock = RewriteStatement(node.TryBlock)
            let rewrittenClauses = ImmutableArray.CreateBuilder[BoundCatchClause](node.CatchClauses.Length)
            var clausesChanged = false
            for clause in node.CatchClauses {
                let exType = MatType(clause.ExceptionType)
                let variable = MatSymOpt(clause.Variable)
                let filter = if clause.Filter != nil {
                    RewriteExpression(clause.Filter)
                } else {
                    default(BoundExpression?)
                }
                let body = RewriteStatement(clause.Body)
                if !object.ReferenceEquals(exType, clause.ExceptionType) || !object.ReferenceEquals(
                    variable,
                    clause.Variable
                ) ||
                    !object.ReferenceEquals(filter, clause.Filter) || !object.ReferenceEquals(body, clause.Body) {
                    clausesChanged = true
                    rewrittenClauses.Add(BoundCatchClause(exType, variable, filter, body, clause.ExitsThroughFinally))
                } else {
                    rewrittenClauses.Add(clause)
                }
            }
            let finallyBlock = if node.FinallyBlock != nil {
                RewriteStatement(node.FinallyBlock)
            } else {
                default(BoundStatement?)
            }
            if object.ReferenceEquals(tryBlock, node.TryBlock) && !clausesChanged && object.ReferenceEquals(
                finallyBlock,
                node.FinallyBlock
            ) {
                return node
            }
            return BoundTryStatement(node.Syntax, tryBlock, rewrittenClauses.MoveToImmutable(), finallyBlock){
                FailedCatchFilters = node.FailedCatchFilters
            }
        }

        protected override func RewriteGoStatement(node BoundGoStatement) BoundStatement {
            let expr = RewriteExpression(node.Expression)
            let sink = if node.Sink != nil {
                RewriteExpression(node.Sink)
            } else {
                default(BoundExpression?)
            }
            let resultCell = if node.ResultCell != nil {
                RewriteExpression(node.ResultCell)
            } else {
                default(BoundExpression?)
            }
            let resultType = MatTypeOpt(node.ResultType)
            let enclosingType = MatTypeOpt(node.LexicalEnclosingType)
            if object.ReferenceEquals(expr, node.Expression) && object.ReferenceEquals(sink, node.Sink) &&
                object.ReferenceEquals(resultCell, node.ResultCell) && object.ReferenceEquals(
                resultType,
                node.ResultType
            ) &&
                object.ReferenceEquals(enclosingType, node.LexicalEnclosingType) {
                return node
            }
            return BoundGoStatement(node.Syntax, expr, sink, resultCell, resultType, enclosingType)
        }

        protected override func RewritePattern(node BoundPattern) BoundPattern {
            if cache.TryGetValue(node, out var cached) && cached is BoundPattern cachedPat {
                return cachedPat
            }
            let patType = MatType(node.Type)
            var rewritten BoundPattern = node
            switch node.Kind {
                case BoundNodeKind.ConstantPattern {
                    let constant = cast[BoundConstantPattern](node)
                    let value = RewriteExpression(constant.Value)
                    if !object.ReferenceEquals(patType, node.Type) || !object.ReferenceEquals(value, constant.Value) {
                        rewritten = BoundConstantPattern(node.Syntax, patType, value){
                            UnionUnwrap = constant.UnionUnwrap
                        }
                    }
                }
                case BoundNodeKind.DiscardPattern {
                    if !object.ReferenceEquals(patType, node.Type) {
                        rewritten = BoundDiscardPattern(node.Syntax, patType)
                    }
                }
                case BoundNodeKind.TypePattern {
                    let tp = cast[BoundTypePattern](node)
                    let targetType = MatType(tp.TargetType)
                    let variable = MatSym(tp.Variable)
                    let propPat = if tp.PropertyPattern != nil {
                        cast[BoundPropertyPattern](RewritePattern(tp.PropertyPattern))
                    } else {
                        default(BoundPropertyPattern?)
                    }
                    if !object.ReferenceEquals(patType, node.Type) || !object.ReferenceEquals(
                        targetType,
                        tp.TargetType
                    ) ||
                        !object.ReferenceEquals(variable, tp.Variable) || !object.ReferenceEquals(
                        propPat,
                        tp.PropertyPattern
                    ) {
                        rewritten = BoundTypePattern(
                            node.Syntax,
                            patType,
                            targetType,
                            variable,
                            tp.HasBinding,
                            propPat
                        ){UnionUnwrap = tp.UnionUnwrap}
                    }
                }
                case BoundNodeKind.RelationalPattern {
                    let rel = cast[BoundRelationalPattern](node)
                    if rel.Test is {} test {
                        let relTest = RewriteExpression(test)
                        let inputVar = MatSym(rel.InputVariable!!)
                        if !object.ReferenceEquals(patType, node.Type) || !object.ReferenceEquals(relTest, test) ||
                            !object.ReferenceEquals(inputVar, rel.InputVariable) {
                            rewritten = BoundRelationalPattern(
                                node.Syntax,
                                patType,
                                rel.Op,
                                rel.Value,
                                inputVar,
                                relTest
                            ){UnionUnwrap = rel.UnionUnwrap}
                        }
                    } else {
                        let relValue = RewriteExpression(rel.Value)
                        if !object.ReferenceEquals(patType, node.Type) || !object.ReferenceEquals(relValue, rel.Value) {
                            rewritten = BoundRelationalPattern(node.Syntax, patType, rel.Op, relValue){
                                UnionUnwrap = rel.UnionUnwrap
                            }
                        }
                    }
                }
                case BoundNodeKind.PropertyPattern {
                    let pp = cast[BoundPropertyPattern](node)
                    var fieldsBuilder ImmutableArray[BoundPropertyPatternField].Builder? = nil
                    for var i = 0; i < pp.Fields.Length; i++ {
                        let field = pp.Fields[i]
                        let subPat = RewritePattern(field.Pattern)
                        let fieldType = MatType(field.Type)
                        let declType = MatTypeOpt(field.DeclaringType)
                        let matProp = MatSymOpt(field.Property)
                        let matField = MatSymOpt(field.Field)
                        let changed = !object.ReferenceEquals(subPat, field.Pattern) || !object.ReferenceEquals(
                            fieldType,
                            field.Type
                        ) ||
                            !object.ReferenceEquals(declType, field.DeclaringType) || !object.ReferenceEquals(
                            matProp,
                            field.Property
                        ) ||
                            !object.ReferenceEquals(matField, field.Field)
                        if changed && fieldsBuilder == nil {
                            fieldsBuilder = ImmutableArray.CreateBuilder[BoundPropertyPatternField](pp.Fields.Length)
                            for var j = 0; j < i; j++ {
                                fieldsBuilder.Add(pp.Fields[j])
                            }
                        }
                        fieldsBuilder?.Add(
                            if !changed {
                                field
                            } else if field.ClrMember != nil {
                                BoundPropertyPatternField(field.Syntax, field.ClrMember, fieldType, subPat)
                            } else if matProp != nil {
                                BoundPropertyPatternField(field.Syntax, matProp, declType, subPat)
                            } else {
                                BoundPropertyPatternField(field.Syntax, matField!!, declType, subPat)
                            }
                        )
                    }
                    if !object.ReferenceEquals(patType, node.Type) || fieldsBuilder != nil {
                        rewritten = BoundPropertyPattern(
                            node.Syntax,
                            patType,
                            fieldsBuilder?.MoveToImmutable() ?? pp.Fields
                        )
                    }
                }
                case BoundNodeKind.ListPattern {
                    let list = cast[BoundListPattern](node)
                    let elemType = MatType(list.ElementType)
                    let inputVar = MatSymOpt(list.InputVariable)
                    var elemsBuilder ImmutableArray[BoundPattern].Builder? = nil
                    for var i = 0; i < list.Elements.Length; i++ {
                        let el = RewritePattern(list.Elements[i])
                        if !object.ReferenceEquals(el, list.Elements[i]) && elemsBuilder == nil {
                            elemsBuilder = ImmutableArray.CreateBuilder[BoundPattern](list.Elements.Length)
                            for var j = 0; j < i; j++ {
                                elemsBuilder.Add(list.Elements[j])
                            }
                        }
                        elemsBuilder?.Add(el)
                    }
                    if !object.ReferenceEquals(patType, node.Type) || !object.ReferenceEquals(
                        elemType,
                        list.ElementType
                    ) ||
                        !object.ReferenceEquals(inputVar, list.InputVariable) || elemsBuilder != nil {
                        rewritten = BoundListPattern(
                            node.Syntax,
                            patType,
                            elemsBuilder?.MoveToImmutable() ?? list.Elements,
                            elemType,
                            list.LengthProperty,
                            list.IndexerProperty,
                            inputVar
                        )
                    }
                }
                case BoundNodeKind.SlicePattern {
                    let slice = cast[BoundSlicePattern](node)
                    let elemType = MatType(slice.ElementType)
                    let variable = MatSymOpt(slice.Variable)
                    let inner = if slice.Pattern != nil {
                        RewritePattern(slice.Pattern)
                    } else {
                        default(BoundPattern?)
                    }
                    if !object.ReferenceEquals(patType, node.Type) || !object.ReferenceEquals(
                        elemType,
                        slice.ElementType
                    ) ||
                        !object.ReferenceEquals(variable, slice.Variable) || !object.ReferenceEquals(
                        inner,
                        slice.Pattern
                    ) {
                        rewritten = BoundSlicePattern(node.Syntax, patType, elemType, variable, inner)
                    }
                }
                case BoundNodeKind.BinaryPattern {
                    let bin = cast[BoundBinaryPattern](node)
                    let left = RewritePattern(bin.Left)
                    let right = RewritePattern(bin.Right)
                    let rightInput = MatSymOpt(bin.RightInputVariable)
                    if !object.ReferenceEquals(patType, node.Type) || !object.ReferenceEquals(left, bin.Left) ||
                        !object.ReferenceEquals(right, bin.Right) || !object.ReferenceEquals(
                        rightInput,
                        bin.RightInputVariable
                    ) {
                        rewritten = BoundBinaryPattern(node.Syntax, patType, bin.IsConjunction, left, right, rightInput)
                    }
                }
                case BoundNodeKind.NotPattern {
                    let not = cast[BoundNotPattern](node)
                    let inner = RewritePattern(not.Pattern)
                    if !object.ReferenceEquals(patType, node.Type) || !object.ReferenceEquals(inner, not.Pattern) {
                        rewritten = BoundNotPattern(node.Syntax, patType, inner)
                    }
                }
                default {
                    rewritten = base.RewritePattern(node)
                }
            }
            cache[node] = rewritten
            if !object.ReferenceEquals(rewritten, node) {
                cache[rewritten] = rewritten
            }
            return rewritten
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
/// Issue #5144: lock-free volatile flags avoid ConcurrentDictionary.Count (AcquireAllLocks)
/// and skip hashing top-level symbols when only nested generics have overlay entries.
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
    private var hasStructTypeParams int32
    private var hasTopLevelStructTypeParams int32
    private var hasEnumTypeParams int32
    private var hasTopLevelEnumTypeParams int32
    private var hasInterfaceTypeParams int32
    private var hasTopLevelInterfaceTypeParams int32

    internal func SetStructTypeParameters(symbol StructSymbol, parameters ImmutableArray[TypeParameterSymbol]) {
        structTypeParams[symbol] = parameters
        if symbol.ContainingType == nil {
            Volatile.Write(&hasTopLevelStructTypeParams, 1)
        }
        Volatile.Write(&hasStructTypeParams, 1)
    }

    internal func TryGetStructTypeParameters(
        symbol StructSymbol,
        out parameters ImmutableArray[TypeParameterSymbol]
    ) bool {
        if Volatile.Read(&hasStructTypeParams) != 0 &&
            (symbol.ContainingType != nil || Volatile.Read(&hasTopLevelStructTypeParams) != 0) &&
            structTypeParams.TryGetValue(symbol, out parameters) {
            return true
        }
        parameters = ImmutableArray[TypeParameterSymbol].Empty
        return false
    }

    internal func SetEnumTypeParameters(symbol EnumSymbol, parameters ImmutableArray[TypeParameterSymbol]) {
        enumTypeParams[symbol] = parameters
        if symbol.ContainingType == nil {
            Volatile.Write(&hasTopLevelEnumTypeParams, 1)
        }
        Volatile.Write(&hasEnumTypeParams, 1)
    }

    internal func TryGetEnumTypeParameters(symbol EnumSymbol, out parameters ImmutableArray[TypeParameterSymbol]) bool {
        if Volatile.Read(&hasEnumTypeParams) != 0 &&
            (symbol.ContainingType != nil || Volatile.Read(&hasTopLevelEnumTypeParams) != 0) &&
            enumTypeParams.TryGetValue(symbol, out parameters) {
            return true
        }
        parameters = ImmutableArray[TypeParameterSymbol].Empty
        return false
    }

    internal func SetInterfaceTypeParameters(symbol InterfaceSymbol, parameters ImmutableArray[TypeParameterSymbol]) {
        interfaceTypeParams[symbol] = parameters
        if symbol.ContainingType == nil {
            Volatile.Write(&hasTopLevelInterfaceTypeParams, 1)
        }
        Volatile.Write(&hasInterfaceTypeParams, 1)
    }

    internal func TryGetInterfaceTypeParameters(
        symbol InterfaceSymbol,
        out parameters ImmutableArray[TypeParameterSymbol]
    ) bool {
        if Volatile.Read(&hasInterfaceTypeParams) != 0 &&
            (symbol.ContainingType != nil || Volatile.Read(&hasTopLevelInterfaceTypeParams) != 0) &&
            interfaceTypeParams.TryGetValue(symbol, out parameters) {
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
