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
        var node = Volatile.Read(&roots).GetValue(CanonicalKey(keys[0]), CreateNodeCallback)
        for var i = 1; i < keys.Length; i++ {
            node = node.GetChild(CanonicalKey(keys[i]))
        }
        return if suffix == nil {
            GetOrAddDirect(node, factory)
        } else {
            GetOrAddNamed(node, suffix, factory)
        }
    }

    /// Gets or creates the interned symbol for a root object, type keys, and an optional suffix discriminator.
    internal func GetOrAddWithSuffix(
        root object,
        keys ImmutableArray[TypeSymbol],
        suffix string?,
        factory() -> TValue
    ) TValue {
        var node = Volatile.Read(&roots).GetValue(CanonicalKey(root), CreateNodeCallback)
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = node.GetChild(CanonicalKey(key))
            }
        }
        return if suffix == nil {
            GetOrAddDirect(node, factory)
        } else {
            GetOrAddNamed(node, suffix, factory)
        }
    }

    /// Gets or creates the interned symbol for a root object, type keys, CLR type keys, and an optional suffix.
    internal func GetOrAddWithSuffix(
        root object,
        keys ImmutableArray[TypeSymbol],
        extraKeys ImmutableArray[Type],
        suffix string?,
        factory() -> TValue
    ) TValue {
        var node = Volatile.Read(&roots).GetValue(CanonicalKey(root), CreateNodeCallback)
        if !keys.IsDefaultOrEmpty {
            for key in keys {
                node = node.GetChild(CanonicalKey(key))
            }
        }
        if !extraKeys.IsDefaultOrEmpty {
            for extra in extraKeys {
                node = node.GetChild(extra ?? NullKeySentinel)
            }
        }
        return if suffix == nil {
            GetOrAddDirect(node, factory)
        } else {
            GetOrAddNamed(node, suffix, factory)
        }
    }

    /// Replaces the root table so every cached entry is evicted immediately.
    internal func Clear() {
        Volatile.Write(&roots, ConditionalWeakTable[object, Node]())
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

        private func CanonicalKey(key object?) object {
            if key == nil {
                return NullKeySentinel
            }
            var current = key
            while true {
                if current is NullabilityAnnotatedTypeSymbol annotated {
                    current = annotated.BaseType
                } else if current is PinnedTypeSymbol pinned {
                    current = pinned.UnderlyingType
                } else {
                    return current
                }
            }
        }

        internal func NeedsStructuralSuffix(type TypeSymbol?) bool {
            if type == nil {
                return false
            }
            if type is NullabilityAnnotatedTypeSymbol or PinnedTypeSymbol {
                return true
            }
            for element in type.GetElementPositions() {
                if NeedsStructuralSuffix(element) {
                    return true
                }
            }
            return false
        }
    }
}
