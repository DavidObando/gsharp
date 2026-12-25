// <copyright file="SpillSlotMap.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic

/// The reason a bound expression needs a scratch local. One node can need slots for
/// several purposes at once (for example a lifted conversion that is also a call
/// receiver), so each purpose has its own key space.
internal enum SpillSlotPurpose {
    /// A receiver evaluated once into a local (value-type `ldloca`, constrained calls, compound receivers).
    Receiver,
    /// The `Nullable<T>` wrapper of a value-type `?.` receiver (#1700).
    NullConditionalWrapper,
    /// The result of an assignment expression, kept so the store does not re-read it (#418).
    AssignmentValue,
    /// The operand of `!!` or of a lifted unary operator (#504, #1591).
    NullableOperand,
    /// The source and result pair of a lifted `Nullable<T1>` to `Nullable<T2>` conversion (#1236).
    LiftedConversion
}

/// Scratch-local slots keyed by (purpose, node).
/// @remarks Issues #752, #1591, #6843, #6847: a map keyed only by node let one purpose
/// reuse another purpose's slot of a different type, which emitted invalid IL. Keying by
/// purpose removes that sharing, and (cref:Reserve) checks the type of every reused slot.
internal class SpillSlotMap {
    private let slots Dictionary[(SpillSlotPurpose, BoundExpression), int32] = Dictionary[
        (SpillSlotPurpose, BoundExpression),
        int32
    ]()

    /// Gets the number of reserved entries.
    prop Count int32 -> this.slots.Count

    /// Gets the storage the map keeps, counting unused capacity.
    func EnsureCapacity(capacity int32) int32 -> this.slots.EnsureCapacity(capacity)

    /// Removes every entry.
    func Clear() {
        this.slots.Clear()
    }

    /// Looks up the first slot reserved for `node` and `purpose`.
    func TryGet(purpose SpillSlotPurpose, node BoundExpression, out slot int32) bool -> this.slots.TryGetValue(
        (purpose, node),
        out slot
    )

    /// Gets the first slot reserved for `node` and `purpose`, or throws when the planner reserved none.
    func Get(purpose SpillSlotPurpose, node BoundExpression) int32 {
        if !this.slots.TryGetValue((purpose, node), out var slot) {
            throw InvalidOperationException("No ${purpose} scratch slot was planned for ${node.Kind}.")
        }
        return slot
    }

    /// Reserves a local typed `type` (and a second local typed `second` right after it, when
    /// given) for `node` and `purpose`, or returns the slot already reserved for them after
    /// checking that each reused local has the required type.
    /// @returns The first slot.
    func Reserve(
        purpose SpillSlotPurpose,
        node BoundExpression,
        localTypes List[TypeSymbol],
        type TypeSymbol,
        second TypeSymbol? = nil
    ) int32 {
        if this.slots.TryGetValue((purpose, node), out var existing) {
            RequireSlotType(localTypes, existing, type, "${purpose}", node)
            if second != nil {
                RequireSlotType(localTypes, existing + 1, second, "${purpose}", node)
            }
            return existing
        }
        let first = localTypes.Count
        localTypes.Add(type)
        if second != nil {
            localTypes.Add(second)
        }
        this.slots[(purpose, node)] = first
        return first
    }

    shared {
        /// Throws when a planned scratch slot that is about to be reused does not have the
        /// type its new use requires. Every planner site that reuses a slot calls this.
        func RequireSlotType(
            localTypes List[TypeSymbol],
            index int32,
            required TypeSymbol,
            use string,
            node BoundNode
        ) {
            if index < localTypes.Count && object.ReferenceEquals(localTypes[index], required) {
                return
            }
            let found = if index < localTypes.Count { localTypes[index].Name } else { "<none>" }
            throw InvalidOperationException(
                "${use} scratch slot ${index} for ${node.Kind} has type '${found}', but '${required.Name}' is required."
            )
        }
    }
}
