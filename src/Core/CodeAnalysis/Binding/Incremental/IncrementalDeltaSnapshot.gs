// <copyright file="IncrementalDeltaSnapshot.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable

/// Copy-on-write read-only dictionary backed by a fixed root dictionary plus small immutable overrides (#6426).
internal sealed class RootBackedReadOnlyDictionary[TKey class, TValue] : IReadOnlyDictionary[TKey, TValue] {
    private let root IReadOnlyDictionary[TKey, TValue]
    private let overrides ImmutableDictionary[TKey, TValue]

    internal init(root IReadOnlyDictionary[TKey, TValue], overrides ImmutableDictionary[TKey, TValue]) {
        this.root = root
        this.overrides = overrides
    }

    internal prop Root IReadOnlyDictionary[TKey, TValue] -> root

    internal prop Overrides ImmutableDictionary[TKey, TValue] -> overrides

    prop Count int32 {
        get {
            var count = root.Count
            for pair in overrides {
                if !root.ContainsKey(pair.Key) {
                    count++
                }
            }
            return count
        }
    }

    prop Keys IEnumerable[TKey] -> EnumerateKeys()

    prop Values IEnumerable[TValue] -> EnumerateValues()

    prop this[key TKey]TValue {
        get {
            if overrides.TryGetValue(key, out var updated) {
                return updated
            }
            return root[key]
        }
    }

    func ContainsKey(key TKey) bool -> overrides.ContainsKey(key) || root.ContainsKey(key)

    func TryGetValue(key TKey, out value TValue) bool {
        if overrides.TryGetValue(key, out value) {
            return true
        }
        return root.TryGetValue(key, out value)
    }

    func GetEnumerator() IEnumerator[KeyValuePair[TKey, TValue]] -> EnumeratePairs().GetEnumerator()

    private func (IEnumerable) GetEnumerator() IEnumerator -> GetEnumerator()

    private func EnumerateKeys() sequence[TKey] {
        for pair in EnumeratePairs() {
            yield pair.Key
        }
    }

    private func EnumerateValues() sequence[TValue] {
        for pair in EnumeratePairs() {
            yield pair.Value
        }
    }

    private func EnumeratePairs() sequence[KeyValuePair[TKey, TValue]] {
        for pair in overrides {
            yield pair
        }
        for pair in root {
            if !overrides.ContainsKey(pair.Key) {
                yield pair
            }
        }
    }

    shared {
        internal func WithUpdates(
            baseMap IReadOnlyDictionary[TKey, TValue]?,
            updates List[KeyValuePair[TKey, TValue]],
            comparer IEqualityComparer[TKey]
        ) IReadOnlyDictionary[TKey, TValue]? {
            if baseMap == nil {
                return nil
            }
            if updates.Count == 0 {
                return baseMap
            }
            if baseMap is RootBackedReadOnlyDictionary[TKey, TValue]existing {
                return RootBackedReadOnlyDictionary[TKey, TValue](existing.Root, existing.Overrides.SetItems(updates))
            }
            let builder = ImmutableDictionary.CreateBuilder[TKey, TValue](comparer)
            for pair in updates {
                builder[pair.Key] = pair.Value
            }
            return RootBackedReadOnlyDictionary[TKey, TValue](baseMap, builder.ToImmutable())
        }
    }
}

/// Identifies which member-body loop in (cref:Binder.BindProgram) binds a (cref:FunctionSymbol) (#6426).
internal enum MemberBindKind {
    TopLevelFunction,
    StructMethod,
    StructStaticMethod,
    InterfaceMethod,
    InterfaceStaticMethod,
    InterfacePrivateMethod,
    InterfaceStaticPrivateMethod,
    InterfacePropertyGetter,
    InterfacePropertySetter,
    InterfaceEventAdd,
    InterfaceEventRemove,
    ExplicitConstructor,
    Deinitializer,
    StructPropertyGetter,
    StructPropertySetter,
    StructEventAdd,
    StructEventRemove,
    StructEventRaise,
    StructStaticPropertyGetter,
    StructStaticPropertySetter,
    StructStaticEventAdd,
    StructStaticEventRemove,
    StructStaticEventRaise
}

