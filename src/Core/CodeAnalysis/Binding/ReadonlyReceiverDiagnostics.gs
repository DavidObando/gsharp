// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Compilation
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
    /// Reports the receiver warnings of a whole program.
    /// @param perBody Receives the warnings of each body that has one, for (cref:AnalyzeDelta).
    internal func Analyze(
        bodies IReadOnlyDictionary[FunctionSymbol, BoundBlockStatement],
        entry BoundBlockStatement,
        diagnostics ImmutableArray[Diagnostic].Builder,
        perBody Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]]? = nil
    ) {
        let analysis = ProgramAnalysis(bodies)
        let found = List[Diagnostic]()
        for (fn, body) in bodies {
            let bodyDiagnostics = analysis.Analyze(fn, body)
            if !bodyDiagnostics.IsEmpty {
                found.AddRange(bodyDiagnostics)
                if perBody != nil {
                    perBody[fn] = bodyDiagnostics
                }
            }
        }
        found.AddRange(analysis.Analyze(nil, entry))
        Publish(found, diagnostics)
    }

    /// Reports the same warnings as (cref:Analyze) after a body-only edit (#7446).
    /// A body reads other bodies only through their receiver effects.
    /// If no rebound body changes its effects, only the rebound bodies need a new walk.
    /// @returns The warnings of each body that has one.
    internal func AnalyzeDelta(
        previousBodies IReadOnlyDictionary[FunctionSymbol, BoundBlockStatement],
        bodies IReadOnlyDictionary[FunctionSymbol, BoundBlockStatement],
        rebound IEnumerable[KeyValuePair[FunctionSymbol, BoundBlockStatement]],
        entry BoundBlockStatement,
        previousPerBody ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]],
        diagnostics ImmutableArray[Diagnostic].Builder
    ) ImmutableDictionary[FunctionSymbol, ImmutableArray[Diagnostic]] {
        for (fn, body) in rebound {
            if !previousBodies.TryGetValue(fn, out var previous) || !HasSameEffects(fn, previous, body) {
                let perBody = Dictionary[FunctionSymbol, ImmutableArray[Diagnostic]](ReferenceEqualityComparer.Instance)
                Analyze(bodies, entry, diagnostics, perBody)
                return perBody.ToImmutableDictionary(ReferenceEqualityComparer.Instance)
            }
        }
        let analysis = ProgramAnalysis(bodies)
        let builder = previousPerBody.ToBuilder()
        for (fn, body) in rebound {
            let bodyDiagnostics = analysis.Analyze(fn, body)
            if bodyDiagnostics.IsEmpty {
                builder.Remove(fn)
            } else {
                builder[fn] = bodyDiagnostics
            }
        }
        let updated = builder.ToImmutable()
        let found = List[Diagnostic]()
        for (_, bodyDiagnostics) in updated {
            found.AddRange(bodyDiagnostics)
        }
        found.AddRange(analysis.Analyze(nil, entry))
        Publish(found, diagnostics)
        return updated
    }

    // Two bodies can report the same warning, for example through a shared field initializer.
    private func Publish(found List[Diagnostic], diagnostics ImmutableArray[Diagnostic].Builder) {
        diagnostics.AddRange(
            found
                .DistinctBy(diagnostic -> (diagnostic.Location, diagnostic.Message))
                .OrderBy(diagnostic -> diagnostic.Location.Text?.FileName, StringComparer.Ordinal)
                .ThenBy(diagnostic -> diagnostic.Location.Span.Start)
                .ThenBy(diagnostic -> diagnostic.Message, StringComparer.Ordinal)
        )
    }

    // These are all the facts that (cref:ReceiverEffects) reads from a body.
    private func HasSameEffects(fn FunctionSymbol, previous BoundBlockStatement, current BoundBlockStatement) bool {
        // (cref:ReceiverEffects) reads this fact also for a function without a receiver.
        if IteratorDetection.ContainsYield(previous) != IteratorDetection.ContainsYield(current) {
            return false
        }
        // No effect query or own-storage call reaches a method with a reference receiver.
        if fn.ThisParameter is not{} receiver || Binder.IsReferenceTypeForConstraint(receiver.Type) {
            return true
        }
        return HasSameSummary(receiver, false, previous, current) && HasSameSummary(receiver, true, previous, current)
    }

    private func HasSameSummary(
        receiver ParameterSymbol,
        onCopy bool,
        previous BoundBlockStatement,
        current BoundBlockStatement
    ) bool {
        let before = EffectWalker(receiver, onCopy)
        before.VisitStatement(previous.PreEmitAnalysisBody ?? previous)
        let after = EffectWalker(receiver, onCopy)
        after.VisitStatement(current.PreEmitAnalysisBody ?? current)
        return before.Writes == after.Writes &&
            before.Unknown == after.Unknown &&
            before
                .Callees
                .Select((f FunctionSymbol) -> f.OriginalDefinition ?? f)
                .SequenceEqual(after.Callees.Select((f FunctionSymbol) -> f.OriginalDefinition ?? f))
    }

    private class ProgramAnalysis(bodies IReadOnlyDictionary[FunctionSymbol, BoundBlockStatement]) {
        private let effects ReceiverEffects = ReceiverEffects(bodies, false)
        private let copyEffects ReceiverEffects = ReceiverEffects(bodies, true)
        // A bag is costly, and most bodies report nothing. A bag is replaced only after a report.
        private var bag DiagnosticBag = DiagnosticBag()
        private let locations HashSet[(TextLocation, string)] = HashSet[(TextLocation, string)]()

        internal func Analyze(fn FunctionSymbol?, body BoundBlockStatement) ImmutableArray[Diagnostic] {
            CompilationMeasurements.Count("bodies.receiver-analyses")
            CallWalker(effects, bag, locations, fn).VisitStatement(body.PreEmitAnalysisBody ?? body)
            if fn?.ThisParameter is {} receiver &&
                RefCapabilities.IsImplicitThisParameter(receiver) &&
                receiver.Type is StructSymbol{IsClass: false} {
                ClosureFinder(receiver, copyEffects, bag, locations).VisitStatement(body.PreEmitAnalysisBody ?? body)
            }
            if bag.Count == 0 {
                return ImmutableArray[Diagnostic].Empty
            }
            let reported = bag.ToImmutableArray()
            bag = DiagnosticBag()
            locations.Clear()
            return reported
        }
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

    private func CannotAssignReceiver(method MethodInfo) bool -> RefCapabilities.IsReadOnlyMethod(method) ||
        ByteStringTypes.IsImmutableReceiver(method.DeclaringType)

    // No member of a native slice assigns its own descriptor.
    private func CannotWriteImportedReceiver(method MethodInfo) bool -> CannotAssignReceiver(method) ||
        NativeSliceTypes.IsDefinition(method.DeclaringType, out _)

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

    // `onCopy` summarizes writes that a shallow copy of the receiver loses (issue #7344).
    private class ReceiverEffects(bodies IReadOnlyDictionary[FunctionSymbol, BoundBlockStatement], onCopy bool) {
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
                    summary = EffectWalker(receiver, onCopy)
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

    private open class EffectWalker(receiver ParameterSymbol, onCopy bool) : ReceiverWalker {
        internal var Writes bool
        internal var Unknown bool
        internal let Callees List[FunctionSymbol] = List[FunctionSymbol]()

        protected func IsOwnStorage(value BoundExpression?) bool {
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
                // A copy of the receiver shares each array with the original.
                case index is BoundIndexExpression when !onCopy && index.Target.Type is ArrayTypeSymbol:
                IsOwnStorage(index.Target)
                case address is BoundAddressOfExpression: IsOwnStorage(address.Operand)
                case reference is BoundManagedReferenceExpression: IsOwnStorage(reference.Location)
                case dereference is BoundDereferenceExpression: IsOwnStorage(dereference.Operand)
                default: false
            }
        }

        open override func VisitExpression(node BoundExpression?) {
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
                        Writes |= (!onCopy && original.Type is ArrayTypeSymbol && IsOwnStorage(original)) ||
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
                // A read stays legal in a closure, even if its getter writes.
                case call is BoundUserInstanceCallExpression when IsOwnStorage(call.Receiver) &&
                    !(onCopy && call.Syntax is IndexExpressionSyntax):
                Callees.Add(call.Method)
                case call is BoundImportedInstanceCallExpression when IsOwnStorage(call.Receiver):
                Unknown |= !CannotAssignReceiver(call.Method)
                case property is BoundPropertyAccessExpression when !onCopy &&
                    !property.Property.IsAutoProperty &&
                    property.Property.GetterSymbol is {} getter &&
                    IsOwnStorage(property.Receiver):
                Callees.Add(getter)
                case BoundClrPropertyAccessExpression{Member: PropertyInfo property, Receiver: var target} when
                property.GetMethod is {} getter && IsOwnStorage(target):
                Unknown |= !CannotAssignReceiver(getter)
                case indexer is BoundClrIndexExpression when indexer.Indexer.GetMethod is {} getter &&
                    IsOwnStorage(indexer.Target):
                Unknown |= !CannotAssignReceiver(getter)
                case address is BoundAddressOfExpression when !address.IsReadOnly:
                Unknown |= IsOwnStorage(address.Operand)
                case reference is BoundManagedReferenceExpression when !reference.IsReadOnly:
                Unknown |= IsOwnStorage(reference.Location)
                default: { }
            }
            Classified(node)
            base.VisitExpression(node)
        }

        /// Runs after one node's own receiver effect is recorded, before its children.
        protected open func Classified(node BoundExpression?) { }
    }

    // Issue #7344: a closure or method group over a struct method's `this` holds a copy, so its writes are lost.
    private class ClosureFinder(
        receiver ParameterSymbol,
        effects ReceiverEffects,
        diagnostics DiagnosticBag,
        locations HashSet[(TextLocation, string)]
    ) : BoundTreeWalker {
        override func VisitExpression(node BoundExpression?) {
            if node is BoundFunctionLiteralExpression literal {
                CopyWriteWalker(receiver, effects, diagnostics, locations).VisitStatement(literal.Body)
                return
            }
            // A method group boxes a copy of the receiver, also outside a closure.
            if node is BoundMethodGroupExpression group {
                CopyWriteWalker(receiver, effects, diagnostics, locations).ReportMethodGroup(group)
            }
            base.VisitExpression(node)
        }

        protected override func VisitLocalFunctionDeclaration(node BoundLocalFunctionDeclaration) {
            CopyWriteWalker(receiver, effects, diagnostics, locations).VisitStatement(node.Literal.Body)
        }

        protected override func VisitGoStatement(node BoundGoStatement) {
            CopyWriteWalker(receiver, effects, diagnostics, locations).VisitExpression(node.Expression)
        }
    }

    // Walks code that runs on a copy of the receiver and reports each certain write.
    private class CopyWriteWalker(
        receiver ParameterSymbol,
        effects ReceiverEffects,
        diagnostics DiagnosticBag,
        locations HashSet[(TextLocation, string)]
    ) : EffectWalker(receiver, true) {
        // A lowered setter call has no syntax, so the report goes to the nearest node that has one.
        private var enclosing SyntaxNode?

        override func VisitStatement(node BoundStatement) {
            let outer = enclosing
            enclosing = node.Syntax ?? outer
            base.VisitStatement(node)
            enclosing = outer
        }

        override func VisitExpression(node BoundExpression?) {
            if node is BoundFunctionLiteralExpression literal {
                VisitStatement(literal.Body)
                return
            }
            if node is BoundMethodGroupExpression group {
                ReportMethodGroup(group)
            }
            let outer = enclosing
            enclosing = node?.Syntax ?? outer
            base.VisitExpression(node)
            enclosing = outer
        }

        protected override func VisitLocalFunctionDeclaration(node BoundLocalFunctionDeclaration) {
            VisitStatement(node.Literal.Body)
        }

        /// Reports a delegate over a copy of the receiver whose method writes that copy.
        internal func ReportMethodGroup(group BoundMethodGroupExpression) {
            if group.Function is {} method &&
                IsOwnStorage(group.Receiver) &&
                effects.Get(method) == ReceiverEffect.Writes {
                Report(group.Syntax ?? enclosing)
            }
        }

        protected override func Classified(node BoundExpression?) {
            // A field or setter of an imported struct is a certain write. An imported method call is not.
            var writes = Writes || (Unknown && WritesImportedMember(node))
            for callee in Callees {
                writes = writes || effects.Get(callee) == ReceiverEffect.Writes
            }
            Writes = false
            Unknown = false
            Callees.Clear()
            if !writes {
                return
            }
            var syntax = node?.Syntax
            // A read stays legal. A call without syntax is a write only if it calls a setter.
            if syntax == nil &&
                (
                    node is not BoundUserInstanceCallExpression call ||
                        call.Method.Name.StartsWith("set_", StringComparison.Ordinal)
                ) {
                syntax = enclosing
            }
            Report(syntax)
        }

        private func WritesImportedMember(node BoundExpression?) bool -> switch node {
            case BoundClrPropertyAssignmentExpression{Member: FieldInfo}: true
            case BoundClrPropertyAssignmentExpression{Member: PropertyInfo property}:
            property.SetMethod is {} setter && !CannotWriteImportedReceiver(setter)
            case write is BoundClrIndexAssignmentExpression:
            write.Indexer.SetMethod is {} setter && !CannotWriteImportedReceiver(setter)
            default: false
        }

        private func Report(syntax SyntaxNode?) {
            if syntax != nil && syntax.Location.Text != nil && locations.Add((syntax.Location, "GS9012")) {
                diagnostics.ReportStructReceiverCopyWrite(syntax.Location)
            }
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
                    syntax is IndexAssignmentExpressionSyntax or
                    MemberIndexAssignmentExpressionSyntax or
                    CompoundIndexAssignmentExpressionSyntax
                diagnostics.ReportMutationOfLetReceiver(location, member, effect == ReceiverEffect.Writes, writesCopy)
            }
        }

        private func ImportedEffect(method MethodInfo) ReceiverEffect {
            if CannotWriteImportedReceiver(method) ||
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
