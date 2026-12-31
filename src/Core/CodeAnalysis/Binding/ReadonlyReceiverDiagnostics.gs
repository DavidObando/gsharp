// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Diagnostics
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
        for body in bodies.Values {
            CallWalker(effects, bag, locations).VisitStatement(body.PreEmitAnalysisBody ?? body)
        }
        CallWalker(effects, bag, locations).VisitStatement(entry.PreEmitAnalysisBody ?? entry)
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
            var current = expression
            while current is BoundVariableExpression variable &&
                temporaries.TryGetValue(variable.Variable, out var original) &&
                !object.ReferenceEquals(original, current) {
                current = original
            }
            return current
        }
    }

    private class EffectWalker(receiver ParameterSymbol) : ReceiverWalker {
        internal var Writes bool
        internal var Unknown bool
        internal let Callees List[FunctionSymbol] = List[FunctionSymbol]()

        private func IsOwnStorage(value BoundExpression?) bool {
            if value == nil || Binder.IsReferenceTypeForConstraint(value.Type) {
                return false
            }
            return switch OriginalReceiver(value) {
                case variable is BoundVariableExpression: variable.Variable == receiver
                case field is BoundFieldAccessExpression: IsOwnStorage(field.Receiver)
                case BoundClrPropertyAccessExpression{Member: FieldInfo, Receiver: var owner}:
                IsOwnStorage(owner)
                case tuple is BoundTupleElementAccessExpression: IsOwnStorage(tuple.Receiver)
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
        locations HashSet[(TextLocation, string)]
    ) : ReceiverWalker {
        private func Report(
            syntax SyntaxNode?,
            receiver BoundExpression?,
            member string,
            getEffect() -> ReceiverEffect
        ) {
            if syntax == nil ||
                receiver == nil ||
                RefCapabilities.ClassifyMemberReceiver(OriginalReceiver(receiver)) != MemberReceiverStorage.Let {
                return
            }
            let effect = getEffect()
            let location = syntax.Location
            if effect != ReceiverEffect.None && location.Text != nil && locations.Add((location, member)) {
                diagnostics.ReportMutationOfLetReceiver(location, member, effect == ReceiverEffect.Writes)
            }
        }

        private func ImportedEffect(method MethodInfo) ReceiverEffect {
            if RefCapabilities.IsReadOnlyMethod(method) ||
                (method.IsSpecialName && method.Name.StartsWith("get_", StringComparison.Ordinal)) {
                return ReceiverEffect.None
            }
            if method.IsVirtual && (method.Attributes & MethodAttributes.NewSlot) == MethodAttributes.ReuseSlot {
                let parameters = method.GetParameters()
                if ((method.Name is "ToString" or "GetHashCode") && parameters.Length == 0) ||
                    (
                        method.Name == "Equals" &&
                            parameters.Length == 1 &&
                            ClrTypeUtilities.AreSame(parameters[0].ParameterType, typeof(object))
                    ) {
                    return ReceiverEffect.None
                }
            }
            return ReceiverEffect.Possible
        }

        override func VisitExpression(node BoundExpression?) {
            switch node {
                case literal is BoundFunctionLiteralExpression:
                // The default walker visits the literal's creation site, not its body.
                CallWalker(effects, diagnostics, locations).VisitStatement(literal.Body)
                case call is BoundUserInstanceCallExpression when call.Syntax is CallExpressionSyntax or
                    IndexAssignmentExpressionSyntax or
                    MemberIndexAssignmentExpressionSyntax or
                    CompoundIndexAssignmentExpressionSyntax:
                Report(call.Syntax, call.Receiver, call.Method.Name, () -> effects.Get(call.Method))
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
