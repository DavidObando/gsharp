// <copyright file="EmitScratch.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Threading

/// A small thread-safe free list of reusable scratch objects. One pool belongs
/// to one emitter, so no state is shared between compilations.
/// @remarks `Rent` gives out a (cref:ScratchLease). Only the first `Release` of a
/// lease resets the item and makes it free again, so a second release (even after
/// another caller rented the same item) does nothing. The item is reset while its
/// releaser is the only owner, before it is published to the free list. An item
/// that `reset` rejects (for example one that kept too much storage) is dropped.
/// An item whose lease is never released (for example after an exception that
/// skips the caller's cleanup) is simply collected; the pool never holds a
/// partly used item.
internal class ScratchPool[T] {
    private const MaxRetained int32 = 8
    private let reusedCounterName string
    private let createdCounterName string
    private let droppedCounterName string
    private let create Func[T]
    private let reset Func[T, bool]
    private var fastSlot object?
    private let free Stack[T] = Stack[T]()

    init(counterPrefix string, create Func[T], reset Func[T, bool]) {
        this.reusedCounterName = counterPrefix + ".reused"
        this.createdCounterName = counterPrefix + ".created"
        this.droppedCounterName = counterPrefix + ".dropped"
        this.create = create
        this.reset = reset
    }

    /// Gets the number of items currently waiting for reuse.
    func GetFreeCount() int32 {
        let fastCount = if Volatile.Read(&this.fastSlot) != nil { 1 } else { 0 }
        lock this.free {
            return fastCount + this.free.Count
        }
    }

    /// Takes a cleared item, creating one when none is free.
    func Rent() ScratchLease[T] {
        let fast = Interlocked.Exchange(&this.fastSlot, nil)
        if fast != nil {
            CompilationMeasurements.Count(this.reusedCounterName)
            return ScratchLease[T](this, cast[T](fast))
        }
        lock this.free {
            if this.free.Count > 0 {
                CompilationMeasurements.Count(this.reusedCounterName)
                return ScratchLease[T](this, this.free.Pop())
            }
        }
        CompilationMeasurements.Count(this.createdCounterName)
        return ScratchLease[T](this, this.create())
    }

    /// Resets and publishes an item whose lease was just released. Called by the lease only.
    internal func Accept(item T) {
        // The releasing lease is the only owner here, so the reset needs no lock.
        if !this.reset(item) {
            CompilationMeasurements.Count(this.droppedCounterName)
            return
        }
        if item != nil && Interlocked.CompareExchange(&this.fastSlot, cast[object](item), nil) == nil {
            return
        }
        lock this.free {
            if this.free.Count < MaxRetained - 1 {
                this.free.Push(item)
            }
        }
    }
}

/// One loan of a pooled item. Release it once the item is no longer used.
internal class ScratchLease[T] {
    private let pool ScratchPool[T]
    private var released int32

    internal init(pool ScratchPool[T], item T) {
        this.pool = pool
        Item = item
    }

    /// Gets the borrowed item. Do not use it after (cref:Release).
    prop Item T {
        get;
    }

    /// Gives the item back. Later calls on the same lease do nothing.
    func Release() {
        if Interlocked.Exchange(&this.released, 1) == 0 {
            this.pool.Accept(Item)
        }
    }
}

