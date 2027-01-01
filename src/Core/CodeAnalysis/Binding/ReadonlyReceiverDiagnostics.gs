// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Diagnostics
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection

internal shared class ReadonlyReceiverDiagnostics {
    internal func Analyze(
        bodies IReadOnlyDictionary[FunctionSymbol, BoundBlockStatement],
        entry BoundBlockStatement,
        diagnostics ImmutableArray[Diagnostic].Builder
    ) {
        let bag = DiagnosticBag()
        let effects = ReceiverEffects(bodies)
        let locations = HashSet[(TextLocation, string)]()
        for (fn, body) in bodies {
            CallWalker(effects, bag, locations, fn).VisitStatement(body.PreEmitAnalysisBody ?? body)
        }
        CallWalker(effects, bag, locations, nil).VisitStatement(entry.PreEmitAnalysisBody ?? entry)
        diagnostics.AddRange(
            bag
                .ToImmutableArray()
                .OrderBy(diagnostic -> diagnostic.Location.Text?.FileName, StringComparer.Ordinal)
                .ThenBy(diagnostic -> diagnostic.Location.Span.Start)
                .ThenBy(diagnostic -> diagnostic.Message, StringComparer.Ordinal)
        )
    }

    private enum ReceiverEffect {
        None,
        Possible,
        Writes
    }

    private func ReceiverCannotChange(receiver BoundExpression) bool {
        let type = receiver.Type
        if DeclarationBinderHandleQueries.IsPrimitiveType(type) ||
            ConversionMetadataHelpers.IsEnumType(type) ||
            SideEffectSpiller.IsBoxedTypeParameterReceiver(receiver) {
            return true
        }
        return ConversionMetadataHelpers.IsCoreLibrarySymbol(type) &&
            MetadataTypeSymbolQueries.TryGetFullName(type, out var name) &&
            name is "System.Decimal" or
            "System.Half" or
            "System.Int128" or
            "System.UInt128" or
            "System.DateTime" or
            "System.DateTimeOffset" or
            "System.DateOnly" or
            "System.TimeOnly" or
            "System.TimeSpan" or
            "System.Guid" or
            "System.Index" or
            "System.Range" or
            "System.Text.Rune"
    }

    // These are warning exceptions, not evidence that an implementation leaves its receiver unchanged.
    private func IsExemptInterface(type Type) bool {
        let definition = if type.IsGenericType { type.GetGenericTypeDefinition() } else { type }
        return ClrTypeUtilities.AreSameDefinition(definition, typeof(IEquatable[_])) ||
            ClrTypeUtilities.AreSameDefinition(definition, typeof(IComparable[_])) ||
            ClrTypeUtilities.AreSameDefinition(definition, typeof(IComparable)) ||
            ClrTypeUtilities.AreSameDefinition(definition, typeof(IFormattable)) ||
            ClrTypeUtilities.AreSameDefinition(definition, typeof(ISpanFormattable)) ||
            ClrTypeUtilities.AreSameDefinition(definition, typeof(IConvertible))
    }

    private func IsObjectOverride(method MethodInfo) bool ->
    method.IsVirtual &&
        ClrSignatureMetadata.GetBaseSlotDefinition(method).DeclaringType is {} owner &&
        ClrTypeUtilities.AreSameDefinition(owner, typeof(object))

    private func ImplementsExemptClrSlot(method MethodInfo) bool {
        if !method.IsVirtual || method.DeclaringType is not{} owner {
            return false
        }
        if owner.IsInterface {
            return IsExemptInterface(owner)
        }
        if !owner.IsValueType {
            return false
        }
        for iface in ClrTypeUtilities.SafeGetInterfaces(owner) {
            if !IsExemptInterface(iface) {
                continue
            }
            if ExpressionBinder.TryFindExplicitMethodImplInterfaceTarget(owner, iface, method) != nil {
                return true
            }
            for slot in ClrTypeUtilities.SafeGetMethods(iface, BindingFlags.Public | BindingFlags.Instance) {
                if ExpressionBinder.IsImplicitClrInterfaceImplementation(iface, owner, method, slot) {
                    return true
                }
            }
        }
        return false
    }

    private func ImplementsExemptSourceSlot(method FunctionSymbol) bool {
        if method.ExternalOverriddenMethod is {} baseMethod && IsObjectOverride(baseMethod) {
            return true
        }
        if method.ReceiverType is not{} owner {
            return false
        }
        if owner is not StructSymbol structOwner {
            return MemberLookupHandleQueries.GetReflectionTypeOrNull(owner, allowSymbolicErasure: true) is {} iface &&
                iface.IsInterface &&
                IsExemptInterface(iface)
        }
        for iface in structOwner.ImplementedClrInterfaces {
            for slot in MemberLookup.EnumerateClrInterfaceSlots(iface, includeDefaultMethods: true) {
                if slot.Method.Name == method.Name &&
                    slot.Method.DeclaringType is {} contract &&
                    IsExemptInterface(contract) &&
                    DeclarationBinder.FindClrInterfaceMethodImplementation(structOwner, slot) is {} implementation &&
                    (implementation.OriginalDefinition ?? implementation) == (method.OriginalDefinition ?? method) {
                    return true
                }
            }
        }
        return false
    }

    private class ReceiverEffects(bodies IReadOnlyDictionary[FunctionSymbol, BoundBlockStatement]) {
        private let summaries Dictionary[FunctionSymbol, EffectWalker] = Dictionary[FunctionSymbol, EffectWalker]()

        internal func Get(method FunctionSymbol) ReceiverEffect {
            let pending = Stack[FunctionSymbol]()
            let visited = HashSet[FunctionSymbol]()
            var result = ReceiverEffect.None
            pending.Push(method)
            while pending.TryPop(out var next) {
                let definition = next.OriginalDefinition ?? next
                if !visited.Add(definition) {
                    continue
                }
                if next.IsAsyncOrSuspending ||
                    definition.IsAsyncOrSuspending ||
                    (
                        bodies.TryGetValue(definition, out var iteratorBody) &&
                            IteratorDetection.ContainsYield(iteratorBody)
                    ) {
                    // This call operates on a state-machine copy of the value receiver.
                    continue
                }
                if definition.IsOpen ||
                    definition.IsAbstract ||
                    !bodies.TryGetValue(definition, out var body) ||
                    definition.ThisParameter is not{} receiver {
                    result = ReceiverEffect.Possible
                    continue
                }
                if !summaries.TryGetValue(definition, out var summary) {
                    summary = EffectWalker(receiver)
                    summary.VisitStatement(body.PreEmitAnalysisBody ?? body)
                    summaries.Add(definition, summary)
                }
                if summary.Writes {
                    return ReceiverEffect.Writes
                }
                if summary.Unknown {
                    result = ReceiverEffect.Possible
                }
                for callee in summary.Callees {
                    pending.Push(callee)
                }
            }
            return result
        }
    }

    private open class ReceiverWalker : BoundTreeWalker {
        private let temporaries Dictionary[VariableSymbol, BoundExpression] = Dictionary[
            VariableSymbol,
            BoundExpression
        ]()

        protected override func VisitVariableDeclaration(node BoundVariableDeclaration) {
            if node.Initializer != nil &&
                (
                    node.Variable.Name.StartsWith("<", StringComparison.Ordinal) ||
                        node.Variable.Name.StartsWith("$", StringComparison.Ordinal)
                ) {
                temporaries[node.Variable] = node.Initializer
            }
            base.VisitVariableDeclaration(node)
        }

        protected func OriginalReceiver(expression BoundExpression) BoundExpression {
            var current = FollowTemporaries(expression)
            while PatternStorageBehind(current) is {} pattern {
                current = FollowTemporaries(pattern)
            }
            return current
        }

        // True when the write reaches a pattern variable through its address.
        protected func WritesPatternStorage(expression BoundExpression) bool ->
        PatternStorageBehind(FollowTemporaries(expression)) != nil

        private func FollowTemporaries(expression BoundExpression) BoundExpression {
            var current = expression
            while current is BoundVariableExpression variable &&
                temporaries.TryGetValue(variable.Variable, out var original) &&
                !object.ReferenceEquals(original, current) {
                current = original
            }
            return current
        }

        private func PatternStorageBehind(expression BoundExpression) BoundExpression? {
            if expression is BoundDereferenceExpression{Operand: BoundVariableExpression pointer} &&
                temporaries.TryGetValue(pointer.Variable, out var address) &&
                address is BoundAddressOfExpression{Operand: BoundVariableExpression storage} &&
                storage.Variable is LocalVariableSymbol{IsPatternBinding: true} {
                return storage
            }
            return nil
        }
    }

    private class EffectWalker(receiver ParameterSymbol) : ReceiverWalker {
        internal var Writes bool
        internal var Unknown bool
        internal let Callees List[FunctionSymbol] = List[FunctionSymbol]()

        private func IsOwnStorage(value BoundExpression?) bool {
            if value == nil || (value.Type is not ArrayTypeSymbol && Binder.IsReferenceTypeForConstraint(value.Type)) {
                return false
            }
            let original = OriginalReceiver(value)
            if ExpressionBinder.TryGetFixedBufferFieldAccess(original, out var buffer) {
                return IsOwnStorage(buffer)
            }
            return switch original {
                case variable is BoundVariableExpression: variable.Variable == receiver
                case field is BoundFieldAccessExpression: IsOwnStorage(field.Receiver)
                case BoundClrPropertyAccessExpression{Member: FieldInfo, Receiver: var owner}:
                IsOwnStorage(owner)
                case tuple is BoundTupleElementAccessExpression: IsOwnStorage(tuple.Receiver)
                case index is BoundIndexExpression when index.Target.Type is ArrayTypeSymbol: IsOwnStorage(index.Target)
                case address is BoundAddressOfExpression: IsOwnStorage(address.Operand)
                case reference is BoundManagedReferenceExpression: IsOwnStorage(reference.Location)
                case dereference is BoundDereferenceExpression: IsOwnStorage(dereference.Operand)
                default: false
            }
        }

        override func VisitExpression(node BoundExpression?) {
            switch node {
                case write is BoundAssignmentExpression: Writes |= write.Variable == receiver
                case write is BoundFieldAssignmentExpression: Writes |=
                write.Receiver == receiver || IsOwnStorage(write.ReceiverExpression)
                case write is BoundIndirectAssignmentExpression: Writes |= IsOwnStorage(write.Pointer)
                case write is BoundIndexAssignmentExpression: {
                    // Fixed arrays and buffers are inline storage. A slice is a separate object.
                    let target = write.TargetExpression ??
                        (if write.Target != nil { BoundVariableExpression(nil, write.Target) } else { nil })
                    if target != nil {
                        let original = OriginalReceiver(target)
                        Writes |= (original.Type is ArrayTypeSymbol && IsOwnStorage(original)) ||
                            (
                                ExpressionBinder.TryGetFixedBufferFieldAccess(original, out var buffer) &&
                                    IsOwnStorage(buffer)
                            )
                    }
                }
                case write is BoundPropertyAssignmentExpression when IsOwnStorage(write.Receiver): {
                    if write.Property.IsAutoProperty {
                        Writes = true
                    } else if write.Property.SetterSymbol is {} setter {
                        Callees.Add(setter)
                    } else {
                        Unknown = true
                    }
                }
                case write is BoundClrPropertyAssignmentExpression when IsOwnStorage(write.Receiver): Unknown = true
                case write is BoundClrIndexAssignmentExpression when IsOwnStorage(write.TargetExpression) ||
                    write.Target == receiver: Unknown = true
                case change is BoundEventSubscriptionExpression when IsOwnStorage(change.Receiver):
                if change.Event.IsFieldLike {
                    Writes = true
                } else if (
                    if change.IsAdd { change.Event.AddMethodSymbol } else { change.Event.RemoveMethodSymbol }
                ) is {} accessor {
                    Callees.Add(accessor)
                } else {
                    Unknown = true
                }
                case change is BoundClrEventSubscriptionExpression when IsOwnStorage(change.Receiver): Unknown = true
                case call is BoundUserInstanceCallExpression when IsOwnStorage(call.Receiver): Callees.Add(call.Method)
                case call is BoundImportedInstanceCallExpression when IsOwnStorage(call.Receiver):
                Unknown |= !RefCapabilities.IsReadOnlyMethod(call.Method)
                case property is BoundPropertyAccessExpression when !property.Property.IsAutoProperty &&
                    property.Property.GetterSymbol is {} getter &&
                    IsOwnStorage(property.Receiver):
                Callees.Add(getter)
                case BoundClrPropertyAccessExpression{Member: PropertyInfo property, Receiver: var target} when
                property.GetMethod is {} getter && IsOwnStorage(target):
                Unknown |= !RefCapabilities.IsReadOnlyMethod(getter)
                case indexer is BoundClrIndexExpression when indexer.Indexer.GetMethod is {} getter &&
                    IsOwnStorage(indexer.Target):
                Unknown |= !RefCapabilities.IsReadOnlyMethod(getter)
                case address is BoundAddressOfExpression when !address.IsReadOnly:
                Unknown |= IsOwnStorage(address.Operand)
                case reference is BoundManagedReferenceExpression when !reference.IsReadOnly:
                Unknown |= IsOwnStorage(reference.Location)
                default: { }
            }
            base.VisitExpression(node)
        }
    }

    private class CallWalker(
        effects ReceiverEffects,
        diagnostics DiagnosticBag,
        locations HashSet[(TextLocation, string)],
        containingFunction FunctionSymbol?
    ) : ReceiverWalker {
        private func Report(
            syntax SyntaxNode?,
            receiver BoundExpression?,
            member string,
            getEffect() -> ReceiverEffect
        ) {
            if syntax == nil || receiver == nil {
                return
            }
            let original = OriginalReceiver(receiver)
            if RefCapabilities.ClassifyMemberReceiver(original, containingFunction) != MemberReceiverStorage.Let ||
                ReceiverCannotChange(original) ||
                (!object.ReferenceEquals(original, receiver) && ReceiverCannotChange(receiver)) {
                return
            }
            var effect = ReceiverEffect.Possible
            try {
                effect = getEffect()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                // Incomplete metadata cannot prove a call is exempt.
            }
            let location = syntax.Location
            if effect != ReceiverEffect.None && location.Text != nil && locations.Add((location, member)) {
                // An indexed write through a temporary value cannot reach the 'let' storage.
                let writesCopy = !object.ReferenceEquals(original, receiver) &&
                    !WritesPatternStorage(receiver) &&
                    syntax is IndexAssignmentExpressionSyntax or
                    MemberIndexAssignmentExpressionSyntax or
                    CompoundIndexAssignmentExpressionSyntax
                diagnostics.ReportMutationOfLetReceiver(location, member, effect == ReceiverEffect.Writes, writesCopy)
            }
        }

        private func ImportedEffect(method MethodInfo) ReceiverEffect {
            // No member of a native slice assigns its own descriptor.
            if RefCapabilities.IsReadOnlyMethod(method) ||
                NativeSliceTypes.IsDefinition(method.DeclaringType, out _) ||
                (method.IsSpecialName && method.Name.StartsWith("get_", StringComparison.Ordinal)) ||
                (
                    method.Name == "GetType" &&
                        method.DeclaringType is {} owner &&
                        ClrTypeUtilities.AreSameDefinition(owner, typeof(object))
                ) ||
                IsObjectOverride(method) ||
                ImplementsExemptClrSlot(method) {
                return ReceiverEffect.None
            }
            return ReceiverEffect.Possible
        }

        override func VisitExpression(node BoundExpression?) {
            switch node {
                case literal is BoundFunctionLiteralExpression:
                // The default walker visits the literal's creation site, not its body.
                CallWalker(effects, diagnostics, locations, literal.Function).VisitStatement(literal.Body)
                case call is BoundUserInstanceCallExpression when call.Syntax is IndexExpressionSyntax:
                Report(
                    call.Syntax,
                    call.Receiver,
                    call.Method.Name,
                    () ->
                    if effects.Get(call.Method) == ReceiverEffect.Writes {
                        ReceiverEffect.Writes
                    } else {
                        ReceiverEffect.None
                    }
                )
                case call is BoundUserInstanceCallExpression when call.Syntax is CallExpressionSyntax or
                    IndexAssignmentExpressionSyntax or
                    MemberIndexAssignmentExpressionSyntax or
                    CompoundIndexAssignmentExpressionSyntax:
                Report(
                    call.Syntax,
                    call.Receiver,
                    call.Method.Name,
                    () -> if ImplementsExemptSourceSlot(call.Method) ||
                        (
                            call.Method.Declaration == nil &&
                                call.Method.ReceiverType is StructSymbol{IsData: true} &&
                                call.Method.Name is "ToString" or
                                "Equals" or
                                "GetHashCode"
                        ) {
                        ReceiverEffect.None
                    } else {
                        effects.Get(call.Method)
                    }
                )
                case call is BoundImportedInstanceCallExpression when call.Syntax is CallExpressionSyntax:
                Report(call.Syntax, call.Receiver, call.Method.Name, () -> ImportedEffect(call.Method))
                case property is BoundPropertyAccessExpression when !property.Property.IsAutoProperty &&
                    property.Property.GetterSymbol is {} getter &&
                    property.Syntax is AccessorExpressionSyntax:
                Report(property.Syntax, property.Receiver, property.Property.Name, () -> effects.Get(getter))
                case write is BoundPropertyAssignmentExpression when write.Property.SetterSymbol is {} setter:
                Report(write.Syntax, write.Receiver, write.Property.Name, () -> effects.Get(setter))
                case BoundClrPropertyAssignmentExpression{Member: PropertyInfo property} write when
                property.SetMethod is {} setter:
                Report(write.Syntax, write.Receiver, property.Name, () -> ImportedEffect(setter))
                case write is BoundClrIndexAssignmentExpression when write.Indexer.SetMethod is {} setter &&
                    write.Syntax is IndexAssignmentExpressionSyntax or
                    MemberIndexAssignmentExpressionSyntax or
                    CompoundIndexAssignmentExpressionSyntax:
                Report(
                    write.Syntax,
                    write.TargetExpression ??
                        (if write.Target != nil { BoundVariableExpression(nil, write.Target) } else { nil }),
                    "this[]",
                    () -> ImportedEffect(setter)
                )
                default: { }
            }
            base.VisitExpression(node)
        }
    }
}
