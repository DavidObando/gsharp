// <copyright file="WeakTypeInternTable.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Runtime.CompilerServices
import System.Threading
import SystemObject = System.Object

/// Interns constructed (cref:TypeSymbol) instances in a weak trie keyed by component object identity (#6275).
/// @remarks Each trie level uses a (cref:ConditionalWeakTable{TKey, TValue}), and each leaf stores a
/// (cref:WeakReference{T}). Live symbols keep their canonical identity while unreachable compilations
/// and reference resolvers release their cached symbols on garbage collection.
internal sealed class WeakTypeInternTable[TValue TypeSymbol] {
    private sealed class ChildSlot {
        internal var Ref WeakReference[Node]?
    }

    private sealed class Node {
        private var children ConditionalWeakTable[object, ChildSlot]?
        internal let Parent Node?
        internal var DirectValue WeakReference[TValue]?
        internal var NamedValues Dictionary[string, WeakReference[TValue]]?
        internal var NamedWrites int32
        internal var NamedNextPrune int32 = 64
        internal var IntValues Dictionary[int32, WeakReference[TValue]]?
        internal var IntWrites int32
        internal var IntNextPrune int32 = 64
        internal var IntPruneVisits int64

        internal init(parent Node?) {
            Parent = parent
        }

        internal func GetOrCreateChildren() ConditionalWeakTable[object, ChildSlot] {
            var table = Volatile.Read(&children)
            if table == nil {
                let created = ConditionalWeakTable[object, ChildSlot]()
                table = Interlocked.CompareExchange(&children, created, nil) ?? created
            }
            return table
        }
    }

    private sealed class TableState {
        internal let Roots ConditionalWeakTable[object, ChildSlot] = ConditionalWeakTable[object, ChildSlot]()
        internal let Anchors ConditionalWeakTable[TValue, Node] = ConditionalWeakTable[TValue, Node]()
    }

    private var state TableState = TableState()

    /// Gets or creates the interned symbol for one key object.
    internal func GetOrAdd(key1 object, factory() -> TValue) TValue {
        let s = Volatile.Read(&state)
        let node = StepKey(s, nil, key1)
        return GetOrAddDirect(s, node, factory)
    }

    /// Gets or creates the interned symbol for one key object and an integer discriminator.
    internal func GetOrAddInt(key1 object, key2 int32, factory() -> TValue) TValue {
        let s = Volatile.Read(&state)
        let node = StepKey(s, nil, key1)
        return GetOrAddIntCore(s, node, key2, factory)
    }

    internal func GetIntBucketCountForTest(key1 object) int32 {
        let s = Volatile.Read(&state)
        if !s.Roots.TryGetValue(key1, out var slot) {
            return 0
        }
        let nodeRef = Volatile.Read(&slot.Ref)
        if nodeRef == nil || !nodeRef.TryGetTarget(out var node) {
            return 0
        }
        lock node {
            return node.IntValues?.Count ?? 0
        }
    }

    internal func GetIntPruneVisitsForTest(key1 object) int64 {
        let s = Volatile.Read(&state)
        if !s.Roots.TryGetValue(key1, out var slot) {
            return 0
        }
        let nodeRef = Volatile.Read(&slot.Ref)
        if nodeRef == nil || !nodeRef.TryGetTarget(out var node) {
            return 0
        }
        lock node {
            return node.IntPruneVisits
        }
    }

    internal func GetBranchNodeWeakRefsForTest(value TValue) List[WeakReference] {
        let result = List[WeakReference]()
        let s = Volatile.Read(&state)
        if !s.Anchors.TryGetValue(value, out var node) {
            return result
        }
        var current Node? = node
        while current != nil {
            result.Add(WeakReference(current))
            current = current.Parent
        }
        return result
    }

    /// Gets or creates the interned symbol for two key objects.
    internal func GetOrAdd(key1 object, key2 object, factory() -> TValue) TValue {
        let s = Volatile.Read(&state)
        let node = StepKey(s, StepKey(s, nil, key1), key2)
        return GetOrAddDirect(s, node, factory)
    }