/// The reusable collections of one method-body planning pass: the sinks that
/// the slot collectors fill. Each collector clears its sink before it walks, and
/// the pool clears all of them again on release so no bound node stays reachable.
internal class PlannerScratch {
    internal let BlockExpressionLocals List[VariableSymbol] = List[VariableSymbol]()
    internal let StructLiterals List[BoundStructLiteralExpression] = List[BoundStructLiteralExpression]()
    internal let NullConditionals List[BoundNullConditionalAccessExpression] = List[
        BoundNullConditionalAccessExpression
    ]()
    internal let MapIndexReads List[BoundIndexExpression] = List[BoundIndexExpression]()
    internal let DefaultExpressions List[BoundDefaultExpression] = List[BoundDefaultExpression]()
    internal let StackAllocs List[BoundStackAllocExpression] = List[BoundStackAllocExpression]()
    internal let RootStackAllocs HashSet[BoundStackAllocExpression] = HashSet[BoundStackAllocExpression]()
    internal let ReceiverSpills List[BoundExpression] = List[BoundExpression]()
    internal let IndexAssignmentValueSpills List[BoundExpression] = List[BoundExpression]()
    internal let AssignmentValueSpills List[BoundExpression] = List[BoundExpression]()
    internal let NullableUnwraps List[BoundUnaryExpression] = List[BoundUnaryExpression]()
    internal let NullableCoalesces List[BoundBinaryExpression] = List[BoundBinaryExpression]()
    internal let LiftedBinaryOperators List[BoundExpression] = List[BoundExpression]()
    internal let NullableConversions List[BoundExpression] = List[BoundExpression]()

    /// Gets the number of times this scratch was cleared for reuse. Zero means no body has used it yet.
    prop Clears int32 {
        get;
        private set;
    }

    /// Gets the storage the collectors keep after a `Clear`: list capacities and hash table sizes.
    /// A collector that grew in an earlier planning region keeps its storage when a later
    /// region clears it, so the count of live entries cannot tell how large the scratch is.
    prop RetainedCapacity int32 -> this.BlockExpressionLocals.Capacity +
        this.StructLiterals.Capacity +
        this.NullConditionals.Capacity +
        this.MapIndexReads.Capacity +
        this.DefaultExpressions.Capacity +
        this.StackAllocs.Capacity +
        this.RootStackAllocs.EnsureCapacity(0) +
        this.ReceiverSpills.Capacity +
        this.IndexAssignmentValueSpills.Capacity +
        this.AssignmentValueSpills.Capacity +
        this.NullableUnwraps.Capacity +
        this.NullableCoalesces.Capacity +
        this.LiftedBinaryOperators.Capacity +
        this.NullableConversions.Capacity

    /// Gets the total number of elements still held (zero after `Clear`).
    prop HeldCount int32 -> this.BlockExpressionLocals.Count +
        this.StructLiterals.Count +
        this.NullConditionals.Count +
        this.MapIndexReads.Count +
        this.DefaultExpressions.Count +
        this.StackAllocs.Count +
        this.RootStackAllocs.Count +
        this.ReceiverSpills.Count +
        this.IndexAssignmentValueSpills.Count +
        this.AssignmentValueSpills.Count +
        this.NullableUnwraps.Count +
        this.NullableCoalesces.Count +
        this.LiftedBinaryOperators.Count +
        this.NullableConversions.Count

    func Clear() {
        if this.BlockExpressionLocals.Count != 0 {
            this.BlockExpressionLocals.Clear()
        }
        if this.StructLiterals.Count != 0 {
            this.StructLiterals.Clear()
        }
        if this.NullConditionals.Count != 0 {
            this.NullConditionals.Clear()
        }
        if this.MapIndexReads.Count != 0 {
            this.MapIndexReads.Clear()
        }
        if this.DefaultExpressions.Count != 0 {
            this.DefaultExpressions.Clear()
        }
        if this.StackAllocs.Count != 0 {
            this.StackAllocs.Clear()
        }
        if this.RootStackAllocs.Count != 0 {
            this.RootStackAllocs.Clear()
        }
        if this.ReceiverSpills.Count != 0 {
            this.ReceiverSpills.Clear()
        }
        if this.IndexAssignmentValueSpills.Count != 0 {
            this.IndexAssignmentValueSpills.Clear()
        }
        if this.AssignmentValueSpills.Count != 0 {
            this.AssignmentValueSpills.Clear()
        }
        if this.NullableUnwraps.Count != 0 {
            this.NullableUnwraps.Clear()
        }
        if this.NullableCoalesces.Count != 0 {
            this.NullableCoalesces.Clear()
        }
        if this.LiftedBinaryOperators.Count != 0 {
            this.LiftedBinaryOperators.Clear()
        }
        if this.NullableConversions.Count != 0 {
            this.NullableConversions.Clear()
        }
        Clears++
    }
}