/// Immutable per-member binding descriptor captured on the root bind for O(dirty) body-only delta binds (#6426).
internal sealed class MemberBindDescriptor {
    internal init(
        function FunctionSymbol,
        kind MemberBindKind,
        orderIndex int32,
        owner StructSymbol? = nil,
        constructor ConstructorSymbol? = nil,
        property PropertySymbol? = nil,
        ev EventSymbol? = nil,
        isInferredRichAnonymousReturn bool = false
    ) {
        Function = function
        Kind = kind
        OrderIndex = orderIndex
        Owner = owner
        Constructor = constructor
        Property = property
        Event = ev
        IsInferredRichAnonymousReturn = isInferredRichAnonymousReturn
    }

    internal prop Function FunctionSymbol {
        get;
    }

    internal prop Kind MemberBindKind {
        get;
    }

    internal prop OrderIndex int32 {
        get;
    }

    internal prop Owner StructSymbol? {
        get;
    }

    internal prop Constructor ConstructorSymbol? {
        get;
    }

    internal prop Property PropertySymbol? {
        get;
    }

    internal prop Event EventSymbol? {
        get;
    }

    internal prop IsInferredRichAnonymousReturn bool {
        get;
    }

    /// Resolves the member's current body syntax under the active symbol overlay.
    internal func GetCurrentBodySyntax() StatementSyntax? -> switch Kind {
        case MemberBindKind.TopLevelFunction,
        MemberBindKind.StructMethod,
        MemberBindKind.StructStaticMethod,
        MemberBindKind.InterfaceMethod,
        MemberBindKind.InterfaceStaticMethod,
        MemberBindKind.InterfacePrivateMethod,
        MemberBindKind.InterfaceStaticPrivateMethod: Function
            .Declaration
            ?.Body
        case MemberBindKind.ExplicitConstructor: Constructor?.Declaration?.Body
        case MemberBindKind.Deinitializer: Owner?.Deinitializer?.Declaration?.Body
        case MemberBindKind.InterfacePropertyGetter,
        MemberBindKind.StructPropertyGetter,
        MemberBindKind.StructStaticPropertyGetter: Property?.GetterBodySyntax
        case MemberBindKind.InterfacePropertySetter,
        MemberBindKind.StructPropertySetter,
        MemberBindKind.StructStaticPropertySetter: Property?.SetterBodySyntax
        case MemberBindKind.InterfaceEventAdd,
        MemberBindKind.StructEventAdd,
        MemberBindKind.StructStaticEventAdd: Event?.AddBodySyntax
        case MemberBindKind.InterfaceEventRemove,
        MemberBindKind.StructEventRemove,
        MemberBindKind.StructStaticEventRemove: Event?.RemoveBodySyntax
        case MemberBindKind.StructEventRaise, MemberBindKind.StructStaticEventRaise: Event?.RaiseBodySyntax
        default: default(StatementSyntax?)
    }
}

