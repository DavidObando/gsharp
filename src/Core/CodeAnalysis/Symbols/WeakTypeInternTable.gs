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
    private sealed class Node {
        private var children ConditionalWeakTable[object, Node]?
        internal var DirectValue WeakReference[TValue]?
        internal var NamedValues Dictionary[string, WeakReference[TValue]]?
        internal var NamedWrites int32
        internal var IntValues Dictionary[int32, WeakReference[TValue]]?
        internal var IntWrites int32

        internal func GetChild(key object) Node {
            var table = Volatile.Read(&children)
            if table == nil {
                let created = ConditionalWeakTable[object, Node]()
                table = Interlocked.CompareExchange(&children, created, nil) ?? created
            }
            return table.GetValue(key, CreateNodeCallback)
        }
    }

    private var roots ConditionalWeakTable[object, Node] = ConditionalWeakTable[object, Node]()

    /// Gets or creates the interned symbol for one key object.
    internal func GetOrAdd(key1 object, factory() -> TValue) TValue {
        let node = Volatile.Read(&roots).GetValue(key1, CreateNodeCallback)
        return GetOrAddDirect(node, factory)
    }

    /// Gets or creates the interned symbol for one key object and an integer discriminator.
    internal func GetOrAddInt(key1 object, key2 int32, factory() -> TValue) TValue {
        let node = Volatile.Read(&roots).GetValue(key1, CreateNodeCallback)
        return GetOrAddIntCore(node, key2, factory)
    }

    internal func GetIntBucketCountForTest(key1 object) int32 {
        if !Volatile.Read(&roots).TryGetValue(key1, out var node) {
            return 0
        }
        lock node {
            return node.IntValues?.Count ?? 0
        }
    }

    /// Gets or creates the interned symbol for two key objects.
    internal func GetOrAdd(key1 object, key2 object, factory() -> TValue) TValue {
        let node = Volatile.Read(&roots).GetValue(key1, CreateNodeCallback).GetChild(key2)
        return GetOrAddDirect(node, factory)
    }

    /// Gets or creates the interned symbol for a root object and a sequence of type keys.
    internal func GetOrAdd(root object, keys ImmutableArray[TypeSymbol], factory() -> TValue) TValue {
        var node = Volatile.Read(&roots).GetValue(root, CreateNodeCallback)
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = node.GetChild(key ?? NullKeySentinel)
            }
        }
        return GetOrAddDirect(node, factory)
    }

    /// Gets or creates the interned symbol for a root object and two separated sequences of type keys.
    internal func GetOrAdd(
        root object,
        firstKeys ImmutableArray[TypeSymbol],
        separator object,
        secondKeys ImmutableArray[TypeSymbol],
        factory() -> TValue
    ) TValue {
        var node = Volatile.Read(&roots).GetValue(root, CreateNodeCallback)
        if !firstKeys.IsDefaultOrEmpty {
            for key in firstKeys {
                node = node.GetChild(key ?? NullKeySentinel)
            }
        }
        node = node.GetChild(separator)
        if !secondKeys.IsDefaultOrEmpty {
            for key in secondKeys {
                node = node.GetChild(key ?? NullKeySentinel)
            }
        }
        return GetOrAddDirect(node, factory)
    }

    /// Gets or creates the interned symbol for a non-empty sequence of type keys and an optional suffix.
    internal func GetOrAddWithSuffix(keys ImmutableArray[TypeSymbol], suffix string?, factory() -> TValue) TValue {
        var node Node? = nil
        for var i = 0; i < keys.Length; i++ {
            node = StepType(node, keys[i])
        }
        return ResolveLeaf(node!!, suffix, factory)
    }

    /// Gets or creates the interned symbol for a root object, type keys, and an optional suffix discriminator.
    internal func GetOrAddWithSuffix(
        root object,
        keys ImmutableArray[TypeSymbol],
        suffix string?,
        factory() -> TValue
    ) TValue {
        var node = if root is TypeSymbol rootType {
            StepType(nil, rootType)
        } else {
            StepKey(nil, root)
        }
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = StepType(node, key)
            }
        }
        return ResolveLeaf(node, suffix, factory)
    }

    /// Gets or creates the interned symbol for a root object, type keys, CLR type keys, and an optional suffix.
    internal func GetOrAddWithSuffix(
        root object,
        keys ImmutableArray[TypeSymbol],
        extraKeys ImmutableArray[Type],
        suffix string?,
        factory() -> TValue
    ) TValue {
        var node = if root is TypeSymbol rootType {
            StepType(nil, rootType)
        } else {
            StepKey(nil, root)
        }
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = StepType(node, key)
            }
        }
        if !extraKeys.IsDefaultOrEmpty {
            for extra in extraKeys {
                node = StepKey(node, extra ?? NullKeySentinel)
            }
        }
        return ResolveLeaf(node, suffix, factory)
    }

    /// Gets or creates the interned symbol for a root object, exact type keys, and a suffix discriminator.
    internal func GetOrAddExactWithSuffix(
        root object,
        keys ImmutableArray[TypeSymbol],
        suffix string,
        factory() -> TValue
    ) TValue {
        var node = Volatile.Read(&roots).GetValue(root, CreateNodeCallback)
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = node.GetChild(key ?? NullKeySentinel)
            }
        }
        return GetOrAddNamed(node, suffix, factory)
    }

    /// Replaces the root table so every cached entry is evicted immediately.
    internal func Clear() {
        Volatile.Write(&roots, ConditionalWeakTable[object, Node]())
    }

    private func ResolveLeaf(node Node, suffix string?, factory() -> TValue) TValue {
        return if suffix == nil {
            GetOrAddDirect(node, factory)
        } else {
            GetOrAddNamed(node, suffix, factory)
        }
    }

    private func StepKey(current Node?, key object) Node {
        return if current == nil {
            Volatile.Read(&roots).GetValue(key, CreateNodeCallback)
        } else {
            current.GetChild(key)
        }
    }

    // Walks existing leaf lifetime-anchor symbols when a type contains uninterned wrappers
    // (NullabilityAnnotatedTypeSymbol or PinnedTypeSymbol) at any depth, so structurally equal
    // nested annotations land on one trie node while remaining weakly rooted to live symbols.
    private func StepType(current Node?, type TypeSymbol?) Node {
        if type == nil {
            return StepKey(current, NullKeySentinel)
        }
        if !NeedsStructuralSuffix(type) {
            return StepKey(current, type)
        }
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return StepType(current, annotatedBase)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return StepType(current, nullableUnderlying)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return StepType(current, platformUnderlying)
        }
        switch type {
            case pinned is PinnedTypeSymbol {
                return StepType(current, pinned.UnderlyingType)
            }
            case byRef is ByRefTypeSymbol {
                return StepType(current, byRef.PointeeType)
            }
            case pointer is PointerTypeSymbol {
                return StepType(current, pointer.PointeeType)
            }
            case slice is SliceTypeSymbol {
                return StepType(current, slice.ElementType)
            }
            case array is ArrayTypeSymbol {
                return StepType(current, array.ElementType)
            }
            case rectangular is RectangularArrayTypeSymbol {
                return StepType(current, rectangular.ElementType)
            }
            case sequence_ is SequenceTypeSymbol {
                return StepType(current, sequence_.ElementType)
            }
            case asyncSequence is AsyncSequenceTypeSymbol {
                return StepType(current, asyncSequence.ElementType)
            }
            case channel is ChannelTypeSymbol {
                return StepType(current, channel.ElementType)
            }
            case map_ is MapTypeSymbol {
                return StepType(StepType(current, map_.KeyType), map_.ValueType)
            }
            case tuple is TupleTypeSymbol {
                var next = current
                for elem in tuple.ElementTypes {
                    next = StepType(next, elem)
                }
                return next ?? StepKey(current, NullKeySentinel)
            }
            case fn is FunctionTypeSymbol {
                if !fn.Parameters.IsDefaultOrEmpty {
                    return StepKey(current, fn)
                }
                var next = StepType(current, fn.ReturnType)
                for paramType in fn.ParameterTypes {
                    next = StepType(next, paramType)
                }
                return next
            }
            case fp is FunctionPointerTypeSymbol {
                var next = StepType(current, fp.ReturnType)
                for paramType in fp.ParameterTypes {
                    next = StepType(next, paramType)
                }
                for conv in fp.UnmanagedConventionClrTypes {
                    next = StepKey(next, conv ?? NullKeySentinel)
                }
                return next
            }
            case imported is ImportedTypeSymbol {
                var next = StepKey(current, imported.OpenDefinition ?? imported.Type)
                for arg in imported.TypeArguments {
                    next = StepType(next, arg)
                }
                return next
            }
            case structure is StructSymbol {
                var next = StepKey(current, structure.Definition ?? structure)
                for arg in structure.EnclosingTypeArguments {
                    next = StepType(next, arg)
                }
                for arg in structure.TypeArguments {
                    next = StepType(next, arg)
                }
                return next
            }
            case iface is InterfaceSymbol {
                var next = StepKey(current, iface.Definition ?? iface)
                for arg in iface.EnclosingTypeArguments {
                    next = StepType(next, arg)
                }
                for arg in iface.TypeArguments {
                    next = StepType(next, arg)
                }
                return next
            }
            case enumeration is EnumSymbol {
                var next = StepKey(current, enumeration.Definition ?? enumeration)
                for arg in enumeration.EnclosingTypeArguments {
                    next = StepType(next, arg)
                }
                return next
            }
            case del is DelegateTypeSymbol {
                var next = StepKey(current, del.Definition ?? del)
                for arg in del.TypeArguments {
                    next = StepType(next, arg)
                }
                return next
            }
            default {
                return StepKey(current, type)
            }
        }
    }

    private func GetOrAddDirect(node Node, factory() -> TValue) TValue {
        lock node {
            if node.DirectValue is {} existingRef && existingRef.TryGetTarget(out var existing) {
                return existing
            }
            let created = factory()
            node.DirectValue = WeakReference[TValue](created)
            return created
        }
    }

    private func GetOrAddIntCore(node Node, key2 int32, factory() -> TValue) TValue {
        lock node {
            let intMap = node.IntValues ?? {
                let created = Dictionary[int32, WeakReference[TValue]]()
                node.IntValues = created
                created
            }
            if intMap.TryGetValue(key2, out var existingRef) && existingRef.TryGetTarget(out var existing) {
                return existing
            }
            node.IntWrites = (node.IntWrites + 1) % 64
            if node.IntWrites == 0 && intMap.Count > 16 {
                let stale = List[int32]()
                for pair in intMap {
                    if !pair.Value.TryGetTarget(out _) {
                        stale.Add(pair.Key)
                    }
                }
                for key in stale {
                    intMap.Remove(key)
                }
            }
            let created = factory()
            intMap[key2] = WeakReference[TValue](created)
            return created
        }
    }

    private func GetOrAddNamed(node Node, suffix string, factory() -> TValue) TValue {
        lock node {
            let namedMap = node.NamedValues ?? {
                let created = Dictionary[string, WeakReference[TValue]](StringComparer.Ordinal)
                node.NamedValues = created
                created
            }
            if namedMap.TryGetValue(suffix, out var existingRef) && existingRef.TryGetTarget(out var existing) {
                return existing
            }
            node.NamedWrites = (node.NamedWrites + 1) % 64
            if node.NamedWrites == 0 && namedMap.Count > 16 {
                let stale = List[string]()
                for pair in namedMap {
                    if !pair.Value.TryGetTarget(out _) {
                        stale.Add(pair.Key)
                    }
                }
                for key in stale {
                    namedMap.Remove(key)
                }
            }
            let created = factory()
            namedMap[suffix] = WeakReference[TValue](created)
            return created
        }
    }

    shared {
        private let CreateNodeCallback ConditionalWeakTable[object, Node].CreateValueCallback = (_ object) -> Node()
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