/// The slot-tracking collections of one method-body emit session. Instances
/// are reused across bodies through a (cref:ScratchPool).
internal class SessionScratch {
    /// Largest total retained storage (entries plus unused capacity) that is worth keeping for the next body.
    internal const MaxRetainedEntries int32 = 8192

    internal let IlBuilder BlobBuilder = BlobBuilder()
    internal let ControlFlow ControlFlowBuilder = ControlFlowBuilder()
    internal let Locals Dictionary[VariableSymbol, int32] = Dictionary[VariableSymbol, int32]()
    internal let Labels Dictionary[BoundLabel, LabelHandle] = Dictionary[BoundLabel, LabelHandle]()
    internal let LocalTypes List[TypeSymbol] = List[TypeSymbol]()
    internal let StructLiteralSlots Dictionary[BoundStructLiteralExpression, int32] = Dictionary[
        BoundStructLiteralExpression,
        int32
    ]()
    internal let DefaultExpressionSlots Dictionary[BoundDefaultExpression, int32] = Dictionary[
        BoundDefaultExpression,
        int32
    ]()
    internal let MapIndexSlots Dictionary[BoundIndexExpression, int32] = Dictionary[BoundIndexExpression, int32]()
    internal let PatternSwitchSlots Dictionary[BoundPatternSwitchStatement, int32] = Dictionary[
        BoundPatternSwitchStatement,
        int32
    ]()
    internal let TypePatternScratchSlots Dictionary[BoundTypePattern, int32] = Dictionary[BoundTypePattern, int32]()
    internal let SwitchExpressionSlots Dictionary[
        BoundSwitchExpression,
        (Result int32, Discriminant int32)
    ] = Dictionary[BoundSwitchExpression, (Result int32, Discriminant int32)]()
    internal let ChannelOpSlots Dictionary[BoundNode, (VT int32, TA int32, Result int32, Spare int32)] = Dictionary[
        BoundNode,
        (VT int32, TA int32, Result int32, Spare int32)
    ]()
    internal let ReceiverSpillSlots Dictionary[BoundExpression, int32] = Dictionary[BoundExpression, int32]()
    internal let StackAllocResultSlots Dictionary[BoundStackAllocExpression, int32] = Dictionary[
        BoundStackAllocExpression,
        int32
    ]()
    internal let StackAllocCountSlots Dictionary[BoundStackAllocExpression, int32] = Dictionary[
        BoundStackAllocExpression,
        int32
    ]()
    internal let IndexAssignmentValueSlots Dictionary[BoundExpression, int32] = Dictionary[BoundExpression, int32]()
    internal let LiftedBinaryOperatorSlots Dictionary[BoundExpression, LiftedBinarySlots] = Dictionary[
        BoundExpression,
        LiftedBinarySlots
    ]()
    internal let NullableCoalesceSpillSlots Dictionary[BoundBinaryExpression, int32] = Dictionary[
        BoundBinaryExpression,
        int32
    ]()
    internal let ConstValues Dictionary[VariableSymbol, object] = Dictionary[VariableSymbol, object]()
    private var planner PlannerScratch?

    /// Gets the planner collectors that belong to this scratch, creating them on first use.
    func GetPlanner() PlannerScratch {
        if this.planner == nil {
            this.planner = PlannerScratch()
        }
        return this.planner!!
    }

    /// Gets the total number of entries held by the collections (zero after `Reset`).
    prop HeldCount int32 -> this.Locals.Count +
        this.Labels.Count +
        this.LocalTypes.Count +
        this.StructLiteralSlots.Count +
        this.DefaultExpressionSlots.Count +
        this.MapIndexSlots.Count +
        this.PatternSwitchSlots.Count +
        this.TypePatternScratchSlots.Count +
        this.SwitchExpressionSlots.Count +
        this.ChannelOpSlots.Count +
        this.ReceiverSpillSlots.Count +
        this.StackAllocResultSlots.Count +
        this.StackAllocCountSlots.Count +
        this.IndexAssignmentValueSlots.Count +
        this.LiftedBinaryOperatorSlots.Count +
        this.NullableCoalesceSpillSlots.Count +
        this.ConstValues.Count +
        (this.planner?.HeldCount ?? 0)