    /// Gets or creates the interned symbol for three key objects.
    internal func GetOrAdd(key1 object, key2 object, key3 object, factory() -> TValue) TValue {
        let s = Volatile.Read(&state)
        let node = StepKey(s, StepKey(s, StepKey(s, nil, key1), key2), key3)
        return GetOrAddDirect(s, node, factory)
    }

    /// Gets or creates the interned symbol for two key objects and an integer discriminator.
    internal func GetOrAddInt(key1 object, key2 object, key3 int32, factory() -> TValue) TValue {
        let s = Volatile.Read(&state)
        let node = StepKey(s, StepKey(s, nil, key1), key2)
        return GetOrAddIntCore(s, node, key3, factory)
    }

    /// Gets or creates the interned symbol for a root object and a sequence of type keys.
    internal func GetOrAdd(root object, keys ImmutableArray[TypeSymbol], factory() -> TValue) TValue {
        let s = Volatile.Read(&state)
        var node = StepKey(s, nil, root)
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = StepKey(s, node, key ?? NullKeySentinel)
            }
        }
        return GetOrAddDirect(s, node, factory)
    }

    /// Gets or creates the interned symbol for a root object and two separated sequences of type keys.
    internal func GetOrAdd(
        root object,
        firstKeys ImmutableArray[TypeSymbol],
        separator object,
        secondKeys ImmutableArray[TypeSymbol],
        factory() -> TValue
    ) TValue {
        let s = Volatile.Read(&state)
        var node = StepKey(s, nil, root)
        if !firstKeys.IsDefaultOrEmpty {
            for key in firstKeys {
                node = StepKey(s, node, key ?? NullKeySentinel)
            }
        }
        node = StepKey(s, node, separator)
        if !secondKeys.IsDefaultOrEmpty {
            for key in secondKeys {
                node = StepKey(s, node, key ?? NullKeySentinel)
            }
        }
        return GetOrAddDirect(s, node, factory)
    }

    /// Gets or creates the interned symbol for a non-empty sequence of type keys and an optional suffix.
    internal func GetOrAddWithSuffix(keys ImmutableArray[TypeSymbol], suffix string?, factory() -> TValue) TValue {
        let s = Volatile.Read(&state)
        var node Node? = nil
        for var i = 0; i < keys.Length; i++ {
            node = StepType(s, node, keys[i])
        }
        return ResolveLeaf(s, node!!, suffix, factory)
    }

    /// Gets or creates the interned symbol for a root object, type keys, and an optional suffix discriminator.
    internal func GetOrAddWithSuffix(
        root object,
        keys ImmutableArray[TypeSymbol],
        suffix string?,
        factory() -> TValue
    ) TValue {
        let s = Volatile.Read(&state)
        var node = if root is TypeSymbol rootType {
            StepType(s, nil, rootType)
        } else {
            StepKey(s, nil, root)
        }
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = StepType(s, node, key)
            }
        }
        return ResolveLeaf(s, node, suffix, factory)
    }

    /// Gets or creates the interned symbol for a root object, type keys, CLR type keys, and an optional suffix.
    internal func GetOrAddWithSuffix(
        root object,
        keys ImmutableArray[TypeSymbol],
        extraKeys ImmutableArray[Type],
        suffix string?,
        factory() -> TValue
    ) TValue {
        let s = Volatile.Read(&state)
        var node = if root is TypeSymbol rootType {
            StepType(s, nil, rootType)
        } else {
            StepKey(s, nil, root)
        }
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = StepType(s, node, key)
            }
        }
        if !extraKeys.IsDefaultOrEmpty {
            for extra in extraKeys {
                node = StepKey(s, node, extra ?? NullKeySentinel)
            }
        }
        return ResolveLeaf(s, node, suffix, factory)
    }

    /// Gets or creates the interned symbol for a non-empty sequence of exact type keys and an optional suffix.
    internal func GetOrAddExact(keys ImmutableArray[TypeSymbol], suffix string?, factory() -> TValue) TValue {
        let s = Volatile.Read(&state)
        var node Node? = nil
        for var i = 0; i < keys.Length; i++ {
            node = StepKey(s, node, keys[i] ?? NullKeySentinel)
        }
        return ResolveLeaf(s, node!!, suffix, factory)
    }

    /// Gets or creates the interned symbol for a root object, exact type keys, and an optional suffix.
    internal func GetOrAddExact(
        root object,
        keys ImmutableArray[TypeSymbol],
        suffix string?,
        factory() -> TValue
    ) TValue {
        let s = Volatile.Read(&state)
        var node = StepKey(s, nil, root)
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = StepKey(s, node, key ?? NullKeySentinel)
            }
        }
        return ResolveLeaf(s, node, suffix, factory)
    }

    /// Gets or creates the interned symbol for a root object, exact type keys, and a suffix discriminator.
    internal func GetOrAddExactWithSuffix(
        root object,
        keys ImmutableArray[TypeSymbol],
        suffix string,
        factory() -> TValue
    ) TValue {
        let s = Volatile.Read(&state)
        var node = StepKey(s, nil, root)
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = StepKey(s, node, key ?? NullKeySentinel)
            }
        }
        return GetOrAddNamed(s, node, suffix, factory)
    }

    /// Replaces the root table so every cached entry is evicted immediately.
    internal func Clear() {
        Volatile.Write(&state, TableState())
    }

    private func ResolveLeaf(s TableState, node Node, suffix string?, factory() -> TValue) TValue {
        return if suffix == nil {
            GetOrAddDirect(s, node, factory)
        } else {
            GetOrAddNamed(s, node, suffix, factory)
        }
    }

    private func StepKey(s TableState, current Node?, key object) Node {
        let table = if current == nil {
            s.Roots
        } else {
            current.GetOrCreateChildren()
        }
        let slot = table.GetValue(key, CreateChildSlotCallback)
        let currentRef = Volatile.Read(&slot.Ref)
        if currentRef != nil && currentRef.TryGetTarget(out var existing) {
            return existing
        }
        lock slot {
            let lockedRef = slot.Ref
            if lockedRef != nil && lockedRef.TryGetTarget(out var existing) {
                return existing
            }
            let created = Node(current)
            Volatile.Write(&slot.Ref, WeakReference[Node](created))
            return created
        }
    }

    // Walks existing leaf lifetime-anchor symbols when a type contains uninterned wrappers
    // (NullabilityAnnotatedTypeSymbol or PinnedTypeSymbol) at any depth, so structurally equal
    // nested annotations land on one trie node while remaining weakly rooted to live symbols.
    private func StepType(s TableState, current Node?, type TypeSymbol?) Node {
        if type == nil {
            return StepKey(s, current, NullKeySentinel)
        }
        if !NeedsStructuralSuffix(type) {
            return StepKey(s, current, type)
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return StepType(s, current, annotatedBase)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return StepType(s, current, nullableUnderlying)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return StepType(s, current, platformUnderlying)
        }
        switch type {
            case pinned is PinnedTypeSymbol {
                return StepType(s, current, pinned.UnderlyingType)
            }
            case byRef is ByRefTypeSymbol {
                return StepType(s, current, byRef.PointeeType)
            }
            case pointer is PointerTypeSymbol {
                return StepType(s, current, pointer.PointeeType)
            }
            case slice is SliceTypeSymbol {
                return StepType(s, current, slice.ElementType)
            }
            case array is ArrayTypeSymbol {
                return StepType(s, current, array.ElementType)
            }
            case rectangular is RectangularArrayTypeSymbol {
                return StepType(s, current, rectangular.ElementType)
            }
            case sequence_ is SequenceTypeSymbol {
                let next = if sequence_.ProjectionScope is {} scopeKey {
                    StepKey(s, current, scopeKey)
                } else {
                    current
                }
                return StepType(s, next, sequence_.ElementType)
            }
            case asyncSequence is AsyncSequenceTypeSymbol {
                let next = if asyncSequence.ProjectionScope is {} scopeKey {
                    StepKey(s, current, scopeKey)
                } else {
                    current
                }
                return StepType(s, next, asyncSequence.ElementType)
            }
            case channel is ChannelTypeSymbol {
                let next = if channel.ProjectionScope is {} scopeKey {
                    StepKey(s, current, scopeKey)
                } else {
                    current
                }
                return StepType(s, next, channel.ElementType)
            }
            case map_ is MapTypeSymbol {
                let next = if map_.ProjectionScope is {} scopeKey {
                    StepKey(s, current, scopeKey)
                } else {
                    current
                }
                return StepType(s, StepType(s, next, map_.KeyType), map_.ValueType)
            }
            case tuple is TupleTypeSymbol {
                var next = current
                for elem in tuple.ElementTypes {
                    next = StepType(s, next, elem)
                }
                return next ?? StepKey(s, current, NullKeySentinel)
            }
            case fn is FunctionTypeSymbol {
                if !fn.Parameters.IsDefaultOrEmpty {
                    return StepKey(s, current, fn)
                }
                var next = StepType(s, current, fn.ReturnType)
                for paramType in fn.ParameterTypes {
                    next = StepType(s, next, paramType)
                }
                return next
            }
            case fp is FunctionPointerTypeSymbol {
                var next = StepType(s, current, fp.ReturnType)
                for paramType in fp.ParameterTypes {
                    next = StepType(s, next, paramType)
                }
                for conv in fp.UnmanagedConventionClrTypes {
                    next = StepKey(s, next, conv ?? NullKeySentinel)
                }
                return next
            }
            case imported is ImportedTypeSymbol {
                var next = StepKey(s, current, imported.OpenDefinition ?? imported.Type)
                for arg in imported.TypeArguments {
                    next = StepType(s, next, arg)
                }
                return next
            }
            case structure is StructSymbol {
                var next = StepKey(s, current, structure.Definition ?? structure)
                for arg in structure.EnclosingTypeArguments {
                    next = StepType(s, next, arg)
                }
                for arg in structure.TypeArguments {
                    next = StepType(s, next, arg)
                }
                return next
            }
            case iface is InterfaceSymbol {
                var next = StepKey(s, current, iface.Definition ?? iface)
                for arg in iface.EnclosingTypeArguments {
                    next = StepType(s, next, arg)
                }
                for arg in iface.TypeArguments {
                    next = StepType(s, next, arg)
                }
                return next
            }
            case enumeration is EnumSymbol {
                var next = StepKey(s, current, enumeration.Definition ?? enumeration)
                for arg in enumeration.EnclosingTypeArguments {
                    next = StepType(s, next, arg)
                }
                return next
            }
            case del is DelegateTypeSymbol {
                var next = StepKey(s, current, del.Definition ?? del)
                for arg in del.TypeArguments {
                    next = StepType(s, next, arg)
                }
                return next
            }
            default {
                return StepKey(s, current, type)
            }
        }
    }

    private func GetOrAddDirect(s TableState, node Node, factory() -> TValue) TValue {
        lock node {
            if node.DirectValue is {} existingRef && existingRef.TryGetTarget(out var existing) {
                return existing
            }
            let created = factory()
            s.Anchors.AddOrUpdate(created, node)
            node.DirectValue = WeakReference[TValue](created)
            return created
        }
    }

    private func GetOrAddIntCore(s TableState, node Node, key2 int32, factory() -> TValue) TValue {
        lock node {
            let intMap = node.IntValues ?? {
                let created = Dictionary[int32, WeakReference[TValue]]()
                node.IntValues = created
                created
            }
            if intMap.TryGetValue(key2, out var existingRef) && existingRef.TryGetTarget(out var existing) {
                return existing
            }
            node.IntWrites++
            if node.IntWrites >= node.IntNextPrune {
                let stale = List[int32]()
                for pair in intMap {
                    node.IntPruneVisits++
                    if !pair.Value.TryGetTarget(out _) {
                        stale.Add(pair.Key)
                    }
                }
                for key in stale {
                    intMap.Remove(key)
                }
                node.IntWrites = 0
                node.IntNextPrune = if intMap.Count > 64 {
                    intMap.Count
                } else {
                    64
                }
            }
            let created = factory()
            s.Anchors.AddOrUpdate(created, node)
            intMap[key2] = WeakReference[TValue](created)
            return created
        }
    }

    private func GetOrAddNamed(s TableState, node Node, suffix string, factory() -> TValue) TValue {
        lock node {
            let namedMap = node.NamedValues ?? {
                let created = Dictionary[string, WeakReference[TValue]](StringComparer.Ordinal)
                node.NamedValues = created
                created
            }
            if namedMap.TryGetValue(suffix, out var existingRef) && existingRef.TryGetTarget(out var existing) {
                return existing
            }
            node.NamedWrites++
            if node.NamedWrites >= node.NamedNextPrune {
                let stale = List[string]()
                for pair in namedMap {
                    if !pair.Value.TryGetTarget(out _) {
                        stale.Add(pair.Key)
                    }
                }
                for key in stale {
                    namedMap.Remove(key)
                }
                node.NamedWrites = 0
                node.NamedNextPrune = if namedMap.Count > 64 {
                    namedMap.Count
                } else {
                    64
                }
            }
            let created = factory()
            s.Anchors.AddOrUpdate(created, node)
            namedMap[suffix] = WeakReference[TValue](created)
            return created
        }
    }

    shared {
        private let CreateChildSlotCallback ConditionalWeakTable[object, ChildSlot].CreateValueCallback =
        (_ object) -> ChildSlot()
        private let NullKeySentinel object = SystemObject()

        internal func NeedsStructuralSuffix(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            if type.HasNullabilityAnnotation {
                return true
            }
            if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                return NeedsStructuralSuffix(nullableUnderlying)
            }
            if type.TryGetPlatformUnderlying(out var platformUnderlying) {
                return NeedsStructuralSuffix(platformUnderlying)
            }
            switch type {
                case PinnedTypeSymbol {
                    return true
                }
                case byRef is ByRefTypeSymbol {
                    return NeedsStructuralSuffix(byRef.PointeeType)
                }
                case pointer is PointerTypeSymbol {
                    return NeedsStructuralSuffix(pointer.PointeeType)
                }
                case slice is SliceTypeSymbol {
                    return NeedsStructuralSuffix(slice.ElementType)
                }
                case array is ArrayTypeSymbol {
                    return NeedsStructuralSuffix(array.ElementType)
                }
                case rectangular is RectangularArrayTypeSymbol {
                    return NeedsStructuralSuffix(rectangular.ElementType)
                }
                case sequence_ is SequenceTypeSymbol {
                    return NeedsStructuralSuffix(sequence_.ElementType)
                }
                case asyncSequence is AsyncSequenceTypeSymbol {
                    return NeedsStructuralSuffix(asyncSequence.ElementType)
                }
                case channel is ChannelTypeSymbol {
                    return NeedsStructuralSuffix(channel.ElementType)
                }
                case map_ is MapTypeSymbol {
                    return NeedsStructuralSuffix(map_.KeyType) || NeedsStructuralSuffix(map_.ValueType)
                }
                case tuple is TupleTypeSymbol {
                    return AnyNeedsStructuralSuffix(tuple.ElementTypes)
                }
                case fn is FunctionTypeSymbol {
                    if !fn.Parameters.IsDefaultOrEmpty {
                        return false
                    }
                    return NeedsStructuralSuffix(fn.ReturnType) || AnyNeedsStructuralSuffix(fn.ParameterTypes)
                }
                case fp is FunctionPointerTypeSymbol {
                    return NeedsStructuralSuffix(fp.ReturnType) || AnyNeedsStructuralSuffix(fp.ParameterTypes)
                }
                case imported is ImportedTypeSymbol when !imported.TypeArguments.IsDefaultOrEmpty {
                    return true
                }
                case structure is StructSymbol {
                    return AnyNeedsStructuralSuffix(structure.EnclosingTypeArguments) ||
                        AnyNeedsStructuralSuffix(structure.TypeArguments)
                }
                case iface is InterfaceSymbol {
                    return AnyNeedsStructuralSuffix(iface.EnclosingTypeArguments) ||
                        AnyNeedsStructuralSuffix(iface.TypeArguments)
                }
                case enumeration is EnumSymbol {
                    return AnyNeedsStructuralSuffix(enumeration.EnclosingTypeArguments)
                }
                case del is DelegateTypeSymbol {
                    return AnyNeedsStructuralSuffix(del.TypeArguments)
                }
                default {
                    return false
                }
            }
        }

        private func AnyNeedsStructuralSuffix(types ImmutableArray[TypeSymbol]) bool {
            if types.IsDefaultOrEmpty {
                return false
            }
            for item in types {
                if NeedsStructuralSuffix(item) {
                    return true
                }
            }
            return false
        }
    }
}