/// Immutable whole-program diagnostic and metadata snapshot enabling O(dirty) body-only delta binds (#6426).
internal sealed class IncrementalDeltaSnapshot {
    internal init(
        descriptors Dictionary[FunctionSymbol, MemberBindDescriptor],
        bodyDiagnosticsByOrder ImmutableSortedDictionary[int32, ImmutableArray[Diagnostic]],
        fixedPhaseDiagnosticsByOrder ImmutableSortedDictionary[int32, ImmutableArray[Diagnostic]],
        topLevelDiagnostics ImmutableArray[Diagnostic],
        nativeDiagnostics ImmutableArray[Diagnostic],
        hasAnySuspendingFunction bool,
        suspensionDiagnostics ImmutableArray[Diagnostic],
        rendezvousDiagnostics ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
        managedRefBodyDiagnostics ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
        managedRefNonBodyDiagnostics ImmutableArray[Diagnostic],
        refStructBodyDiagnostics ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
        refStructNonBodyDiagnostics ImmutableArray[Diagnostic],
        compilerFeatureDeclDiagnostics ImmutableArray[Diagnostic],
        synthesisMembers ImmutableHashSet[FunctionSymbol],
        nonEmptyFailedCalls ImmutableDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]],
        hasNullableSpecializationDuplicates bool,
        hasRequiredConstructorPathCheck bool,
        callEffects CallEffectDependencySnapshot,
        receiverBodyDiagnostics ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]]
    ) {
        Descriptors = descriptors
        BodyDiagnosticsByOrder = bodyDiagnosticsByOrder
        FixedPhaseDiagnosticsByOrder = fixedPhaseDiagnosticsByOrder
        TopLevelDiagnostics = topLevelDiagnostics
        NativeDiagnostics = nativeDiagnostics
        HasAnySuspendingFunction = hasAnySuspendingFunction
        SuspensionDiagnostics = suspensionDiagnostics
        RendezvousDiagnostics = rendezvousDiagnostics
        ManagedRefBodyDiagnostics = managedRefBodyDiagnostics
        ManagedRefNonBodyDiagnostics = managedRefNonBodyDiagnostics
        RefStructBodyDiagnostics = refStructBodyDiagnostics
        RefStructNonBodyDiagnostics = refStructNonBodyDiagnostics
        CompilerFeatureDeclDiagnostics = compilerFeatureDeclDiagnostics
        SynthesisMembers = synthesisMembers
        NonEmptyFailedCalls = nonEmptyFailedCalls
        HasNullableSpecializationDuplicates = hasNullableSpecializationDuplicates
        HasRequiredConstructorPathCheck = hasRequiredConstructorPathCheck
        CallEffects = callEffects
        ReceiverBodyDiagnostics = receiverBodyDiagnostics
    }

    internal prop Descriptors Dictionary[FunctionSymbol, MemberBindDescriptor] {
        get;
    }

    internal prop BodyDiagnosticsByOrder ImmutableSortedDictionary[int32, ImmutableArray[Diagnostic]] {
        get;
    }

    internal prop FixedPhaseDiagnosticsByOrder ImmutableSortedDictionary[int32, ImmutableArray[Diagnostic]] {
        get;
    }

    internal prop TopLevelDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop NativeDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop HasAnySuspendingFunction bool {
        get;
    }

    internal prop SuspensionDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop RendezvousDiagnostics ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]] {
        get;
    }

    internal prop ManagedRefBodyDiagnostics ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]] {
        get;
    }

    internal prop ManagedRefNonBodyDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop RefStructBodyDiagnostics ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]] {
        get;
    }

    internal prop RefStructNonBodyDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop CompilerFeatureDeclDiagnostics ImmutableArray[Diagnostic] {
        get;
    }

    internal prop SynthesisMembers ImmutableHashSet[FunctionSymbol] {
        get;
    }

    internal prop NonEmptyFailedCalls ImmutableDictionary[FunctionSymbol, ImmutableArray[BoundErrorExpression]] {
        get;
    }

    internal prop HasNullableSpecializationDuplicates bool {
        get;
    }

    internal prop HasRequiredConstructorPathCheck bool {
        get;
    }

    internal prop CallEffects CallEffectDependencySnapshot {
        get;
    }

    /// The (cref:ReadonlyReceiverDiagnostics) warnings of each body that has one.
    internal prop ReceiverBodyDiagnostics ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]] {
        get;
    }

    /// Returns true if [`member`](paramref) contributed any body or whole-program diagnostic in this program.
    internal func MemberHasAnyDiagnostic(member FunctionSymbol) bool {
        if !Descriptors.TryGetValue(member, out var descriptor) {
            return true
        }
        return BodyDiagnosticsByOrder.ContainsKey(descriptor.OrderIndex) ||
            RendezvousDiagnostics.ContainsKey(member) ||
            ManagedRefBodyDiagnostics.ContainsKey(member) ||
            RefStructBodyDiagnostics.ContainsKey(member)
    }
}