    /// Gets the storage the collections keep, counting unused capacity. It stays high after
    /// `Reset` for a collection that grew, which is why `Reset` decides on it and not on `HeldCount`.
    prop RetainedCapacity int32 -> this.Locals.EnsureCapacity(0) +
        this.Labels.EnsureCapacity(0) +
        this.LocalTypes.Capacity +
        this.StructLiteralSlots.EnsureCapacity(0) +
        this.DefaultExpressionSlots.EnsureCapacity(0) +
        this.MapIndexSlots.EnsureCapacity(0) +
        this.PatternSwitchSlots.EnsureCapacity(0) +
        this.TypePatternScratchSlots.EnsureCapacity(0) +
        this.SwitchExpressionSlots.EnsureCapacity(0) +
        this.ChannelOpSlots.EnsureCapacity(0) +
        this.ReceiverSpillSlots.EnsureCapacity(0) +
        this.StackAllocResultSlots.EnsureCapacity(0) +
        this.StackAllocCountSlots.EnsureCapacity(0) +
        this.IndexAssignmentValueSlots.EnsureCapacity(0) +
        this.LiftedBinaryOperatorSlots.EnsureCapacity(0) +
        this.NullableCoalesceSpillSlots.EnsureCapacity(0) +
        this.ConstValues.EnsureCapacity(0) +
        (this.planner?.RetainedCapacity ?? 0)

    /// Empties every collection. Returns `false` when the scratch keeps too much storage to reuse.
    func Reset() bool {
        let keep = this.RetainedCapacity <= MaxRetainedEntries &&
            this.Locals.EnsureCapacity(0) <= 512 &&
            this.Labels.EnsureCapacity(0) <= 512 &&
            this.IlBuilder.Count <= 32768
        if this.IlBuilder.Count != 0 {
            this.IlBuilder.Clear()
        }
        this.ControlFlow.Clear()
        if this.Locals.Count != 0 {
            this.Locals.Clear()
        }
        if this.Labels.Count != 0 {
            this.Labels.Clear()
        }
        if this.LocalTypes.Count != 0 {
            this.LocalTypes.Clear()
        }
        if this.StructLiteralSlots.Count != 0 {
            this.StructLiteralSlots.Clear()
        }
        if this.DefaultExpressionSlots.Count != 0 {
            this.DefaultExpressionSlots.Clear()
        }
        if this.MapIndexSlots.Count != 0 {
            this.MapIndexSlots.Clear()
        }
        if this.PatternSwitchSlots.Count != 0 {
            this.PatternSwitchSlots.Clear()
        }
        if this.TypePatternScratchSlots.Count != 0 {
            this.TypePatternScratchSlots.Clear()
        }
        if this.SwitchExpressionSlots.Count != 0 {
            this.SwitchExpressionSlots.Clear()
        }
        if this.ChannelOpSlots.Count != 0 {
            this.ChannelOpSlots.Clear()
        }
        if this.ReceiverSpillSlots.Count != 0 {
            this.ReceiverSpillSlots.Clear()
        }
        if this.StackAllocResultSlots.Count != 0 {
            this.StackAllocResultSlots.Clear()
        }
        if this.StackAllocCountSlots.Count != 0 {
            this.StackAllocCountSlots.Clear()
        }
        if this.IndexAssignmentValueSlots.Count != 0 {
            this.IndexAssignmentValueSlots.Clear()
        }
        if this.LiftedBinaryOperatorSlots.Count != 0 {
            this.LiftedBinaryOperatorSlots.Clear()
        }
        if this.NullableCoalesceSpillSlots.Count != 0 {
            this.NullableCoalesceSpillSlots.Clear()
        }
        if this.ConstValues.Count != 0 {
            this.ConstValues.Clear()
        }
        this.planner?.Clear()
        return keep
    }
}
