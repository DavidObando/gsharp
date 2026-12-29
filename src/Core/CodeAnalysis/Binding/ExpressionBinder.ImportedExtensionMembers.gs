// <copyright file="ExpressionBinder.ImportedExtensionMembers.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Threading
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text

/// Binds imported C# 14/15 extension properties, extension indexers, and static extension members (#6335).
internal partial class ExpressionBinder {
    private enum ExtensionMemberResolutionKind {
        NoneFound,
        NoneApplicable,
        Resolved,
        Ambiguous
    }

    private data struct ResolvedExtensionProperty(
        Property ImportedExtensionProperty,
        ClosedGetter MethodInfo?,
        ClosedSetter MethodInfo?,
        SymbolicTypeArgs ImmutableArray[TypeSymbol?]
    ) { }

    private data struct ResolvedExtensionIndexer(
        Indexer ImportedExtensionIndexer,
        ClosedGetter MethodInfo?,
        ClosedSetter MethodInfo?,
        SymbolicTypeArgs ImmutableArray[TypeSymbol?],
        IsExpanded bool = false
    ) { }

    /// Attempts to bind an instance read of an imported C# 14/15 extension property (#6335).
    /// Runs after receiver own-member lookup fails so instance members always keep precedence.
    private func TryBindImportedExtensionPropertyRead(
        receiver BoundExpression,
        name NameExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let propertyName = name.IdentifierToken.ValueText
        let outcome = TryResolveImportedExtensionProperty(receiver, propertyName, out var resolved, out var ambiguous)
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                name.IdentifierToken.Location,
                propertyName,
                ambiguous.Length,
                ambiguous.Select(FormatExtensionPropertySignature)
            )
            result = BoundErrorExpression(name)
            return true
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return false
        }
        let closedGetter = resolved.ClosedGetter
        if closedGetter == nil {
            // Write-only extension property: match normal CLR write-only property read (GS0158).
            return false
        }
        let accessSyntax SyntaxNode = name.Parent as AccessorExpressionSyntax ?? cast[SyntaxNode](name)
        result = BuildExtensionPropertyGetterCall(
            receiver,
            resolved.Property,
            closedGetter,
            resolved.SymbolicTypeArgs,
            name.IdentifierToken.Location,
            accessSyntax
        )
        return true
    }

    /// Returns true when [`receiverType`](paramref) has an applicable imported extension property for [`propertyName`](paramref).
    /// Used for nilable-receiver diagnostic hints (ADR-0186, #6335).
    private func HasApplicableImportedExtensionProperty(
        receiver BoundExpression,
        propertyName string,
        requireWrite bool = false,
        requireRead bool = false
    ) bool {
        let outcome = TryResolveImportedExtensionProperty(receiver, propertyName, out var resolved, out _)
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return false
        }
        if requireWrite && resolved.ClosedSetter == nil {
            return false
        }
        if requireRead && resolved.ClosedGetter == nil {
            return false
        }
        return true
    }

    /// Attempts to bind a simple assignment (`recv.Prop = val`) to an imported C# 14/15 extension property (#6335).
    private func TryBindImportedExtensionPropertyAssignment(
        receiver BoundExpression,
        memberToken SyntaxToken,
        equalsLocation TextLocation,
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let checkedReceiver = PlatformCoercion.InsertCheck(
            receiver,
            receiver.Syntax?.Location ?? memberToken.Location,
            "a member-access receiver"
        )
        let propertyName = memberToken.ValueText
        let outcome = TryResolveImportedExtensionProperty(
            checkedReceiver,
            propertyName,
            out var resolved,
            out var ambiguous
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                memberToken.Location,
                propertyName,
                ambiguous.Length,
                ambiguous.Select(FormatExtensionPropertySignature)
            )
            result = BoundErrorExpression(nil)
            return true
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return false
        }
        let closedSetter = resolved.ClosedSetter
        if closedSetter == nil {
            // Check if the getter returns a writable ref; otherwise report GS0127 like normal read-only properties.
            if resolved.ClosedGetter is {} refGetter &&
                refGetter.ReturnType.IsByRef &&
                RefCapabilities.GetReturnRefKind(refGetter) == RefKind.Ref {
                let getterExpr = BuildExtensionPropertyGetterCall(
                    checkedReceiver,
                    resolved.Property,
                    refGetter,
                    resolved.SymbolicTypeArgs,
                    equalsLocation,
                    syntax: nil,
                    autoDereference: false
                )
                if getterExpr is BoundErrorExpression {
                    result = getterExpr
                    return true
                }
                let pointeeType = if getterExpr.Type is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    TypeSymbol.Error
                }
                let boundVal = BindExtensionAssignedValue(valueSyntax, boundValueOverride, pointeeType, equalsLocation)
                if boundVal is BoundErrorExpression {
                    result = boundVal
                    return true
                }
                result = BoundIndirectAssignmentExpression(nil, getterExpr, boundVal)
                return true
            }
            Diagnostics.ReportCannotAssign(equalsLocation, propertyName)
            result = BoundErrorExpression(nil)
            return true
        }
        let valueType = GetExtensionSetterValueTypeSymbol(checkedReceiver.Type, closedSetter, resolved.SymbolicTypeArgs)
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        if !TryPrepareExtensionReceiverForCall(
            checkedReceiver,
            closedSetter,
            resolved.SymbolicTypeArgs,
            propertyName,
            equalsLocation,
            statements,
            captureForOrdering: true,
            out var preparedReceiver,
            out var receiverRefKind
        ) {
            result = BoundErrorExpression(nil)
            return true
        }
        let boundValue = BindExtensionAssignedValue(valueSyntax, boundValueOverride, valueType, equalsLocation)
        if boundValue is BoundErrorExpression {
            KeepCapturedOperands(boundValue, statements)
            result = boundValue
            return true
        }
        if (
            (
                receiverRefKind == RefKind.Ref &&
                    (preparedReceiver is BoundAddressOfExpression || preparedReceiver.Type is ByRefTypeSymbol)
            ) ||
                (
                    RefCapabilities.IsReadOnlyParameterKind(receiverRefKind) &&
                        preparedReceiver is BoundVariableExpression &&
                        preparedReceiver.Type is ByRefTypeSymbol
                )
        ) &&
            HasExtensionSuspension(boundValue) {
            Diagnostics.ReportManagedReference(
                equalsLocation,
                "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
            )
            result = BoundErrorExpression(nil)
            return true
        }
        result = BuildExtensionPropertySetterBlock(
            resolved.Property,
            closedSetter,
            resolved.SymbolicTypeArgs,
            checkedReceiver.Type,
            preparedReceiver,
            receiverRefKind,
            boundValue,
            valueType,
            statements
        )
        return true
    }

    /// Attempts to bind a compound assignment (`recv.Prop op= rhs`, `recv.Prop++`) on an imported extension property (#6335).
    private func TryBindImportedExtensionPropertyCompoundAssignment(
        receiver BoundExpression,
        memberNameSyntax NameExpressionSyntax,
        syntax EventSubscriptionExpressionSyntax,
        baseOpSyntaxKind SyntaxKind
    ) BoundExpression? {
        let checkedReceiver = PlatformCoercion.InsertCheck(
            receiver,
            receiver.Syntax?.Location ?? memberNameSyntax.Location,
            "a member-access receiver"
        )
        let propertyName = memberNameSyntax.IdentifierToken.ValueText
        let outcome = TryResolveImportedExtensionProperty(
            checkedReceiver,
            propertyName,
            out var resolved,
            out var ambiguous
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                memberNameSyntax.IdentifierToken.Location,
                propertyName,
                ambiguous.Length,
                ambiguous.Select(FormatExtensionPropertySignature)
            )
            return BoundErrorExpression(syntax)
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return nil
        }
        let closedGetter = resolved.ClosedGetter
        let closedSetter = resolved.ClosedSetter
        if closedGetter == nil {
            Diagnostics.ReportCannotAssign(syntax.OperatorToken.Location, propertyName)
            return BoundErrorExpression(syntax)
        }
        // Writable ref-returning extension properties support compound assignment without a setter (#6335).
        if closedSetter == nil {
            if closedGetter.ReturnType.IsByRef && RefCapabilities.GetReturnRefKind(closedGetter) == RefKind.Ref {
                let refStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                if !TryPrepareExtensionReceiverForCall(
                    checkedReceiver,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    propertyName,
                    syntax.OperatorToken.Location,
                    refStatements,
                    captureForOrdering: false,
                    out var refRecv,
                    out var refRecvKind
                ) {
                    return BoundErrorExpression(syntax)
                }
                let refGetterCall = BuildDirectExtensionCall(
                    resolved.Property.HolderType,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    ImmutableArray.Create(refRecv),
                    ImmutableArray.Create(refRecvKind),
                    checkedReceiver.Type,
                    syntax: memberNameSyntax,
                    autoDereference: false,
                    associatedProperty: resolved.Property
                )
                return BindRefReturningExtensionCompoundAssignment(
                    syntax,
                    refGetterCall,
                    baseOpSyntaxKind,
                    syntax.Value,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    syntax.IsIncrementDecrement,
                    refStatements
                )
            }
            // Allow getter-only reference-type extension properties with user-defined in-place compound operators (#6335).
            let getterType = GetExtensionGetterReturnTypeSymbol(
                checkedReceiver.Type,
                closedGetter,
                resolved.SymbolicTypeArgs
            )
            if CanHaveInPlaceReferenceCompoundOperator(getterType, syntax.OperatorToken.Kind) {
                let roStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                if !TryPrepareExtensionReceiverForCall(
                    checkedReceiver,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    propertyName,
                    syntax.OperatorToken.Location,
                    roStatements,
                    captureForOrdering: false,
                    out var roRecv,
                    out var roRecvKind
                ) {
                    return BoundErrorExpression(syntax)
                }
                let roRead = BuildDirectExtensionCall(
                    resolved.Property.HolderType,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    ImmutableArray.Create(roRecv),
                    ImmutableArray.Create(roRecvKind),
                    checkedReceiver.Type,
                    syntax: nil,
                    autoDereference: true,
                    associatedProperty: resolved.Property
                )
                ApplySubExpressionNarrowingEffects(memberNameSyntax, roRead)
                let roRhs = BindExpression(syntax.Value)
                if roRhs is BoundErrorExpression || roRhs.Type == TypeSymbol.Error {
                    let _ = ReportUnresolvedTargetlessValues(roRhs)
                    return BoundErrorExpression(syntax)
                }
                if TryBindExtensionUserCompoundOperator(
                    syntax,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    syntax.IsIncrementDecrement,
                    syntax.Value,
                    roRead,
                    roRhs,
                    roStatements,
                    writeBack: nil
                ) is {} roUserCompound {
                    return roUserCompound
                }
            }
            Diagnostics.ReportCannotAssign(syntax.OperatorToken.Location, propertyName)
            return BoundErrorExpression(syntax)
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        if !TryPrepareExtensionReceiverForCall(
            checkedReceiver,
            closedSetter,
            resolved.SymbolicTypeArgs,
            propertyName,
            syntax.OperatorToken.Location,
            statements,
            captureForOrdering: true,
            out var sharedReceiver,
            out var setterReceiverRefKind
        ) {
            return BoundErrorExpression(syntax)
        }
        let getterReceiver = AdaptPreparedReceiverForAccessor(
            sharedReceiver,
            setterReceiverRefKind,
            closedGetter,
            out var getterReceiverRefKind
        )
        var leftRead = BuildDirectExtensionCall(
            resolved.Property.HolderType,
            closedGetter,
            resolved.SymbolicTypeArgs,
            ImmutableArray.Create(getterReceiver),
            ImmutableArray.Create(getterReceiverRefKind),
            checkedReceiver.Type,
            syntax: nil,
            autoDereference: true,
            associatedProperty: resolved.Property
        )
        ApplySubExpressionNarrowingEffects(memberNameSyntax, leftRead)
        let boundRhs = BindExpression(syntax.Value)
        if boundRhs is BoundErrorExpression || boundRhs.Type == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(boundRhs)
            return BoundErrorExpression(syntax)
        }
        let hasBorrowedPropReceiver = (
            setterReceiverRefKind == RefKind.Ref &&
                (sharedReceiver is BoundAddressOfExpression || sharedReceiver.Type is ByRefTypeSymbol)
        ) ||
            (
                RefCapabilities.IsReadOnlyParameterKind(setterReceiverRefKind) &&
                    sharedReceiver is BoundVariableExpression &&
                    sharedReceiver.Type is ByRefTypeSymbol
            )
        if hasBorrowedPropReceiver && HasExtensionSuspension(boundRhs) {
            Diagnostics.ReportManagedReference(
                syntax.OperatorToken.Location,
                "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
            )
            return BoundErrorExpression(syntax)
        }
        let valueType = GetExtensionSetterValueTypeSymbol(checkedReceiver.Type, closedSetter, resolved.SymbolicTypeArgs)
        let capturedSharedReceiver BoundExpression = sharedReceiver
        let EmitPropSetter = func(valExpr BoundExpression) BoundExpression {
            let convertedVal = conversions.BindConversion(syntax.Value.Location, valExpr, valueType)
            let resultLocal = DeclareExtensionTemp("extPropVal", valueType, convertedVal, statements)
            let resultRead = BoundVariableExpression(nil, resultLocal)
            let setterCall = BuildDirectExtensionCall(
                resolved.Property.HolderType,
                closedSetter,
                resolved.SymbolicTypeArgs,
                ImmutableArray.Create[BoundExpression](capturedSharedReceiver, resultRead),
                ImmutableArray.Create(setterReceiverRefKind, RefKind.None),
                checkedReceiver.Type,
                syntax: nil,
                autoDereference: false,
                associatedProperty: resolved.Property
            )
            statements.Add(BoundExpressionStatement(syntax, setterCall))
            return resultRead
        }
        if TryBindExtensionUserCompoundOperator(
            syntax,
            syntax.OperatorToken,
            syntax.ReturnsPreviousValue,
            syntax.IsIncrementDecrement,
            syntax.Value,
            leftRead,
            boundRhs,
            statements,
            EmitPropSetter
        ) is {} userCompoundProp {
            return userCompoundProp
        }
        let previousValue = CapturePostfixCompoundValue(
            syntax.ReturnsPreviousValue,
            syntax,
            &leftRead,
            out var previousDeclaration
        )
        if previousDeclaration != nil {
            statements.Add(previousDeclaration)
        }
        let binary BoundExpression? = TryBindCompoundBinaryOperation(
            baseOpSyntaxKind,
            leftRead,
            boundRhs,
            syntax.Value.Location
        )
        if binary is not{} resolvedBinary {
            Diagnostics.ReportUndefinedBinaryOperator(
                syntax.OperatorToken.Location,
                syntax.OperatorToken.Text,
                leftRead.Type,
                boundRhs.Type
            )
            let failed = BoundErrorExpression.WithFailedOperands(previousDeclaration?.Initializer ?? leftRead, boundRhs)
            KeepCapturedOperands(failed, statements)
            return failed
        }
        let resultRead = EmitPropSetter(resolvedBinary)
        let tail BoundExpression = previousValue ?? resultRead
        return BoundBlockExpression(syntax, statements.ToImmutable(), tail)
    }

    /// Attempts to bind a single- or multi-index read (`recv[i]`, `recv[i, j]`) via C# 15 extension indexers (#6335).
    private func TryBindImportedExtensionIndexerRead(
        target BoundExpression,
        indexLocations ImmutableArray[TextLocation],
        boundIndices ImmutableArray[BoundExpression],
        targetLocation TextLocation,
        @NotNullWhen(true) out result BoundExpression?,
        out reported bool,
        capturedReceiverAddress BoundExpression? = nil
    ) bool {
        result = nil
        reported = false
        let checkedTarget = PlatformCoercion.InsertCheck(target, targetLocation, "an indexer receiver")
        let outcome = TryResolveImportedExtensionIndexer(
            checkedTarget,
            boundIndices,
            out var resolved,
            out var resolvedArgs
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverloadResolution(targetLocation, "this[]")
            result = FailedMultiIndexError(checkedTarget, boundIndices)
            reported = true
            return true
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return false
        }
        let closedGetter = resolved.ClosedGetter
        if closedGetter == nil {
            Diagnostics.ReportTypeNotIndexable(targetLocation, checkedTarget.Type)
            result = FailedMultiIndexError(checkedTarget, boundIndices)
            reported = true
            return true
        }
        let getterParams = closedGetter.GetParameters()
        let getterRecvKind = if getterParams.Length > 0 {
            RefCapabilities.GetParameterRefKind(getterParams[0])
        } else {
            RefKind.None
        }
        // Use the captured live address only when the selected getter takes its receiver by `ref`/`in`;
        // by-value getters keep reading the snapshot `checkedTarget` (#6335).
        let effectiveReceiver = if (
            getterRecvKind == RefKind.Ref || RefCapabilities.IsReadOnlyParameterKind(getterRecvKind)
        ) &&
            capturedReceiverAddress != nil {
            capturedReceiverAddress
        } else {
            checkedTarget
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        if !TryPrepareExtensionReceiverForCall(
            effectiveReceiver,
            closedGetter,
            resolved.SymbolicTypeArgs,
            "this[]",
            targetLocation,
            statements,
            captureForOrdering: false,
            out var preparedReceiver,
            out var receiverRefKind
        ) {
            result = FailedMultiIndexError(checkedTarget, boundIndices)
            reported = true
            return true
        }
        let convertedIndices = BindExtensionIndexerArguments(
            checkedTarget.Type,
            closedGetter,
            resolved.SymbolicTypeArgs,
            resolvedArgs,
            indexLocations,
            targetLocation,
            indexCount: resolved.Indexer.IndexParameterCount,
            isExpanded: resolved.IsExpanded,
            out var indexRefKinds,
            receiverSyntax: target.Syntax as ExpressionSyntax
        )
        let callArgs = ImmutableArray.CreateBuilder[BoundExpression](1 + convertedIndices.Length)
        callArgs.Add(preparedReceiver)
        callArgs.AddRange(convertedIndices)
        let callRefKinds = ImmutableArray.CreateBuilder[RefKind](1 + indexRefKinds.Length)
        callRefKinds.Add(receiverRefKind)
        callRefKinds.AddRange(indexRefKinds)
        let getterCall = BuildDirectExtensionCall(
            resolved.Indexer.HolderType,
            closedGetter,
            resolved.SymbolicTypeArgs,
            callArgs.MoveToImmutable(),
            callRefKinds.MoveToImmutable(),
            checkedTarget.Type,
            syntax: nil,
            autoDereference: true,
            associatedIndexer: resolved.Indexer
        )
        result = if statements.Count == 0 {
            getterCall
        } else {
            BoundBlockExpression(nil, statements.ToImmutable(), getterCall)
        }
        return true
    }

    /// Attempts to bind a single- or multi-index write (`recv[i] = v`, `recv[i, j] = v`) via C# 15 extension indexers (#6335).
    private func TryBindImportedExtensionIndexerWrite(
        target BoundExpression,
        indexLocations ImmutableArray[TextLocation],
        boundIndices ImmutableArray[BoundExpression],
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        diagnosticLocation TextLocation,
        isReadOnlyReceiver bool,
        capturedReceiverAddress BoundExpression?,
        @NotNullWhen(true) out result BoundExpression?,
        out reported bool
    ) bool {
        result = nil
        reported = false
        let checkedTarget = PlatformCoercion.InsertCheck(target, diagnosticLocation, "an indexer receiver")
        let outcome = TryResolveImportedExtensionIndexer(
            checkedTarget,
            boundIndices,
            out var resolved,
            out var resolvedArgs
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverloadResolution(diagnosticLocation, "this[]")
            result = FailedMultiIndexError(checkedTarget, boundIndices)
            reported = true
            return true
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return false
        }
        let closedSetter = resolved.ClosedSetter
        if closedSetter == nil {
            // Support writable ref-returning extension indexer getters like Span<T>.this[].
            if resolved.ClosedGetter is {} refGetter && refGetter.ReturnType.IsByRef {
                if RefCapabilities.GetReturnRefKind(refGetter) != RefKind.Ref {
                    Diagnostics.ReportCannotAssignReadOnlySpanElement(diagnosticLocation, checkedTarget.Type)
                    result = BoundErrorExpression(nil)
                    reported = true
                    return true
                }
                let refGetterParams = refGetter.GetParameters()
                let refGetterRecvKind = if refGetterParams.Length > 0 {
                    RefCapabilities.GetParameterRefKind(refGetterParams[0])
                } else {
                    RefKind.None
                }
                if refGetterRecvKind == RefKind.Ref && isReadOnlyReceiver {
                    Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
                    result = BoundErrorExpression(nil)
                    reported = true
                    return true
                }
                let effectiveRefReceiver = if (
                    refGetterRecvKind == RefKind.Ref || RefCapabilities.IsReadOnlyParameterKind(refGetterRecvKind)
                ) &&
                    capturedReceiverAddress != nil {
                    capturedReceiverAddress
                } else {
                    checkedTarget
                }
                let refStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                if !TryPrepareExtensionReceiverForCall(
                    effectiveRefReceiver,
                    refGetter,
                    resolved.SymbolicTypeArgs,
                    "this[]",
                    diagnosticLocation,
                    refStatements,
                    captureForOrdering: false,
                    out var refRecv,
                    out var refRecvKind
                ) {
                    result = BoundErrorExpression(nil)
                    reported = true
                    return true
                }
                let refIdxArgs = BindExtensionIndexerArguments(
                    checkedTarget.Type,
                    refGetter,
                    resolved.SymbolicTypeArgs,
                    resolvedArgs,
                    indexLocations,
                    diagnosticLocation,
                    indexCount: resolved.Indexer.IndexParameterCount,
                    isExpanded: resolved.IsExpanded,
                    out var refIdxKinds,
                    receiverSyntax: target.Syntax as ExpressionSyntax
                )
                let refCallArgs = ImmutableArray.CreateBuilder[BoundExpression](1 + refIdxArgs.Length)
                refCallArgs.Add(refRecv)
                refCallArgs.AddRange(refIdxArgs)
                let refCallKinds = ImmutableArray.CreateBuilder[RefKind](1 + refIdxKinds.Length)
                refCallKinds.Add(refRecvKind)
                refCallKinds.AddRange(refIdxKinds)
                let getterExpr = BuildDirectExtensionCall(
                    resolved.Indexer.HolderType,
                    refGetter,
                    resolved.SymbolicTypeArgs,
                    refCallArgs.MoveToImmutable(),
                    refCallKinds.MoveToImmutable(),
                    checkedTarget.Type,
                    syntax: nil,
                    autoDereference: false,
                    associatedIndexer: resolved.Indexer
                )
                let pointeeType = if getterExpr.Type is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    TypeSymbol.Error
                }
                let refVal = BindExtensionAssignedValue(
                    valueSyntax,
                    boundValueOverride,
                    pointeeType,
                    diagnosticLocation
                )
                if refVal is BoundErrorExpression {
                    KeepCapturedOperands(refVal, refStatements)
                    result = refVal
                    reported = true
                    return true
                }
                let indirect = BoundIndirectAssignmentExpression(nil, getterExpr, refVal)
                result = if refStatements.Count == 0 {
                    cast[BoundExpression](indirect)
                } else {
                    BoundBlockExpression(nil, refStatements.ToImmutable(), indirect)
                }
                return true
            }
            Diagnostics.ReportTypeNotIndexable(diagnosticLocation, checkedTarget.Type)
            result = BoundErrorExpression(nil)
            reported = true
            return true
        }
        let setterParams = closedSetter.GetParameters()
        let receiverParamKind = if setterParams.Length > 0 {
            RefCapabilities.GetParameterRefKind(setterParams[0])
        } else {
            RefKind.None
        }
        if receiverParamKind == RefKind.Ref && isReadOnlyReceiver {
            Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
            result = BoundErrorExpression(nil)
            reported = true
            return true
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let effectiveReceiver = if (
            receiverParamKind == RefKind.Ref || RefCapabilities.IsReadOnlyParameterKind(receiverParamKind)
        ) &&
            capturedReceiverAddress != nil {
            capturedReceiverAddress
        } else {
            checkedTarget
        }
        if !TryPrepareExtensionReceiverForCall(
            effectiveReceiver,
            closedSetter,
            resolved.SymbolicTypeArgs,
            "this[]",
            diagnosticLocation,
            statements,
            captureForOrdering: true,
            out var preparedReceiver,
            out var receiverRefKind
        ) {
            result = BoundErrorExpression(nil)
            reported = true
            return true
        }
        let convertedIndices = BindExtensionIndexerArguments(
            checkedTarget.Type,
            closedSetter,
            resolved.SymbolicTypeArgs,
            resolvedArgs,
            indexLocations,
            diagnosticLocation,
            indexCount: resolved.Indexer.IndexParameterCount,
            isExpanded: resolved.IsExpanded,
            out var indexRefKinds,
            receiverSyntax: target.Syntax as ExpressionSyntax
        )
        if !TryCaptureExtensionIndexerArguments(
            convertedIndices,
            diagnosticLocation,
            statements,
            out var capturedIndices,
            out var hasNonReconstructableIndexAddress
        ) {
            result = BoundErrorExpression(nil)
            reported = true
            return true
        }
        let valueType = GetExtensionSetterValueTypeSymbol(checkedTarget.Type, closedSetter, resolved.SymbolicTypeArgs)
        let boundValue = BindExtensionAssignedValue(valueSyntax, boundValueOverride, valueType, diagnosticLocation)
        if boundValue is BoundErrorExpression {
            KeepCapturedOperands(boundValue, statements)
            result = boundValue
            reported = true
            return true
        }
        let hasBorrowedReceiver = (
            receiverRefKind == RefKind.Ref &&
                (preparedReceiver is BoundAddressOfExpression || preparedReceiver.Type is ByRefTypeSymbol)
        ) ||
            (
                RefCapabilities.IsReadOnlyParameterKind(receiverRefKind) &&
                    preparedReceiver is BoundVariableExpression &&
                    preparedReceiver.Type is ByRefTypeSymbol
            )
        if (hasBorrowedReceiver || hasNonReconstructableIndexAddress) && HasExtensionSuspension(boundValue) {
            Diagnostics.ReportManagedReference(
                diagnosticLocation,
                "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
            )
            result = BoundErrorExpression(nil)
            reported = true
            return true
        }
        let resultLocal = DeclareExtensionTemp("extIdxVal", valueType, boundValue, statements)
        let resultRead = BoundVariableExpression(nil, resultLocal)
        let callArgs = ImmutableArray.CreateBuilder[BoundExpression](2 + capturedIndices.Length)
        callArgs.Add(preparedReceiver)
        callArgs.AddRange(capturedIndices)
        callArgs.Add(resultRead)
        let callRefKinds = ImmutableArray.CreateBuilder[RefKind](2 + indexRefKinds.Length)
        callRefKinds.Add(receiverRefKind)
        callRefKinds.AddRange(indexRefKinds)
        callRefKinds.Add(RefKind.None)
        let setterCall = BuildDirectExtensionCall(
            resolved.Indexer.HolderType,
            closedSetter,
            resolved.SymbolicTypeArgs,
            callArgs.MoveToImmutable(),
            callRefKinds.MoveToImmutable(),
            checkedTarget.Type,
            syntax: nil,
            autoDereference: false,
            associatedIndexer: resolved.Indexer
        )
        statements.Add(BoundExpressionStatement(nil, setterCall))
        result = BoundBlockExpression(nil, statements.ToImmutable(), resultRead)
        return true
    }

    /// Writes back a single-index compound assignment directly through the already-selected imported
    /// extension indexer instead of re-resolving against the receiver's ordinary indexers (#6335).
    private func BindSelectedImportedExtensionIndexerWriteBack(
        variable VariableSymbol,
        selectedReadCall BoundImportedCallExpression,
        boundValue BoundExpression,
        diagnosticLocation TextLocation,
        receiverCapabilitySource BoundExpression?,
        capturedReceiverAddress BoundExpression?
    ) BoundExpression {
        let rawTarget = BuildNarrowedVariableRead(variable, diagnosticLocation)
        let checkedTarget = PlatformCoercion.InsertCheck(rawTarget, diagnosticLocation, "an indexer receiver")
        let extIndexer = selectedReadCall.Function.AssociatedExtensionIndexer!!
        let readMethod = selectedReadCall.Function.Method
        let symbolicArgs = selectedReadCall.TypeArgumentSymbols
        let closedSetter = CloseSiblingAccessor(
            this.memberLookup.GetVisibleExtensionIndexerSetter(extIndexer),
            readMethod,
            symbolicArgs
        )
        if closedSetter == nil {
            Diagnostics.ReportTypeNotIndexable(diagnosticLocation, checkedTarget.Type)
            return BoundErrorExpression(nil)
        }
        let capabilitySource = receiverCapabilitySource ?? checkedTarget
        let isReadOnlyReceiver = RefCapabilities.IsReadOnlyValueReference(capabilitySource)
        let setterParams = closedSetter.GetParameters()
        let receiverParamKind = if setterParams.Length > 0 {
            RefCapabilities.GetParameterRefKind(setterParams[0])
        } else {
            RefKind.None
        }
        if receiverParamKind == RefKind.Ref && isReadOnlyReceiver {
            Diagnostics.ReportCannotAssign(diagnosticLocation, "this[]")
            return BoundErrorExpression(nil)
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let effectiveReceiver = if (
            receiverParamKind == RefKind.Ref || RefCapabilities.IsReadOnlyParameterKind(receiverParamKind)
        ) &&
            capturedReceiverAddress != nil {
            capturedReceiverAddress
        } else {
            checkedTarget
        }
        if !TryPrepareExtensionReceiverForCall(
            effectiveReceiver,
            closedSetter,
            symbolicArgs,
            "this[]",
            diagnosticLocation,
            statements,
            captureForOrdering: false,
            out var preparedReceiver,
            out var receiverRefKind
        ) {
            return BoundErrorExpression(nil)
        }
        let valueType = GetExtensionSetterValueTypeSymbol(checkedTarget.Type, closedSetter, symbolicArgs)
        let convertedValue = BindExtensionAssignedValue(nil, boundValue, valueType, diagnosticLocation)
        if convertedValue is BoundErrorExpression {
            KeepCapturedOperands(convertedValue, statements)
            return convertedValue
        }
        let resultLocal = DeclareExtensionTemp("extIdxVal", valueType, convertedValue, statements)
        let resultRead = BoundVariableExpression(nil, resultLocal)
        let indexArgCount = selectedReadCall.Arguments.Length - 1
        let callArgs = ImmutableArray.CreateBuilder[BoundExpression](2 + indexArgCount)
        callArgs.Add(preparedReceiver)
        for var i = 1; i < selectedReadCall.Arguments.Length; i++ {
            callArgs.Add(selectedReadCall.Arguments[i])
        }
        callArgs.Add(resultRead)
        let callRefKinds = ImmutableArray.CreateBuilder[RefKind](2 + indexArgCount)
        callRefKinds.Add(receiverRefKind)
        for var i = 1; i < selectedReadCall.Arguments.Length; i++ {
            callRefKinds.Add(
                if !selectedReadCall.ArgumentRefKinds.IsDefault && i < selectedReadCall.ArgumentRefKinds.Length {
                    selectedReadCall.ArgumentRefKinds[i]
                } else {
                    RefKind.None
                }
            )
        }
        callRefKinds.Add(RefKind.None)
        let setterCall = BuildDirectExtensionCall(
            extIndexer.HolderType,
            closedSetter,
            symbolicArgs,
            callArgs.MoveToImmutable(),
            callRefKinds.MoveToImmutable(),
            checkedTarget.Type,
            syntax: nil,
            autoDereference: false,
            associatedIndexer: extIndexer
        )
        statements.Add(BoundExpressionStatement(nil, setterCall))
        return BoundBlockExpression(nil, statements.ToImmutable(), resultRead)
    }

    /// Attempts to bind a multi-index compound assignment (`recv[i, j] op= rhs`, `recv[i, j]++`) via C# 15 extension indexers (#6335).
    private func TryBindImportedExtensionMultiIndexCompoundAssignment(
        target BoundExpression,
        indexSyntaxes SeparatedSyntaxList[ExpressionSyntax],
        syntax CompoundIndexAssignmentExpressionSyntax,
        baseOperator SyntaxKind,
        preBoundIndices ImmutableArray[BoundExpression] = default(ImmutableArray[BoundExpression])
    ) BoundExpression? {
        let checkedTarget = PlatformCoercion.InsertCheck(target, syntax.Target.Target.Location, "an indexer receiver")
        let boundIndices = if !preBoundIndices.IsDefault {
            preBoundIndices
        } else {
            let rawIndices = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
            for indexSyntax in indexSyntaxes {
                let boundIdx = BindIndexArgumentExpression(indexSyntax)
                ApplySubExpressionNarrowingEffects(indexSyntax, boundIdx)
                rawIndices.Add(boundIdx)
            }
            rawIndices.MoveToImmutable()
        }
        let outcome = TryResolveImportedExtensionIndexer(
            checkedTarget,
            boundIndices,
            out var resolved,
            out var resolvedArgs
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverloadResolution(syntax.Target.Target.Location, "this[]")
            return FailedMultiIndexError(checkedTarget, boundIndices)
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return nil
        }
        let closedGetter = resolved.ClosedGetter
        let closedSetter = resolved.ClosedSetter
        if closedGetter == nil {
            Diagnostics.ReportTypeNotIndexable(syntax.Target.Target.Location, checkedTarget.Type)
            return FailedMultiIndexError(checkedTarget, boundIndices)
        }
        // Writable ref-returning multi-arg extension indexers compound-assign through the returned address (#6335).
        if closedSetter == nil {
            if closedGetter.ReturnType.IsByRef {
                if RefCapabilities.GetReturnRefKind(closedGetter) != RefKind.Ref {
                    Diagnostics.ReportCannotAssignReadOnlySpanElement(syntax.Target.Target.Location, checkedTarget.Type)
                    return FailedMultiIndexError(checkedTarget, boundIndices)
                }
                let refStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                if !TryPrepareExtensionReceiverForCall(
                    checkedTarget,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    "this[]",
                    syntax.OperatorToken.Location,
                    refStatements,
                    captureForOrdering: false,
                    out var refRecv,
                    out var refRecvKind
                ) {
                    return FailedMultiIndexError(checkedTarget, boundIndices)
                }
                let refIndices = BindExtensionIndexerArguments(
                    checkedTarget.Type,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    resolvedArgs,
                    ExtractIndexLocations(indexSyntaxes),
                    syntax.Target.Target.Location,
                    indexCount: resolved.Indexer.IndexParameterCount,
                    isExpanded: resolved.IsExpanded,
                    out var refIdxKinds,
                    receiverSyntax: syntax.Target.Target,
                    indexSyntaxAt: (k int32) -> if k < indexSyntaxes.Count {
                        indexSyntaxes[k]
                    } else {
                        default(ExpressionSyntax?)
                    }
                )
                let refCallArgs = ImmutableArray.CreateBuilder[BoundExpression](1 + refIndices.Length)
                refCallArgs.Add(refRecv)
                refCallArgs.AddRange(refIndices)
                let refCallKinds = ImmutableArray.CreateBuilder[RefKind](1 + refIdxKinds.Length)
                refCallKinds.Add(refRecvKind)
                refCallKinds.AddRange(refIdxKinds)
                let refGetterCall = BuildDirectExtensionCall(
                    resolved.Indexer.HolderType,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    refCallArgs.MoveToImmutable(),
                    refCallKinds.MoveToImmutable(),
                    checkedTarget.Type,
                    syntax: syntax.Target,
                    autoDereference: false,
                    associatedIndexer: resolved.Indexer
                )
                return BindRefReturningExtensionCompoundAssignment(
                    syntax,
                    refGetterCall,
                    baseOperator,
                    syntax.Value,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    syntax.IsIncrementDecrement,
                    refStatements
                )
            }
            // Allow getter-only reference-type extension indexers with user-defined in-place compound operators (#6335).
            let roIdxGetterType = GetExtensionGetterReturnTypeSymbol(
                checkedTarget.Type,
                closedGetter,
                resolved.SymbolicTypeArgs
            )
            if CanHaveInPlaceReferenceCompoundOperator(roIdxGetterType, syntax.OperatorToken.Kind) {
                let roIdxStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                if !TryPrepareExtensionReceiverForCall(
                    checkedTarget,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    "this[]",
                    syntax.OperatorToken.Location,
                    roIdxStatements,
                    captureForOrdering: false,
                    out var roIdxRecv,
                    out var roIdxRecvKind
                ) {
                    return FailedMultiIndexError(checkedTarget, boundIndices)
                }
                let roIdxArgs = BindExtensionIndexerArguments(
                    checkedTarget.Type,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    resolvedArgs,
                    ExtractIndexLocations(indexSyntaxes),
                    syntax.Target.Target.Location,
                    indexCount: resolved.Indexer.IndexParameterCount,
                    isExpanded: resolved.IsExpanded,
                    out var roIdxKinds,
                    receiverSyntax: syntax.Target.Target,
                    indexSyntaxAt: (k int32) -> if k < indexSyntaxes.Count {
                        indexSyntaxes[k]
                    } else {
                        default(ExpressionSyntax?)
                    }
                )
                let roCallArgs = ImmutableArray.CreateBuilder[BoundExpression](1 + roIdxArgs.Length)
                roCallArgs.Add(roIdxRecv)
                roCallArgs.AddRange(roIdxArgs)
                let roCallKinds = ImmutableArray.CreateBuilder[RefKind](1 + roIdxKinds.Length)
                roCallKinds.Add(roIdxRecvKind)
                roCallKinds.AddRange(roIdxKinds)
                let roIdxRead = BuildDirectExtensionCall(
                    resolved.Indexer.HolderType,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    roCallArgs.MoveToImmutable(),
                    roCallKinds.MoveToImmutable(),
                    checkedTarget.Type,
                    syntax: nil,
                    autoDereference: true,
                    associatedIndexer: resolved.Indexer
                )
                let roIdxRhs = BindExpression(syntax.Value)
                if roIdxRhs is BoundErrorExpression || roIdxRhs.Type == TypeSymbol.Error {
                    let _ = ReportUnresolvedTargetlessValues(roIdxRhs)
                    return BoundErrorExpression(syntax)
                }
                if TryBindExtensionUserCompoundOperator(
                    syntax,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    syntax.IsIncrementDecrement,
                    syntax.Value,
                    roIdxRead,
                    roIdxRhs,
                    roIdxStatements,
                    writeBack: nil
                ) is {} roIdxUserCompound {
                    return roIdxUserCompound
                }
            }
            Diagnostics.ReportTypeNotIndexable(syntax.Target.Target.Location, checkedTarget.Type)
            return FailedMultiIndexError(checkedTarget, boundIndices)
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        if !TryPrepareExtensionReceiverForCall(
            checkedTarget,
            closedSetter,
            resolved.SymbolicTypeArgs,
            "this[]",
            syntax.OperatorToken.Location,
            statements,
            captureForOrdering: true,
            out var sharedReceiver,
            out var setterReceiverRefKind
        ) {
            return FailedMultiIndexError(checkedTarget, boundIndices)
        }
        let getterReceiver = AdaptPreparedReceiverForAccessor(
            sharedReceiver,
            setterReceiverRefKind,
            closedGetter,
            out var getterReceiverRefKind
        )
        let convertedIndices = BindExtensionIndexerArguments(
            checkedTarget.Type,
            closedGetter,
            resolved.SymbolicTypeArgs,
            resolvedArgs,
            ExtractIndexLocations(indexSyntaxes),
            syntax.Target.Target.Location,
            indexCount: resolved.Indexer.IndexParameterCount,
            isExpanded: resolved.IsExpanded,
            out var indexRefKinds,
            receiverSyntax: syntax.Target.Target,
            indexSyntaxAt: (k int32) -> if k < indexSyntaxes.Count {
                indexSyntaxes[k]
            } else {
                default(ExpressionSyntax?)
            }
        )
        if !TryCaptureExtensionIndexerArguments(
            convertedIndices,
            syntax.OperatorToken.Location,
            statements,
            out var sharedIndices,
            out var hasNonReconstructableIndexAddress
        ) {
            return FailedMultiIndexError(checkedTarget, boundIndices)
        }
        let getterArgs = ImmutableArray.CreateBuilder[BoundExpression](1 + sharedIndices.Length)
        getterArgs.Add(getterReceiver)
        getterArgs.AddRange(sharedIndices)
        let getterKinds = ImmutableArray.CreateBuilder[RefKind](1 + indexRefKinds.Length)
        getterKinds.Add(getterReceiverRefKind)
        getterKinds.AddRange(indexRefKinds)
        var read = BuildDirectExtensionCall(
            resolved.Indexer.HolderType,
            closedGetter,
            resolved.SymbolicTypeArgs,
            getterArgs.MoveToImmutable(),
            getterKinds.MoveToImmutable(),
            checkedTarget.Type,
            syntax: nil,
            autoDereference: true,
            associatedIndexer: resolved.Indexer
        )
        let rhs = BindExpression(syntax.Value)
        if rhs is BoundErrorExpression || rhs.Type == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(rhs)
            return BoundErrorExpression(syntax)
        }
        let hasBorrowedReceiver = (
            setterReceiverRefKind == RefKind.Ref &&
                (sharedReceiver is BoundAddressOfExpression || sharedReceiver.Type is ByRefTypeSymbol)
        ) ||
            (
                RefCapabilities.IsReadOnlyParameterKind(setterReceiverRefKind) &&
                    sharedReceiver is BoundVariableExpression &&
                    sharedReceiver.Type is ByRefTypeSymbol
            )
        if (hasBorrowedReceiver || hasNonReconstructableIndexAddress) && HasExtensionSuspension(rhs) {
            Diagnostics.ReportManagedReference(
                syntax.OperatorToken.Location,
                "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
            )
            return BoundErrorExpression(syntax)
        }
        let valueType = GetExtensionSetterValueTypeSymbol(checkedTarget.Type, closedSetter, resolved.SymbolicTypeArgs)
        let capturedIdxSharedReceiver BoundExpression = sharedReceiver
        let EmitIdxSetter = func(valExpr BoundExpression) BoundExpression {
            let convertedVal = conversions.BindConversion(syntax.Value.Location, valExpr, valueType)
            let resultLocal = DeclareExtensionTemp("extIdxVal", valueType, convertedVal, statements)
            let resultRead = BoundVariableExpression(nil, resultLocal)
            let setterArgs = ImmutableArray.CreateBuilder[BoundExpression](2 + sharedIndices.Length)
            setterArgs.Add(capturedIdxSharedReceiver)
            setterArgs.AddRange(sharedIndices)
            setterArgs.Add(resultRead)
            let setterKinds = ImmutableArray.CreateBuilder[RefKind](2 + indexRefKinds.Length)
            setterKinds.Add(setterReceiverRefKind)
            setterKinds.AddRange(indexRefKinds)
            setterKinds.Add(RefKind.None)
            let setterCall = BuildDirectExtensionCall(
                resolved.Indexer.HolderType,
                closedSetter,
                resolved.SymbolicTypeArgs,
                setterArgs.MoveToImmutable(),
                setterKinds.MoveToImmutable(),
                checkedTarget.Type,
                syntax: nil,
                autoDereference: false,
                associatedIndexer: resolved.Indexer
            )
            statements.Add(BoundExpressionStatement(syntax, setterCall))
            return resultRead
        }
        if TryBindExtensionUserCompoundOperator(
            syntax,
            syntax.OperatorToken,
            syntax.ReturnsPreviousValue,
            syntax.IsIncrementDecrement,
            syntax.Value,
            read,
            rhs,
            statements,
            EmitIdxSetter
        ) is {} userCompoundIdx {
            return userCompoundIdx
        }
        let previousValue = CapturePostfixCompoundValue(
            syntax.ReturnsPreviousValue,
            syntax,
            &read,
            out var previousDeclaration
        )
        if previousDeclaration != nil {
            statements.Add(previousDeclaration)
        }
        let combined BoundExpression? = TryBindCompoundBinaryOperation(baseOperator, read, rhs, syntax.Value.Location)
        if combined is not{} resolvedCombined {
            Diagnostics.ReportUndefinedBinaryOperator(
                syntax.OperatorToken.Location,
                syntax.OperatorToken.Text,
                read.Type,
                rhs.Type
            )
            let failed = BoundErrorExpression.WithFailedOperands(previousDeclaration?.Initializer ?? read, rhs)
            KeepCapturedOperands(failed, statements)
            return failed
        }
        let resultRead = EmitIdxSetter(resolvedCombined)
        let tail BoundExpression = previousValue ?? resultRead
        return BoundBlockExpression(syntax, statements.ToImmutable(), tail)
    }

    /// Attempts to bind a static read (`Type.Prop`) on an imported C# 14 static extension property (#6335).
    private func TryBindImportedStaticExtensionPropertyRead(
        classSymbol ImportedClassSymbol,
        name NameExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let propertyName = name.IdentifierToken.ValueText
        let outcome = TryResolveImportedStaticExtensionProperty(
            classSymbol,
            propertyName,
            out var resolved,
            out var ambiguous
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                name.IdentifierToken.Location,
                propertyName,
                ambiguous.Length,
                ambiguous.Select(FormatExtensionPropertySignature)
            )
            result = BoundErrorExpression(name)
            return true
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return false
        }
        let closedGetter = resolved.ClosedGetter
        if closedGetter == nil {
            return false
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let accessSyntax SyntaxNode = name.Parent as AccessorExpressionSyntax ?? cast[SyntaxNode](name)
        result = BuildDirectExtensionCall(
            resolved.Property.HolderType,
            closedGetter,
            resolved.SymbolicTypeArgs,
            ImmutableArray[BoundExpression].Empty,
            default(ImmutableArray[RefKind]),
            targetType,
            accessSyntax,
            autoDereference: true,
            associatedProperty: resolved.Property
        )
        return true
    }

    /// Attempts to bind a static write (`Type.Prop = val`) on an imported C# 14 static extension property (#6335).
    private func TryBindImportedStaticExtensionPropertyAssignment(
        classSymbol ImportedClassSymbol,
        memberToken SyntaxToken,
        equalsLocation TextLocation,
        valueSyntax ExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let propertyName = memberToken.ValueText
        let outcome = TryResolveImportedStaticExtensionProperty(
            classSymbol,
            propertyName,
            out var resolved,
            out var ambiguous
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                memberToken.Location,
                propertyName,
                ambiguous.Length,
                ambiguous.Select(FormatExtensionPropertySignature)
            )
            result = BoundErrorExpression(nil)
            return true
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return false
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let closedSetter = resolved.ClosedSetter
        if closedSetter == nil {
            // Writable ref-returning static extension properties store through the returned reference (#6335).
            if resolved.ClosedGetter is {} refGetter &&
                refGetter.ReturnType.IsByRef &&
                RefCapabilities.GetReturnRefKind(refGetter) == RefKind.Ref {
                let getterExpr = BuildDirectExtensionCall(
                    resolved.Property.HolderType,
                    refGetter,
                    resolved.SymbolicTypeArgs,
                    ImmutableArray[BoundExpression].Empty,
                    default(ImmutableArray[RefKind]),
                    targetType,
                    syntax: nil,
                    autoDereference: false,
                    associatedProperty: resolved.Property
                )
                let pointeeType = if getterExpr.Type is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    TypeSymbol.Error
                }
                let boundVal = BindExtensionAssignedValue(
                    valueSyntax,
                    boundValueOverride: nil,
                    pointeeType,
                    equalsLocation
                )
                if boundVal is BoundErrorExpression {
                    result = boundVal
                    return true
                }
                result = BoundIndirectAssignmentExpression(nil, getterExpr, boundVal)
                return true
            }
            Diagnostics.ReportCannotAssign(equalsLocation, propertyName)
            result = BoundErrorExpression(nil)
            return true
        }
        let valueType = GetExtensionSetterValueTypeSymbol(targetType, closedSetter, resolved.SymbolicTypeArgs)
        let boundValue = BindExtensionAssignedValue(valueSyntax, boundValueOverride: nil, valueType, equalsLocation)
        if boundValue is BoundErrorExpression {
            result = boundValue
            return true
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let resultLocal = DeclareExtensionTemp("extStaticVal", valueType, boundValue, statements)
        let resultRead = BoundVariableExpression(nil, resultLocal)
        let setterCall = BuildDirectExtensionCall(
            resolved.Property.HolderType,
            closedSetter,
            resolved.SymbolicTypeArgs,
            ImmutableArray.Create[BoundExpression](resultRead),
            ImmutableArray.Create(RefKind.None),
            targetType,
            syntax: nil,
            autoDereference: false,
            associatedProperty: resolved.Property
        )
        statements.Add(BoundExpressionStatement(nil, setterCall))
        result = BoundBlockExpression(nil, statements.ToImmutable(), resultRead)
        return true
    }

    /// Attempts to bind a static compound assignment (`Type.Prop op= rhs`, `Type.Prop++`) on a C# 14 static extension property (#6335).
    private func TryBindImportedStaticExtensionPropertyCompoundAssignment(
        classSymbol ImportedClassSymbol,
        memberNameSyntax NameExpressionSyntax,
        syntax EventSubscriptionExpressionSyntax,
        baseOpSyntaxKind SyntaxKind
    ) BoundExpression? {
        let propertyName = memberNameSyntax.IdentifierToken.ValueText
        let outcome = TryResolveImportedStaticExtensionProperty(
            classSymbol,
            propertyName,
            out var resolved,
            out var ambiguous
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                memberNameSyntax.IdentifierToken.Location,
                propertyName,
                ambiguous.Length,
                ambiguous.Select(FormatExtensionPropertySignature)
            )
            return BoundErrorExpression(syntax)
        }
        if outcome != ExtensionMemberResolutionKind.Resolved {
            return nil
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let closedGetter = resolved.ClosedGetter
        let closedSetter = resolved.ClosedSetter
        if closedGetter == nil {
            Diagnostics.ReportCannotAssign(syntax.OperatorToken.Location, propertyName)
            return BoundErrorExpression(syntax)
        }
        if closedSetter == nil {
            if closedGetter.ReturnType.IsByRef && RefCapabilities.GetReturnRefKind(closedGetter) == RefKind.Ref {
                let refStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                let refGetterCall = BuildDirectExtensionCall(
                    resolved.Property.HolderType,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    ImmutableArray[BoundExpression].Empty,
                    default(ImmutableArray[RefKind]),
                    targetType,
                    syntax: memberNameSyntax,
                    autoDereference: false,
                    associatedProperty: resolved.Property
                )
                return BindRefReturningExtensionCompoundAssignment(
                    syntax,
                    refGetterCall,
                    baseOpSyntaxKind,
                    syntax.Value,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    syntax.IsIncrementDecrement,
                    refStatements
                )
            }
            // Allow getter-only reference-type static extension properties with user-defined compound operators (#6335).
            let roStaticGetterType = GetExtensionGetterReturnTypeSymbol(
                targetType,
                closedGetter,
                resolved.SymbolicTypeArgs
            )
            if CanHaveInPlaceReferenceCompoundOperator(roStaticGetterType, syntax.OperatorToken.Kind) {
                let roStaticStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                let roStaticRead = BuildDirectExtensionCall(
                    resolved.Property.HolderType,
                    closedGetter,
                    resolved.SymbolicTypeArgs,
                    ImmutableArray[BoundExpression].Empty,
                    default(ImmutableArray[RefKind]),
                    targetType,
                    syntax: nil,
                    autoDereference: true,
                    associatedProperty: resolved.Property
                )
                ApplySubExpressionNarrowingEffects(memberNameSyntax, roStaticRead)
                let roStaticRhs = BindExpression(syntax.Value)
                if roStaticRhs is BoundErrorExpression || roStaticRhs.Type == TypeSymbol.Error {
                    let _ = ReportUnresolvedTargetlessValues(roStaticRhs)
                    return BoundErrorExpression(syntax)
                }
                if TryBindExtensionUserCompoundOperator(
                    syntax,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    syntax.IsIncrementDecrement,
                    syntax.Value,
                    roStaticRead,
                    roStaticRhs,
                    roStaticStatements,
                    writeBack: nil
                ) is {} roStaticUserCompound {
                    return roStaticUserCompound
                }
            }
            Diagnostics.ReportCannotAssign(syntax.OperatorToken.Location, propertyName)
            return BoundErrorExpression(syntax)
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        var leftRead = BuildDirectExtensionCall(
            resolved.Property.HolderType,
            closedGetter,
            resolved.SymbolicTypeArgs,
            ImmutableArray[BoundExpression].Empty,
            default(ImmutableArray[RefKind]),
            targetType,
            syntax: nil,
            autoDereference: true,
            associatedProperty: resolved.Property
        )
        ApplySubExpressionNarrowingEffects(memberNameSyntax, leftRead)
        let boundRhs = BindExpression(syntax.Value)
        if boundRhs is BoundErrorExpression || boundRhs.Type == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(boundRhs)
            return BoundErrorExpression(syntax)
        }
        let valueType = GetExtensionSetterValueTypeSymbol(targetType, closedSetter, resolved.SymbolicTypeArgs)
        let EmitStaticPropSetter = func(valExpr BoundExpression) BoundExpression {
            let convertedVal = conversions.BindConversion(syntax.Value.Location, valExpr, valueType)
            let resultLocal = DeclareExtensionTemp("extStaticPropVal", valueType, convertedVal, statements)
            let resultRead = BoundVariableExpression(nil, resultLocal)
            let setterCall = BuildDirectExtensionCall(
                resolved.Property.HolderType,
                closedSetter,
                resolved.SymbolicTypeArgs,
                ImmutableArray.Create[BoundExpression](resultRead),
                ImmutableArray.Create(RefKind.None),
                targetType,
                syntax: nil,
                autoDereference: false,
                associatedProperty: resolved.Property
            )
            statements.Add(BoundExpressionStatement(syntax, setterCall))
            return resultRead
        }
        if TryBindExtensionUserCompoundOperator(
            syntax,
            syntax.OperatorToken,
            syntax.ReturnsPreviousValue,
            syntax.IsIncrementDecrement,
            syntax.Value,
            leftRead,
            boundRhs,
            statements,
            EmitStaticPropSetter
        ) is {} userCompoundStaticProp {
            return userCompoundStaticProp
        }
        let previousValue = CapturePostfixCompoundValue(
            syntax.ReturnsPreviousValue,
            syntax,
            &leftRead,
            out var previousDeclaration
        )
        if previousDeclaration != nil {
            statements.Add(previousDeclaration)
        }
        let binary BoundExpression? = TryBindCompoundBinaryOperation(
            baseOpSyntaxKind,
            leftRead,
            boundRhs,
            syntax.Value.Location
        )
        if binary is not{} resolvedStaticBinary {
            Diagnostics.ReportUndefinedBinaryOperator(
                syntax.OperatorToken.Location,
                syntax.OperatorToken.Text,
                leftRead.Type,
                boundRhs.Type
            )
            let failed = BoundErrorExpression.WithFailedOperands(previousDeclaration?.Initializer ?? leftRead, boundRhs)
            KeepCapturedOperands(failed, statements)
            return failed
        }
        let resultRead = EmitStaticPropSetter(resolvedStaticBinary)
        let tail BoundExpression = previousValue ?? resultRead
        return BoundBlockExpression(syntax, statements.ToImmutable(), tail)
    }

    /// Attempts to bind a static call (`Type.Method(...)`) on an imported C# 14 static extension method (#6335).
    private func TryBindImportedStaticExtensionCall(
        classSymbol ImportedClassSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let rawCandidates = this.memberLookup.CollectImportedStaticExtensionMethods(methodName)
        if rawCandidates.Count == 0 {
            if TryReportMissingUnavailableExtensionBlockMember(
                ce.Location,
                classSymbol.ClassType,
                targetType,
                methodName,
                isStatic: true,
                isProperty: false,
                callArgCount: arguments.Length,
                explicitTypeArgCount: explicitTypeArgs?.Length ?? 0
            ) {
                result = BoundErrorExpression(ce)
                return true
            }
            return false
        }
        let argTypes = [arguments.Length]Type?
        for var i = 0; i < arguments.Length; i++ {
            if arguments[i] is BoundDefaultExpression{Type: var defType} && defType == TypeSymbol.Error {
                argTypes[i] = ClrOverloadResolution.DefaultLiteralArgumentType
                continue
            }
            if arguments[i].Type == TypeSymbol.Never {
                argTypes[i] = ClrOverloadResolution.NeverArgumentType
                continue
            }
            if TryGetInlineOutVarArgument(ce, i, out _) ||
                (
                    arguments[i] is BoundAddressOfExpression{Operand: {Type: var outVarPointee}} &&
                        outVarPointee == TypeSymbol.Error
                ) {
                argTypes[i] = ClrOverloadResolution.InlineOutVarArgumentType
                continue
            }
            if arguments[i] is BoundAddressOfExpression{Operand: {Type: var byRefPointee}} &&
                (
                    (byRefPointee is EnumSymbol or StructSymbol and {IsClass: false}) ||
                        byRefPointee is TypeParameterSymbol &&
                        byRefPointee.HasValueTypeConstraint == true
                ) &&
                !MemberLookupHandleQueries.HasLegacyClrType(byRefPointee) {
                argTypes[i] = ClrOverloadResolution.InlineOutVarArgumentType
                continue
            }
            if arguments[i] is BoundAddressOfExpression{Operand: {Type: {} refPointee}} &&
                !MemberLookupHandleQueries.HasLegacyClrType(refPointee) &&
                (refPointee is StructSymbol and {IsClass: true} or InterfaceSymbol or DelegateTypeSymbol) {
                argTypes[i] = ClrOverloadResolution.SymbolicByRefArgumentType
                continue
            }
            var t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
            if t == nil && arguments[i].Type != TypeSymbol.Null {
                if IsDeferredBranchyClrArgumentPlaceholder(arguments[i]) {
                    argTypes[i] = ClrOverloadResolution.DeferredBranchyArgumentType
                    continue
                }
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    if !MemberLookup.TryProjectErasedClrType(arguments[i].Type, $scope.References, out t) {
                        return false
                    }
                }
            }
            argTypes[i] = t
        }
        let hasExplicitTypeArgs = explicitTypeArgs != nil && explicitTypeArgs.Length > 0
        let staticExtMissingBox = ClrOverloadResolution.MissingArgHierarchyBox()
        let matchedCandidates = List[
            (
                Method MethodInfo,
                GroupingType Type,
                OpenReceiverPattern Type,
                ClosedReceiverType Type,
                SymbolicArgs ImmutableArray[TypeSymbol?]
            )
        ]()
        for candidate in rawCandidates {
            if !TryMatchStaticExtensionReceiver(
                candidate.GroupingType,
                candidate.MarkerMethod,
                classSymbol.ClassType,
                targetType,
                out var blockClrArgs,
                out var blockSymbolicArgs,
                out var openReceiverPattern,
                out var closedReceiverClr
            ) {
                continue
            }
            let impl = candidate.Implementation
            let groupingArity = blockClrArgs.Length
            let implArity = if impl.IsGenericMethodDefinition { impl.GetGenericArguments().Length } else { 0 }
            let ownMethodArity = implArity - groupingArity
            if hasExplicitTypeArgs {
                if ownMethodArity != explicitTypeArgs!!.Length {
                    continue
                }
                let combinedClr = [implArity]Type
                let combinedSym = ImmutableArray.CreateBuilder[TypeSymbol?](implArity)
                for var i = 0; i < groupingArity; i++ {
                    combinedClr[i] = blockClrArgs[i]
                    combinedSym.Add(blockSymbolicArgs[i])
                }
                for var i = 0; i < explicitTypeArgs!!.Length; i++ {
                    let mappedClr = $scope.References!!.MapClrTypeToReferences(explicitTypeArgs!![i]) ??
                        explicitTypeArgs!![i]
                    combinedClr[groupingArity + i] = mappedClr
                    if !typeArgSymbols.IsDefault && i < typeArgSymbols.Length {
                        combinedSym.Add(typeArgSymbols[i])
                    } else {
                        combinedSym.Add(
                            TypeSymbol.FromClrTypeWithoutNullability(mappedClr, NullabilityFreeReason.TypeStructure)
                        )
                    }
                }
                let combinedSymArray = combinedSym.MoveToImmutable()
                let explicitMissingBox = if StaticExtensionArityAcceptsCall(impl, arguments.Length) {
                    staticExtMissingBox
                } else {
                    default(ClrOverloadResolution.MissingArgHierarchyBox?)
                }
                if TryCloseGenericMethodChecked(
                    impl,
                    combinedClr,
                    combinedSymArray,
                    out var closedExplicit,
                    explicitMissingBox
                ) {
                    matchedCandidates.Add(
                        (
                            closedExplicit,
                            candidate.GroupingType,
                            openReceiverPattern,
                            closedReceiverClr,
                            combinedSymArray
                        )
                    )
                }
                continue
            }
            if groupingArity == 0 {
                matchedCandidates.Add(
                    (
                        impl,
                        candidate.GroupingType,
                        openReceiverPattern,
                        closedReceiverClr,
                        default(ImmutableArray[TypeSymbol?])
                    )
                )
                continue
            }
            if ownMethodArity == 0 {
                let blockOnlyMissingBox = if StaticExtensionArityAcceptsCall(impl, arguments.Length) {
                    staticExtMissingBox
                } else {
                    default(ClrOverloadResolution.MissingArgHierarchyBox?)
                }
                if TryCloseGenericMethodChecked(
                    impl,
                    blockClrArgs,
                    blockSymbolicArgs,
                    out var closedImpl,
                    blockOnlyMissingBox
                ) {
                    matchedCandidates.Add(
                        (closedImpl, candidate.GroupingType, openReceiverPattern, closedReceiverClr, blockSymbolicArgs)
                    )
                }
            } else if ownMethodArity > 0 {
                // Retain separately inferred normal and expanded `params` candidates so ClrOverloadResolution
                // validates applicability for both forms instead of dropping expanded form when normal fails (#6335).
                let inferredMissingBox = if StaticExtensionArityAcceptsCall(impl, arguments.Length) {
                    staticExtMissingBox
                } else {
                    default(ClrOverloadResolution.MissingArgHierarchyBox?)
                }
                for (inferredClr, inferredSym) in InferStaticExtensionMethodTypeArgCandidates(
                    impl,
                    blockClrArgs,
                    blockSymbolicArgs,
                    arguments,
                    argumentNames,
                    inferredMissingBox
                ) {
                    if TryCloseGenericMethodChecked(
                        impl,
                        inferredClr,
                        inferredSym,
                        out var closedInferred,
                        inferredMissingBox
                    ) {
                        matchedCandidates.Add(
                            (
                                closedInferred,
                                candidate.GroupingType,
                                openReceiverPattern,
                                closedReceiverClr,
                                inferredSym
                            )
                        )
                    }
                }
            }
        }
        if staticExtMissingBox.MissingConstraintMethod != nil &&
            MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                staticExtMissingBox.MissingConstraintMethod,
                $scope.References,
                out var staticExtConstraintMissing
            ) {
            Diagnostics.ReportMissingAssemblyReference(
                ce.Location,
                staticExtConstraintMissing.TypeName,
                staticExtConstraintMissing.AssemblyName
            )
            result = BoundErrorExpression(ce)
            return true
        }
        if staticExtMissingBox.First != nil &&
            MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                staticExtMissingBox.First,
                $scope.References,
                out var staticExtArgMissing
            ) {
            Diagnostics.ReportMissingAssemblyReference(
                ce.Location,
                staticExtArgMissing.TypeName,
                staticExtArgMissing.AssemblyName
            )
            result = BoundErrorExpression(ce)
            return true
        }
        if TryReportMissingUnavailableExtensionBlockMember(
            ce.Location,
            classSymbol.ClassType,
            targetType,
            methodName,
            isStatic: true,
            isProperty: false,
            callArgCount: arguments.Length,
            explicitTypeArgCount: explicitTypeArgs?.Length ?? 0
        ) {
            result = BoundErrorExpression(ce)
            return true
        }
        if matchedCandidates.Count == 0 {
            return false
        }
        let staticOutcome = ResolveStaticExtensionMethodCandidates(
            matchedCandidates,
            classSymbol.ClassType,
            argTypes,
            arguments,
            argumentNames,
            out var resolution,
            out var savedBlockArgs,
            out var ambiguousStaticMethods,
            interpolatedStringArgs: ComputeInterpolatedStringArgFlags(ce.Arguments, arguments.Length)
        )
        if staticOutcome == ExtensionMemberResolutionKind.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                ce.Location,
                methodName,
                ambiguousStaticMethods.Length,
                ambiguousStaticMethods.Select(ClrOverloadResolution.FormatMethodSignature)
            )
            result = BoundErrorExpression(ce)
            return true
        }
        if staticOutcome != ExtensionMemberResolutionKind.Resolved || resolution.Best is not{} best {
            if resolution.MissingAssemblyReference is {} resolvedStaticExtMissingRef {
                Diagnostics.ReportMissingAssemblyReference(
                    ce.Location,
                    resolvedStaticExtMissingRef.TypeName,
                    resolvedStaticExtMissingRef.AssemblyName
                )
                result = BoundErrorExpression(ce)
                return true
            }
            if resolution.MissingConstraintMethod != nil &&
                MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                    resolution.MissingConstraintMethod,
                    $scope.References,
                    out var resolvedStaticExtConstraint
                ) {
                Diagnostics.ReportMissingAssemblyReference(
                    ce.Location,
                    resolvedStaticExtConstraint.TypeName,
                    resolvedStaticExtConstraint.AssemblyName
                )
                result = BoundErrorExpression(ce)
                return true
            }
            if resolution.MissingArgumentHierarchyType != nil &&
                MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                    resolution.MissingArgumentHierarchyType,
                    $scope.References,
                    out var resolvedStaticExtArg
                ) {
                Diagnostics.ReportMissingAssemblyReference(
                    ce.Location,
                    resolvedStaticExtArg.TypeName,
                    resolvedStaticExtArg.AssemblyName
                )
                result = BoundErrorExpression(ce)
                return true
            }
            return false
        }
        let declaringType = best.DeclaringType
        if declaringType == nil {
            return false
        }
        let reboundArguments = RebindInlineOutVarArguments(
            ce,
            arguments,
            best,
            resolution.ParameterMapping,
            targetType,
            typeArgSymbols,
            savedBlockArgs
        )
        var symbolicArgs = savedBlockArgs
        if symbolicArgs.IsDefault && best.IsGenericMethod {
            let argSymbols = ImmutableArray.CreateRange(reboundArguments.Select((a BoundExpression) -> a.Type))
            let argNameList IReadOnlyList[string?]? = if argumentNames.IsDefault {
                default(IReadOnlyList[string?]?)
            } else {
                cast[IReadOnlyList[string?]](argumentNames)
            }
            let refinedArgSymbols = RefineSymbolicArgsForMethodGroups(
                best,
                reboundArguments,
                argSymbols,
                receiverArgCount: 0,
                isExpanded: resolution.IsExpanded,
                argumentNames: argNameList,
                parameterMapping: resolution.ParameterMapping,
                methodGroupSlots: out var methodGroupSlots
            )
            methodGroupSlots = MergeMethodGroupArgumentSlots(
                reboundArguments,
                receiverArgCount: 0,
                refinedArgSymbols.Length,
                methodGroupSlots
            )
            symbolicArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                best,
                typeArgSymbols,
                refinedArgSymbols,
                resolution.IsExpanded,
                argNameList,
                methodGroupSlots
            )
        }
        let parameters = best.GetParameters()
        let boundArgs = BuildResolvedClrCallArguments(
            reboundArguments,
            ce.Arguments,
            parameters,
            resolution.ParameterMapping,
            receiver: nil,
            ce.Location,
            ce,
            ClrCallDelegateRebindMode.Full,
            out var prelude,
            out _,
            method: best,
            symbolicMethodTypeArgs: symbolicArgs,
            receiverType: targetType,
            receiverArgCount: 0,
            isExpanded: resolution.IsExpanded
        )
        let orderedArgs = OverloadResolver.BuildOrderedCallArguments(
            boundArgs,
            if resolution.IsExpanded { default(ImmutableArray[int32]) } else { resolution.ParameterMapping },
            parameters,
            method: best,
            receiverType: targetType,
            symbolicMethodTypeArgs: symbolicArgs,
            callerInfo: CallerInfo.ForClrCall(
                ce.Location,
                getCurrentFunction(),
                parameters,
                ce.Arguments,
                if resolution.IsExpanded { default(ImmutableArray[int32]) } else { resolution.ParameterMapping }
            )
        )
        let refKinds = ComputeArgumentRefKinds(parameters)
        overloads.ValidateRefArguments(orderedArgs, refKinds, methodName, ce.Location, parameters)
        let call = BuildDirectExtensionCall(
            declaringType,
            best,
            symbolicArgs,
            orderedArgs,
            refKinds,
            targetType,
            ce,
            autoDereference: true,
            isStaticExtensionMethod: true
        )
        let completed = CompleteImportedSuspendingCall(call, best, ce.Location)
        result = WrapWithHandlerPrelude(completed, prelude, ce)
        return true
    }

    /// Collects applicable imported static extension method candidates for delegate-target
    /// and deferred arrow-lambda probing, substituting extension-block and explicit method type arguments (#6335, #6388).
    private func CollectApplicableStaticExtensionProbeMethods(
        classSymbol ImportedClassSymbol,
        methodName string,
        explicitTypeArgs []?Type = nil,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) List[MethodInfo] {
        let entries = CollectApplicableStaticExtensionProbeEntries(
            classSymbol,
            methodName,
            explicitTypeArgs,
            explicitTypeArgSymbols
        )
        let result = List[MethodInfo](entries.Count)
        for entry in entries {
            result.Add(entry.Method)
        }
        return result
    }

    private func CollectApplicableStaticExtensionProbeEntries(
        classSymbol ImportedClassSymbol,
        methodName string,
        explicitTypeArgs []?Type = nil,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) List[(Method MethodInfo, SymbolicTypeArgs ImmutableArray[TypeSymbol?])] {
        let result = List[(Method MethodInfo, SymbolicTypeArgs ImmutableArray[TypeSymbol?])]()
        let rawCandidates = this.memberLookup.CollectImportedStaticExtensionMethods(methodName)
        if rawCandidates.Count == 0 {
            return result
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let hasExplicitTypeArgs = explicitTypeArgs != nil && explicitTypeArgs.Length > 0
        for candidate in rawCandidates {
            if !TryMatchStaticExtensionReceiver(
                candidate.GroupingType,
                candidate.MarkerMethod,
                classSymbol.ClassType,
                targetType,
                out var blockClrArgs,
                out var blockSymbolicArgs,
                out _,
                out _
            ) {
                continue
            }
            let impl = candidate.Implementation
            let groupingArity = blockClrArgs.Length
            let implArity = if impl.IsGenericMethodDefinition { impl.GetGenericArguments().Length } else { 0 }
            let ownMethodArity = implArity - groupingArity
            if hasExplicitTypeArgs {
                if ownMethodArity != explicitTypeArgs!!.Length {
                    continue
                }
                let combinedClr = [implArity]Type
                let combinedSym = ImmutableArray.CreateBuilder[TypeSymbol?](implArity)
                for var i = 0; i < groupingArity; i++ {
                    combinedClr[i] = blockClrArgs[i]
                    combinedSym.Add(blockSymbolicArgs[i])
                }
                for var i = 0; i < explicitTypeArgs!!.Length; i++ {
                    let mappedClr = $scope.References!!.MapClrTypeToReferences(explicitTypeArgs!![i]) ??
                        explicitTypeArgs!![i]
                    combinedClr[groupingArity + i] = mappedClr
                    if !explicitTypeArgSymbols.IsDefault && i < explicitTypeArgSymbols.Length {
                        combinedSym.Add(explicitTypeArgSymbols[i])
                    } else {
                        combinedSym.Add(
                            TypeSymbol.FromClrTypeWithoutNullability(mappedClr, NullabilityFreeReason.TypeStructure)
                        )
                    }
                }
                let combinedSymArray = combinedSym.MoveToImmutable()
                if TryCloseGenericMethodChecked(impl, combinedClr, combinedSymArray, out var closedExplicit) {
                    result.Add((closedExplicit, combinedSymArray))
                }
                continue
            }
            if groupingArity == 0 {
                result.Add((impl, default(ImmutableArray[TypeSymbol?])))
                continue
            }
            if ownMethodArity == 0 {
                if TryCloseGenericMethodChecked(impl, blockClrArgs, blockSymbolicArgs, out var closedImpl) {
                    result.Add((closedImpl, blockSymbolicArgs))
                }
            }
        }
        return result
    }

    /// Resolves a target-dependent block argument against static extension probe entries,
    /// reading substituted parameter symbols through `MemberLookup.GetClrMethodParameterTypeSymbol`
    /// so explicit nullable and same-compilation type arguments stay intact (#6388).
    private func TryResolveStaticExtensionTargetDependentBlockTarget(
        targetType TypeSymbol,
        probeEntries IReadOnlyList[(Method MethodInfo, SymbolicTypeArgs ImmutableArray[TypeSymbol?])],
        sourceArgumentCount int32,
        sourceArgumentIndex int32,
        argumentName string?,
        syntax ExpressionSyntax,
        @NotNullWhen(true) out target TypeSymbol?,
        out hadConflict bool
    ) bool {
        target = nil
        hadConflict = false
        for entry in probeEntries {
            let parameters = entry.Method.GetParameters()
            let hasParams = parameters.Length > 0 && ClrOverloadResolution.IsParamsArrayParameter(parameters[^1])
            var requiredCount = 0
            let visibleEnd = if hasParams { parameters.Length - 1 } else { parameters.Length }
            for var i = 0; i < visibleEnd; i++ {
                if !parameters[i].IsOptional {
                    requiredCount++
                }
            }
            if sourceArgumentCount < requiredCount || (!hasParams && sourceArgumentCount > parameters.Length) {
                continue
            }
            var parameterIndex = sourceArgumentIndex
            if !string.IsNullOrEmpty(argumentName) {
                parameterIndex = -1
                for var i = 0; i < parameters.Length; i++ {
                    if string.Equals(parameters[i].Name, argumentName, StringComparison.Ordinal) {
                        parameterIndex = i
                        break
                    }
                }
            }
            if parameterIndex < 0 || parameterIndex >= parameters.Length {
                continue
            }
            if parameters[parameterIndex].ParameterType.ContainsGenericParameters {
                continue
            }
            let candidateTarget = if !entry.SymbolicTypeArgs.IsDefaultOrEmpty {
                MemberLookup.GetClrMethodParameterTypeSymbol(
                    targetType,
                    entry.Method,
                    parameterIndex,
                    entry.SymbolicTypeArgs
                )
            } else {
                ClrNullability.GetParameterTypeSymbol(parameters[parameterIndex])
            }
            if candidateTarget == TypeSymbol.Error || !CanTargetDependentBlockArgument(syntax, candidateTarget) {
                continue
            }
            if target == nil {
                target = candidateTarget
            } else if !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(target, candidateTarget) {
                target = nil
                hadConflict = true
                return false
            }
        }
        return target != nil
    }

    /// Resolves deferred untyped arrow-lambda arguments against applicable imported static extension
    /// methods (generic or non-generic, generic or non-generic extension blocks), inferring remaining
    /// own method type parameters from already-bound non-lambda arguments across both normal and
    /// expanded `params` forms (#6335, #6388).
    private func TryResolveDeferredArrowLambdaArgumentsFromStaticExtensions(
        classSymbol ImportedClassSymbol,
        methodName string,
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol],
        deferredIndices List[int32],
        boundArgs []BoundExpression,
        out conflictedSlots HashSet[int32]?,
        collectedTargets Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])]? = nil
    ) {
        conflictedSlots = nil
        if collectedTargets != nil {
            CollectDeferredArrowLambdaTargetsFromStaticExtensions(
                classSymbol,
                methodName,
                ce,
                explicitTypeArgs,
                explicitTypeArgSymbols,
                deferredIndices,
                boundArgs,
                collectedTargets
            )
            return
        }
        let rawCandidates = this.memberLookup.CollectImportedStaticExtensionMethods(methodName)
        if rawCandidates.Count == 0 {
            return
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let hasExplicitTypeArgs = explicitTypeArgs != nil && explicitTypeArgs.Length > 0
        let deferredSet = HashSet[int32](deferredIndices)
        var speculativeNaturalTypes Dictionary[int32, TypeSymbol?]? = nil
        var rawCallArgNames []?string = nil
        var anyNamedArgs = false
        for var i = 0; i < ce.Arguments.Count; i++ {
            if ce.Arguments[i] is NamedArgumentExpressionSyntax namedArg {
                rawCallArgNames ??= [ce.Arguments.Count]string
                rawCallArgNames[i] = namedArg.NameToken.ValueText
                anyNamedArgs = true
            }
        }
        let callArgumentNames = if rawCallArgNames != nil {
            ImmutableArray.Create(rawCallArgNames)
        } else {
            default(ImmutableArray[string])
        }
        let allConflicted = HashSet[int32]()
        while deferredIndices.Any((idx int32) -> boundArgs[idx] is BoundErrorExpression) {
            let candidateTargets = Dictionary[
                int32,
                List[
                    (
                        FnType FunctionTypeSymbol,
                        InferReturn bool,
                        Sources List[
                            (
                                Candidate ImportedStaticExtensionMethod,
                                BlockClrArgs[]Type,
                                BlockSymbolicArgs ImmutableArray[TypeSymbol?],
                                OpenReceiverPattern Type,
                                ClosedReceiverClr Type,
                                IsExpanded bool
                            )
                        ]
                    )
                ]
            ]()
            let boundArgsImmutable = ImmutableArray.CreateRange(boundArgs)
            let constNarrowCheck = MakeConstantNarrowingArgumentCheck(boundArgsImmutable, argumentOffset: 0)
            for candidate in rawCandidates {
                if !TryMatchStaticExtensionReceiver(
                    candidate.GroupingType,
                    candidate.MarkerMethod,
                    classSymbol.ClassType,
                    targetType,
                    out var blockClrArgs,
                    out var blockSymbolicArgs,
                    out var openReceiverPattern,
                    out var closedReceiverClr
                ) {
                    continue
                }
                let groupingArity = blockClrArgs.Length
                let impl = candidate.Implementation
                let implArity = if impl.IsGenericMethodDefinition { impl.GetGenericArguments().Length } else { 0 }
                let ownMethodArity = implArity - groupingArity
                if hasExplicitTypeArgs && ownMethodArity != explicitTypeArgs!!.Length {
                    continue
                }
                let parameters = impl.GetParameters()
                let hasParams = parameters.Length > 0 && ClrOverloadResolution.IsParamsArrayParameter(parameters[^1])
                // Probe both normal and expanded `params` forms (matching InferStaticExtensionMethodTypeArgCandidates) (#6388).
                for var formIdx = 0; formIdx < 2; formIdx++ {
                    let isExpanded = formIdx == 1
                    if isExpanded && !hasParams {
                        continue
                    }
                    if !ClrOverloadResolution.CandidateArityAcceptsCall(
                        parameters,
                        0,
                        boundArgs.Length,
                        expanded: isExpanded
                    ) {
                        continue
                    }
                    let symTypeArgsArray = [implArity]TypeSymbol?
                    for var i = 0; i < groupingArity; i++ {
                        symTypeArgsArray[i] = blockSymbolicArgs[i]
                    }
                    for var i = 0; i < ownMethodArity; i++ {
                        if !explicitTypeArgSymbols.IsDefault && i < explicitTypeArgSymbols.Length {
                            symTypeArgsArray[groupingArity + i] = explicitTypeArgSymbols[i]
                        } else if hasExplicitTypeArgs && i < explicitTypeArgs!!.Length {
                            let mappedClr = $scope.References!!.MapClrTypeToReferences(explicitTypeArgs!![i]) ??
                                explicitTypeArgs!![i]
                            symTypeArgsArray[groupingArity + i] = TypeSymbol.FromClrTypeWithoutNullability(
                                mappedClr,
                                NullabilityFreeReason.TypeStructure
                            )
                        }
                    }
                    let mappedSourceSlots = [boundArgs.Length]int32
                    var mappingValid = true
                    let usedSlots = HashSet[int32]()
                    let probeLen = if isExpanded {
                        Math.Max(boundArgs.Length, parameters.Length - 1)
                    } else {
                        parameters.Length
                    }
                    let probeArgs = ImmutableArray.CreateBuilder[TypeSymbol?](probeLen)
                    for var i = 0; i < probeLen; i++ {
                        probeArgs.Add(nil)
                    }
                    for var sourceIndex = 0; sourceIndex < boundArgs.Length; sourceIndex++ {
                        let isNamedSourceArg = ce.Arguments[sourceIndex] is NamedArgumentExpressionSyntax
                        let paramIndex = if isExpanded && !isNamedSourceArg && sourceIndex >= parameters.Length - 1 {
                            parameters.Length - 1
                        } else {
                            MapSourceArgumentToParameter(parameters, ce, sourceIndex, offset: 0)
                        }
                        if paramIndex < 0 || paramIndex >= parameters.Length {
                            mappingValid = false
                            break
                        }
                        if isExpanded && isNamedSourceArg && paramIndex == parameters.Length - 1 {
                            mappingValid = false
                            break
                        }
                        if !(isExpanded && paramIndex == parameters.Length - 1) && !usedSlots.Add(paramIndex) {
                            mappingValid = false
                            break
                        }
                        mappedSourceSlots[sourceIndex] = paramIndex
                        let probeSlot = if isExpanded {
                            if paramIndex == parameters.Length - 1 {
                                Math.Max(sourceIndex, parameters.Length - 1)
                            } else {
                                paramIndex
                            }
                        } else {
                            paramIndex
                        }
                        let arg = boundArgs[sourceIndex]
                        let isInlineOut = arg.Syntax is RefArgumentExpressionSyntax{IsInlineDeclaration: true}
                        if !isInlineOut &&
                            !(arg is BoundErrorExpression) &&
                            arg.Type != TypeSymbol.Error &&
                            probeSlot < probeArgs.Count {
                            probeArgs[probeSlot] = arg.Type
                        }
                    }
                    if !mappingValid {
                        continue
                    }
                    if !hasExplicitTypeArgs && ownMethodArity > 0 {
                        let inferred = MemberLookup.InferSymbolicMethodTypeArguments(
                            impl,
                            probeArgs.MoveToImmutable(),
                            isExpanded
                        )
                        var hadConflict = false
                        for var i = groupingArity; i < implArity && i < inferred.Length; i++ {
                            let inferredSym = inferred[i]
                            if inferredSym == nil {
                                continue
                            }
                            if MemberLookup.IsSymbolicInferenceConflict(inferredSym) {
                                hadConflict = true
                                break
                            }
                            if inferredSym != TypeSymbol.Error {
                                symTypeArgsArray[i] = inferredSym
                            }
                        }
                        if hadConflict {
                            continue
                        }
                    }
                    let symTypeArgs = if implArity > 0 {
                        ImmutableArray.CreateRange(symTypeArgsArray)
                    } else {
                        default(ImmutableArray[TypeSymbol?])
                    }
                    // Issue #6405: reject normal `params` form when a single non-deferred non-nil argument
                    // cannot bind directly to the `params` array carrier (e.g. `[]string?` -> `params string[]`),
                    // letting the expanded `params` pass handle it without falsely accepting normal form.
                    if hasParams && !isExpanded {
                        let paramsIndex = parameters.Length - 1
                        var invalidNormalParams = false
                        for var sourceIndex = 0; sourceIndex < boundArgs.Length; sourceIndex++ {
                            if mappedSourceSlots[sourceIndex] == paramsIndex &&
                                !deferredSet.Contains(sourceIndex) &&
                                !(boundArgs[sourceIndex] is BoundLiteralExpression{Value: nil}) &&
                                !(boundArgs[sourceIndex] is BoundErrorExpression) &&
                                !CanBindStaticExtSingleParamsNormalForm(
                                    targetType,
                                    impl,
                                    parameters[paramsIndex],
                                    boundArgs[sourceIndex],
                                    symTypeArgsArray,
                                    symTypeArgs
                                ) {
                                invalidNormalParams = true
                                break
                            }
                        }
                        if invalidNormalParams {
                            continue
                        }
                    }
                    // C# §12.6.3: without explicit method type arguments, an own method type parameter
                    // not mentioned in any supplied parameter cannot be inferred by any phase.
                    if !hasExplicitTypeArgs && impl.IsGenericMethodDefinition {
                        let ownCheckParams = impl.GetGenericArguments()
                        var hasUninferableOwnTypeParam = false
                        for var i = groupingArity; i < implArity; i++ {
                            if symTypeArgsArray[i] != nil {
                                continue
                            }
                            let tp = ownCheckParams[i]
                            var mentionedInSupplied = false
                            for var si = 0; si < mappedSourceSlots.Length; si++ {
                                if ClrOverloadResolution.MentionsGenericParameter(
                                    parameters[mappedSourceSlots[si]].ParameterType,
                                    tp
                                ) {
                                    mentionedInSupplied = true
                                    break
                                }
                            }
                            if !mentionedInSupplied {
                                hasUninferableOwnTypeParam = true
                                break
                            }
                        }
                        if hasUninferableOwnTypeParam {
                            continue
                        }
                    }
                    // Validate constraints on all resolved type parameters while leaving unresolved slots open.
                    if impl.IsGenericMethodDefinition {
                        let implTypeParams = impl.GetGenericArguments()
                        let partialClrArgs = [implArity]Type
                        let objClr = $scope.References!!.GetCoreType("System.Object")
                        for var i = 0; i < implArity; i++ {
                            if i < groupingArity {
                                partialClrArgs[i] = blockClrArgs[i]
                            } else if symTypeArgsArray[i] is {} resolvedSym {
                                let rawClr = NullableLifting.GetEffectiveClrType(resolvedSym) ??
                                    MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                        resolvedSym,
                                        $scope.References,
                                        allowSymbolicErasure: true
                                    ) ??
                                    objClr
                                partialClrArgs[i] = $scope.References!!.MapClrTypeToReferences(rawClr) ?? rawClr
                            } else {
                                partialClrArgs[i] = implTypeParams[i]
                            }
                        }
                        if !ClrOverloadResolution.SatisfiesGenericConstraints(
                            impl,
                            partialClrArgs,
                            symTypeArgs,
                            allowPartialUnresolvedTypeArgs: true
                        ) {
                            continue
                        }
                    }
                    // Validate already-bound non-lambda arguments using shared ref/storage and [AllowNull] rules (#6388).
                    var nonLambdaArgsCompatible = true
                    for var sourceIndex = 0; sourceIndex < boundArgs.Length; sourceIndex++ {
                        let arg = boundArgs[sourceIndex]
                        if arg is BoundErrorExpression ||
                            arg.Type == TypeSymbol.Error ||
                            arg is BoundFunctionLiteralExpression {
                            continue
                        }
                        let paramIndex = mappedSourceSlots[sourceIndex]
                        let parameterInfo = parameters[paramIndex]
                        let parameterRefKind = RefCapabilities.GetParameterRefKind(parameterInfo)
                        if arg.Syntax is RefArgumentExpressionSyntax refArgSyntax {
                            if refArgSyntax.IsInlineDeclaration {
                                if parameterRefKind != RefKind.Out {
                                    nonLambdaArgsCompatible = false
                                    break
                                }
                                continue
                            }
                            let explicitRefKind = Binder.GetRefKindFromModifier(refArgSyntax.RefKindModifier)
                            if explicitRefKind != RefKind.None &&
                                !RefCapabilities.IsCompatibleArgumentRefKind(parameterRefKind, explicitRefKind) &&
                                !(
                                    explicitRefKind == RefKind.Ref &&
                                        RefCapabilities.IsReadOnlyParameterKind(parameterRefKind)
                                ) {
                                nonLambdaArgsCompatible = false
                                break
                            }
                        }
                        let isExpandedParamsSlot = isExpanded && paramIndex == parameters.Length - 1
                        var openParamClr = parameterInfo.ParameterType
                        if isExpandedParamsSlot &&
                            ClrOverloadResolution.GetParamsElementClrType(openParamClr) is {} elemClr {
                            openParamClr = elemClr
                        }
                        if !AllMethodTypeParametersResolved(openParamClr, impl, symTypeArgsArray) {
                            if !(arg.Type is ByRefTypeSymbol) &&
                                parameterRefKind != RefKind.None &&
                                !RefCapabilities.IsReadOnlyParameterKind(parameterRefKind) {
                                nonLambdaArgsCompatible = false
                                break
                            }
                            if arg.Type is ByRefTypeSymbol && parameterRefKind == RefKind.None {
                                nonLambdaArgsCompatible = false
                                break
                            }
                            if openParamClr.IsArray && !ArgMatchesOpenArrayParameterShape(arg.Type, openParamClr) {
                                nonLambdaArgsCompatible = false
                                break
                            }
                            continue
                        }
                        var expectedParamType = MemberLookup.GetClrMethodParameterTypeSymbol(
                            targetType,
                            impl,
                            paramIndex,
                            symTypeArgs
                        )
                        if isExpandedParamsSlot {
                            expectedParamType = VariadicCarriers.GetElementType(expectedParamType)
                        }
                        if expectedParamType is ByRefTypeSymbol byRef && parameterInfo.ParameterType.IsByRef {
                            expectedParamType = byRef.PointeeType
                        }
                        if !isExpandedParamsSlot &&
                            !parameterInfo.ParameterType.IsByRef &&
                            ClrNullability.HasAllowNull(parameterInfo) {
                            expectedParamType = NullabilityImportRule.ApplyAllowNullInput(expectedParamType)
                        }
                        if arg.Type is ByRefTypeSymbol &&
                            ByRefStorageMatching.TryGetStorageType(arg) is {} storageType {
                            if parameterRefKind == RefKind.None ||
                                (
                                    expectedParamType != TypeSymbol.Error &&
                                        ByRefStorageMatching.IsExactStorageMatch(storageType, expectedParamType) == nil
                                ) {
                                nonLambdaArgsCompatible = false
                                break
                            }
                            continue
                        }
                        if parameterRefKind != RefKind.None &&
                            !RefCapabilities.IsReadOnlyParameterKind(parameterRefKind) {
                            nonLambdaArgsCompatible = false
                            break
                        }
                        if expectedParamType != TypeSymbol.Error &&
                            !Conversion.Classify(arg.Type, expectedParamType).IsImplicit &&
                            !ConversionClassifier.HasUserDefinedImplicitConversionForTypes(
                                arg.Type,
                                expectedParamType
                            ) &&
                            !(
                                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                    expectedParamType,
                                    $scope.References
                                ) is {} expectedClr &&
                                    constNarrowCheck?(sourceIndex, expectedClr) == true
                            ) &&
                            !(
                                (
                                    arg.Syntax is InterpolatedStringExpressionSyntax ||
                                        OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[sourceIndex]) is
                                    InterpolatedStringExpressionSyntax
                                ) &&
                                    IsFormattableStringTargetType(expectedParamType)
                            ) {
                            nonLambdaArgsCompatible = false
                            break
                        }
                    }
                    if !nonLambdaArgsCompatible {
                        continue
                    }
                    // Issue #6388 & #6405: reject overloads where any deferred lambda argument maps to a non-delegate,
                    // wrong-arity, or constraint-incompatible generic parameter before contributing targets to sibling
                    // lambda slots (handling `in TDelegate`, `Expression<TDelegate>`, `object`/`Delegate`/`MulticastDelegate`,
                    // and constrained generic delegate type parameters).
                    var allDeferredSlotsDelegateCompatible = true
                    for idx in deferredIndices {
                        let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                        if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambdaSyntax {
                            allDeferredSlotsDelegateCompatible = false
                            break
                        }
                        let paramIndex = mappedSourceSlots[idx]
                        if paramIndex < 0 || paramIndex >= parameters.Length {
                            allDeferredSlotsDelegateCompatible = false
                            break
                        }
                        let isExpandedLambdaSlot = isExpanded && paramIndex == parameters.Length - 1
                        if !TryInspectStaticExtensionLambdaSlot(
                            targetType,
                            impl,
                            parameters[paramIndex],
                            paramIndex,
                            isExpandedLambdaSlot,
                            symTypeArgsArray,
                            symTypeArgs,
                            lambdaSyntax.Parameters.Count,
                            out _,
                            out _,
                            out _
                        ) {
                            allDeferredSlotsDelegateCompatible = false
                            break
                        }
                        var slotClr = ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex])
                        if isExpandedLambdaSlot &&
                            ClrOverloadResolution.GetParamsElementClrType(slotClr) is {} elemClr {
                            slotClr = elemClr
                        }
                        if !slotClr.IsByRef &&
                            MemberLookup.TryGetExpressionTreeDelegateType(slotClr, out var exprDelegateClr) {
                            slotClr = exprDelegateClr
                        }
                        if slotClr.IsGenericParameter &&
                            !AllMethodTypeParametersResolved(slotClr, impl, symTypeArgsArray) {
                            let argType = boundArgs[idx].Type
                            let knownSiblingDelegate TypeSymbol? = if argType is FunctionTypeSymbol ||
                                argType is DelegateTypeSymbol ||
                                MemberLookupHandleQueries.IsImportedDelegateType(argType.StripToBareShape()) {
                                argType
                            } else {
                                nil
                            }
                            var explicitParamTypes = default(ImmutableArray[TypeSymbol?])
                            var allParamsExplicit = true
                            if knownSiblingDelegate == nil && lambdaSyntax.Parameters.Count > 0 {
                                let diagMark = Diagnostics.Count
                                let builder = ImmutableArray.CreateBuilder[TypeSymbol?](lambdaSyntax.Parameters.Count)
                                for var k = 0; k < lambdaSyntax.Parameters.Count; k++ {
                                    let paramSyntax = lambdaSyntax.Parameters[k]
                                    if paramSyntax.Type is {} paramTypeClause {
                                        let paramType = bindTypeClause(paramTypeClause)
                                        builder.Add(paramType)
                                        if paramType == TypeSymbol.Error {
                                            allParamsExplicit = false
                                        }
                                    } else if paramSyntax.DeconstructionPattern is {} pattern &&
                                        pattern.Elements.Count >= 2 &&
                                        pattern.Elements.All((element ParameterSyntax) -> element.Type != nil) {
                                        let elemTypes = ImmutableArray.CreateBuilder[TypeSymbol](pattern.Elements.Count)
                                        var validElements = true
                                        for element in pattern.Elements {
                                            let elemType = bindTypeClause(element.Type!!) ?? TypeSymbol.Error
                                            if elemType == TypeSymbol.Error {
                                                validElements = false
                                            }
                                            elemTypes.Add(elemType)
                                        }
                                        if validElements {
                                            builder.Add(TupleTypeSymbol.Get(elemTypes.MoveToImmutable()))
                                        } else {
                                            builder.Add(nil)
                                            allParamsExplicit = false
                                        }
                                    } else {
                                        builder.Add(nil)
                                        allParamsExplicit = false
                                    }
                                }
                                Diagnostics.TruncateTo(diagMark)
                                explicitParamTypes = builder.MoveToImmutable()
                            }
                            let resolveNatural(() -> TypeSymbol?)? = if knownSiblingDelegate == nil &&
                                allParamsExplicit {
                                () -> {
                                    let cache = speculativeNaturalTypes ?? Dictionary[int32, TypeSymbol?]()
                                    speculativeNaturalTypes = cache
                                    if cache.TryGetValue(idx, out var cachedNatural) {
                                        return cachedNatural
                                    }
                                    let diagMark = Diagnostics.Count
                                    let specBound = lambdas.BindLambdaExpression(lambdaSyntax)
                                    let natural TypeSymbol? = if !Diagnostics.HasErrorSince(diagMark) &&
                                        specBound is not BoundErrorExpression &&
                                        specBound.Type != TypeSymbol.Error {
                                        specBound.Type
                                    } else {
                                        nil
                                    }
                                    Diagnostics.TruncateTo(diagMark)
                                    cache[idx] = natural
                                    return natural
                                }
                            } else {
                                nil
                            }
                            let hasNonNoneLambdaRefKinds = lambdaSyntax.Parameters.Any(
                                (p ParameterSyntax) -> p.RefKindModifier != nil
                            ) ||
                                DelegateRefKindUtilities.HasNonNoneSourceParameterRefKinds(boundArgs[idx])
                            if !ClrOverloadResolution.CanDelegateSatisfyGenericParameterConstraints(
                                slotClr,
                                symTypeArgs,
                                knownDelegateType: knownSiblingDelegate,
                                deferredLambdaParameterCount: lambdaSyntax.Parameters.Count,
                                deferredLambdaExplicitParameterTypes: explicitParamTypes,
                                resolveDeferredNaturalDelegateType: resolveNatural,
                                hasNonNoneLambdaParameterRefKinds: hasNonNoneLambdaRefKinds
                            ) {
                                allDeferredSlotsDelegateCompatible = false
                                break
                            }
                        }
                    }
                    if allDeferredSlotsDelegateCompatible {
                        for var srcIdx = 0; srcIdx < boundArgs.Length; srcIdx++ {
                            let siblingType = boundArgs[srcIdx].Type
                            let isDelegateSibling = siblingType is FunctionTypeSymbol ||
                                siblingType is DelegateTypeSymbol ||
                                MemberLookupHandleQueries.IsImportedDelegateType(siblingType.StripToBareShape())
                            if deferredSet.Contains(srcIdx) || !isDelegateSibling {
                                continue
                            }
                            let paramIndex = mappedSourceSlots[srcIdx]
                            if paramIndex < 0 || paramIndex >= parameters.Length {
                                continue
                            }
                            var slotType = ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex])
                            if isExpanded &&
                                paramIndex == parameters.Length - 1 &&
                                ClrOverloadResolution.GetParamsElementClrType(slotType) is {} elem {
                                slotType = elem
                            }
                            if slotType.IsGenericParameter &&
                                !ClrOverloadResolution.CanDelegateSatisfyGenericParameterConstraints(
                                    slotType,
                                    symTypeArgs,
                                    knownDelegateType: siblingType,
                                    hasNonNoneLambdaParameterRefKinds: DelegateRefKindUtilities.HasNonNoneSourceParameterRefKinds(
                                        boundArgs[srcIdx]
                                    )
                                ) {
                                allDeferredSlotsDelegateCompatible = false
                                break
                            }
                        }
                    }
                    if !allDeferredSlotsDelegateCompatible {
                        continue
                    }
                    for idx in deferredIndices {
                        if !(boundArgs[idx] is BoundErrorExpression) {
                            continue
                        }
                        let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                        if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambdaSyntax {
                            continue
                        }
                        let paramIndex = mappedSourceSlots[idx]
                        if paramIndex < 0 || paramIndex >= parameters.Length {
                            continue
                        }
                        let isExpandedLambdaSlot = isExpanded && paramIndex == parameters.Length - 1
                        if !TryInspectStaticExtensionLambdaSlot(
                            targetType,
                            impl,
                            parameters[paramIndex],
                            paramIndex,
                            isExpandedLambdaSlot,
                            symTypeArgsArray,
                            symTypeArgs,
                            lambdaSyntax.Parameters.Count,
                            out var allInputsKnown,
                            out var fnType,
                            out var inferReturn
                        ) ||
                            !allInputsKnown ||
                            fnType == nil {
                            continue
                        }
                        let effectiveFnType = if inferReturn {
                            FunctionTypeSymbol.Get(fnType.ParameterTypes, TypeSymbol.Object)
                        } else {
                            fnType
                        }
                        if !candidateTargets.TryGetValue(idx, out var targetList) {
                            targetList = List[
                                (
                                    FnType FunctionTypeSymbol,
                                    InferReturn bool,
                                    Sources List[
                                        (
                                            Candidate ImportedStaticExtensionMethod,
                                            BlockClrArgs[]Type,
                                            BlockSymbolicArgs ImmutableArray[TypeSymbol?],
                                            OpenReceiverPattern Type,
                                            ClosedReceiverClr Type,
                                            IsExpanded bool
                                        )
                                    ]
                                )
                            ]()
                            candidateTargets[idx] = targetList
                        }
                        let sourceInfo = (
                            candidate,
                            blockClrArgs,
                            blockSymbolicArgs,
                            openReceiverPattern,
                            closedReceiverClr,
                            isExpanded
                        )
                        // Deduplicate by full `(ParameterTypes, ReturnType, InferReturn)` contract so
                        // target-typed lambda bodies (e.g. `(x) -> default`) can probe every concrete
                        // return contract while same-input body-inferable lambdas stay order-independent (#6388).
                        var existingIdx = -1
                        for var ti = 0; ti < targetList.Count; ti++ {
                            let existing = targetList[ti]
                            if existing.InferReturn == inferReturn &&
                                existing.FnType.ParameterTypes.Length == effectiveFnType.ParameterTypes.Length &&
                                (inferReturn || existing.FnType.ReturnType.Equals(effectiveFnType.ReturnType)) {
                                var same = true
                                for var pi = 0; pi < existing.FnType.ParameterTypes.Length; pi++ {
                                    if !existing.FnType.ParameterTypes[pi].Equals(effectiveFnType.ParameterTypes[pi]) {
                                        same = false
                                        break
                                    }
                                }
                                if same {
                                    existingIdx = ti
                                    break
                                }
                            }
                        }
                        if existingIdx >= 0 {
                            let existing = targetList[existingIdx]
                            if !existing.Sources.Any(
                                (
                                    s(
                                        Candidate ImportedStaticExtensionMethod,
                                        BlockClrArgs[]Type,
                                        BlockSymbolicArgs ImmutableArray[TypeSymbol?],
                                        OpenReceiverPattern Type,
                                        ClosedReceiverClr Type,
                                        IsExpanded bool
                                    )
                                ) -> object.ReferenceEquals(s.Candidate.Implementation, candidate.Implementation) &&
                                    s.IsExpanded == isExpanded
                            ) {
                                existing.Sources.Add(sourceInfo)
                            }
                        } else {
                            let srcList = List[
                                (
                                    Candidate ImportedStaticExtensionMethod,
                                    BlockClrArgs[]Type,
                                    BlockSymbolicArgs ImmutableArray[TypeSymbol?],
                                    OpenReceiverPattern Type,
                                    ClosedReceiverClr Type,
                                    IsExpanded bool
                                )
                            ]()
                            srcList.Add(sourceInfo)
                            targetList.Add((effectiveFnType, inferReturn, srcList))
                        }
                    }
                }
            }
            if candidateTargets.Count == 0 {
                break
            }
            // Issue #6388: when multiple deferred lambdas remain unbound, run a speculative fixpoint
            // check per overload across all remaining deferred slots (including sibling lambdas whose
            // input types depend on an earlier lambda's inferred return) before committing any slot.
            var remainingDeferredCount = 0
            for idx in deferredIndices {
                if boundArgs[idx] is BoundErrorExpression {
                    remainingDeferredCount++
                }
            }
            if remainingDeferredCount > 1 {
                let uniqueSources = List[
                    (
                        Candidate ImportedStaticExtensionMethod,
                        BlockClrArgs[]Type,
                        BlockSymbolicArgs ImmutableArray[TypeSymbol?],
                        OpenReceiverPattern Type,
                        ClosedReceiverClr Type,
                        IsExpanded bool
                    )
                ]()
                for pair in candidateTargets {
                    for targetEntry in pair.Value {
                        for src in targetEntry.Sources {
                            var alreadySeen = false
                            for existingSrc in uniqueSources {
                                if object.ReferenceEquals(
                                    existingSrc.Candidate.Implementation,
                                    src.Candidate.Implementation
                                ) &&
                                    existingSrc.IsExpanded == src.IsExpanded {
                                    alreadySeen = true
                                    break
                                }
                            }
                            if !alreadySeen {
                                uniqueSources.Add(src)
                            }
                        }
                    }
                }
                if uniqueSources.Count > 1 {
                    let jointlyViable = List[(Method MethodInfo, IsExpanded bool)]()
                    for src in uniqueSources {
                        let srcImpl = src.Candidate.Implementation
                        let srcParams = srcImpl.GetParameters()
                        let srcGroupingArity = src.BlockClrArgs.Length
                        let srcImplArity = if srcImpl.IsGenericMethodDefinition {
                            srcImpl.GetGenericArguments().Length
                        } else {
                            0
                        }
                        let srcOwnArity = srcImplArity - srcGroupingArity
                        let srcAllowExpanded = srcParams.Length > 0 &&
                            ClrOverloadResolution.IsParamsArrayParameter(srcParams[^1])
                        let simExpanded = src.IsExpanded
                        {
                            if simExpanded && !srcAllowExpanded {
                                continue
                            }
                            if !ClrOverloadResolution.CandidateArityAcceptsCall(
                                srcParams,
                                0,
                                boundArgs.Length,
                                expanded: simExpanded
                            ) {
                                continue
                            }
                            let simMapped = [boundArgs.Length]int32
                            let simUsed = HashSet[int32]()
                            var simMappingValid = true
                            for var si = 0; si < boundArgs.Length; si++ {
                                let isNamedArg = ce.Arguments[si] is NamedArgumentExpressionSyntax
                                let pIdx = if simExpanded && !isNamedArg && si >= srcParams.Length - 1 {
                                    srcParams.Length - 1
                                } else {
                                    MapSourceArgumentToParameter(srcParams, ce, si, offset: 0)
                                }
                                if pIdx < 0 || pIdx >= srcParams.Length {
                                    simMappingValid = false
                                    break
                                }
                                if simExpanded && isNamedArg && pIdx == srcParams.Length - 1 {
                                    simMappingValid = false
                                    break
                                }
                                if !(simExpanded && pIdx == srcParams.Length - 1) && !simUsed.Add(pIdx) {
                                    simMappingValid = false
                                    break
                                }
                                simMapped[si] = pIdx
                            }
                            if !simMappingValid {
                                continue
                            }
                            let simArgs = [boundArgs.Length]BoundExpression
                            Array.Copy(boundArgs, simArgs, boundArgs.Length)
                            var formFailed = false
                            for var simPass = 0; simPass < remainingDeferredCount + 1 && !formFailed; simPass++ {
                                let simSymArray = [srcImplArity]TypeSymbol?
                                for var k = 0; k < srcGroupingArity; k++ {
                                    simSymArray[k] = src.BlockSymbolicArgs[k]
                                }
                                if hasExplicitTypeArgs {
                                    for var k = 0; k < explicitTypeArgs!!.Length; k++ {
                                        simSymArray[srcGroupingArity + k] = if !explicitTypeArgSymbols.IsDefault &&
                                            k < explicitTypeArgSymbols.Length {
                                            explicitTypeArgSymbols[k]
                                        } else {
                                            TypeSymbol.FromClrTypeWithoutNullability(
                                                explicitTypeArgs!![k],
                                                NullabilityFreeReason.TypeStructure
                                            )
                                        }
                                    }
                                } else if srcOwnArity > 0 {
                                    let simProbeLen = if simExpanded {
                                        Math.Max(simArgs.Length, srcParams.Length - 1)
                                    } else {
                                        srcParams.Length
                                    }
                                    let simProbe = ImmutableArray.CreateBuilder[TypeSymbol?](simProbeLen)
                                    for var k = 0; k < simProbeLen; k++ {
                                        simProbe.Add(nil)
                                    }
                                    for var si = 0; si < simArgs.Length; si++ {
                                        let pIdx = simMapped[si]
                                        let probeSlot = if simExpanded {
                                            if pIdx == srcParams.Length - 1 {
                                                Math.Max(si, srcParams.Length - 1)
                                            } else {
                                                pIdx
                                            }
                                        } else {
                                            pIdx
                                        }
                                        let a = simArgs[si]
                                        let isInlineOut = a.Syntax is RefArgumentExpressionSyntax{
                                            IsInlineDeclaration: true
                                        }
                                        if !isInlineOut &&
                                            !(a is BoundErrorExpression) &&
                                            a.Type != TypeSymbol.Error &&
                                            probeSlot < simProbe.Count {
                                            simProbe[probeSlot] = a.Type
                                        }
                                    }
                                    let simInferred = MemberLookup.InferSymbolicMethodTypeArguments(
                                        srcImpl,
                                        simProbe.MoveToImmutable(),
                                        simExpanded
                                    )
                                    for var k = srcGroupingArity; k < srcImplArity && k < simInferred.Length; k++ {
                                        let infSym = simInferred[k]
                                        if infSym == nil {
                                            continue
                                        }
                                        if MemberLookup.IsSymbolicInferenceConflict(infSym) {
                                            formFailed = true
                                            break
                                        }
                                        if infSym != TypeSymbol.Error {
                                            simSymArray[k] = infSym
                                        }
                                    }
                                    if formFailed {
                                        break
                                    }
                                }
                                let simSymImm = if srcImplArity > 0 {
                                    ImmutableArray.CreateRange(simSymArray)
                                } else {
                                    default(ImmutableArray[TypeSymbol?])
                                }
                                if srcImpl.IsGenericMethodDefinition {
                                    let srcTypeParams = srcImpl.GetGenericArguments()
                                    let simPartialClr = [srcImplArity]Type
                                    let simObjClr = $scope.References!!.GetCoreType("System.Object")
                                    for var k = 0; k < srcImplArity; k++ {
                                        if k < srcGroupingArity {
                                            simPartialClr[k] = src.BlockClrArgs[k]
                                        } else if simSymArray[k] is {} resolvedSym {
                                            let rawSimClr = NullableLifting.GetEffectiveClrType(resolvedSym) ??
                                                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                                    resolvedSym,
                                                    $scope.References,
                                                    allowSymbolicErasure: true
                                                ) ??
                                                simObjClr
                                            simPartialClr[k] = $scope.References!!.MapClrTypeToReferences(rawSimClr) ??
                                                rawSimClr
                                        } else {
                                            simPartialClr[k] = srcTypeParams[k]
                                        }
                                    }
                                    if !ClrOverloadResolution.SatisfiesGenericConstraints(
                                        srcImpl,
                                        simPartialClr,
                                        simSymImm,
                                        allowPartialUnresolvedTypeArgs: true
                                    ) {
                                        formFailed = true
                                        break
                                    }
                                }
                                // Validate non-lambda arguments against this form's parameter types so an
                                // invalid normal `params` form cannot mask or short-circuit the expanded form (#6388).
                                for var si = 0; si < simArgs.Length; si++ {
                                    let a = simArgs[si]
                                    if a is BoundErrorExpression ||
                                        a.Type == TypeSymbol.Error ||
                                        a is BoundFunctionLiteralExpression {
                                        continue
                                    }
                                    let pIdx = simMapped[si]
                                    let pInfo = srcParams[pIdx]
                                    let pRefKind = RefCapabilities.GetParameterRefKind(pInfo)
                                    if a.Syntax is RefArgumentExpressionSyntax refArgSyntax {
                                        if refArgSyntax.IsInlineDeclaration {
                                            if pRefKind != RefKind.Out {
                                                formFailed = true
                                                break
                                            }
                                            continue
                                        }
                                        let explicitRefKind = Binder.GetRefKindFromModifier(
                                            refArgSyntax.RefKindModifier
                                        )
                                        if explicitRefKind != RefKind.None &&
                                            !RefCapabilities.IsCompatibleArgumentRefKind(pRefKind, explicitRefKind) &&
                                            !(
                                                explicitRefKind == RefKind.Ref &&
                                                    RefCapabilities.IsReadOnlyParameterKind(pRefKind)
                                            ) {
                                            formFailed = true
                                            break
                                        }
                                    }
                                    let isExpParamSlot = simExpanded && pIdx == srcParams.Length - 1
                                    var openPClr = pInfo.ParameterType
                                    if isExpParamSlot &&
                                        ClrOverloadResolution.GetParamsElementClrType(openPClr) is {} elemPClr {
                                        openPClr = elemPClr
                                    }
                                    if !AllMethodTypeParametersResolved(openPClr, srcImpl, simSymArray) {
                                        if !(a.Type is ByRefTypeSymbol) &&
                                            pRefKind != RefKind.None &&
                                            !RefCapabilities.IsReadOnlyParameterKind(pRefKind) {
                                            formFailed = true
                                            break
                                        }
                                        if a.Type is ByRefTypeSymbol && pRefKind == RefKind.None {
                                            formFailed = true
                                            break
                                        }
                                        if openPClr.IsArray && !ArgMatchesOpenArrayParameterShape(a.Type, openPClr) {
                                            formFailed = true
                                            break
                                        }
                                        continue
                                    }
                                    var expectedPType = MemberLookup.GetClrMethodParameterTypeSymbol(
                                        targetType,
                                        srcImpl,
                                        pIdx,
                                        simSymImm
                                    )
                                    if isExpParamSlot {
                                        expectedPType = VariadicCarriers.GetElementType(expectedPType)
                                    }
                                    if expectedPType is ByRefTypeSymbol byRefP {
                                        expectedPType = byRefP.PointeeType
                                    } else if pRefKind == RefKind.None && ClrNullability.HasAllowNull(pInfo) {
                                        expectedPType = NullabilityImportRule.ApplyAllowNullInput(expectedPType)
                                    }
                                    if a.Type is ByRefTypeSymbol &&
                                        ByRefStorageMatching.TryGetStorageType(a) is {} storageType {
                                        if pRefKind == RefKind.None ||
                                            (
                                                expectedPType != TypeSymbol.Error &&
                                                    ByRefStorageMatching.IsExactStorageMatch(
                                                        storageType,
                                                        expectedPType
                                                    ) ==
                                                nil
                                            ) {
                                            formFailed = true
                                            break
                                        }
                                        continue
                                    }
                                    if pRefKind != RefKind.None && !RefCapabilities.IsReadOnlyParameterKind(pRefKind) {
                                        formFailed = true
                                        break
                                    }
                                    if expectedPType != TypeSymbol.Error &&
                                        !Conversion.Classify(a.Type, expectedPType).IsImplicit &&
                                        !ConversionClassifier.HasUserDefinedImplicitConversionForTypes(
                                            a.Type,
                                            expectedPType
                                        ) &&
                                        !(
                                            MemberLookupHandleQueries.GetReflectionTypeOrNull(
                                                expectedPType,
                                                $scope.References
                                            ) is {} expectedClr &&
                                                constNarrowCheck?(si, expectedClr) == true
                                        ) &&
                                        !(
                                            (
                                                a.Syntax is InterpolatedStringExpressionSyntax ||
                                                    OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[si]) is
                                                InterpolatedStringExpressionSyntax
                                            ) &&
                                                IsFormattableStringTargetType(expectedPType)
                                        ) {
                                        formFailed = true
                                        break
                                    }
                                }
                                if formFailed {
                                    break
                                }
                                var simProgressed = false
                                for sIdx in deferredIndices {
                                    if !(simArgs[sIdx] is BoundErrorExpression) {
                                        continue
                                    }
                                    let sInner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[sIdx])
                                    if OverloadResolver.GetLambdaArgumentSyntax(sInner) is not{} sLambda {
                                        continue
                                    }
                                    let pIdx = simMapped[sIdx]
                                    let isExpSlot = simExpanded && pIdx == srcParams.Length - 1
                                    if !TryInspectStaticExtensionLambdaSlot(
                                        targetType,
                                        srcImpl,
                                        srcParams[pIdx],
                                        pIdx,
                                        isExpSlot,
                                        simSymArray,
                                        simSymImm,
                                        sLambda.Parameters.Count,
                                        out var sAllInputs,
                                        out var sFnType,
                                        out var sInferRet
                                    ) {
                                        formFailed = true
                                        break
                                    }
                                    if !sAllInputs || sFnType == nil {
                                        continue
                                    }
                                    let sEffFn = if sInferRet {
                                        FunctionTypeSymbol.Get(sFnType.ParameterTypes, TypeSymbol.Object)
                                    } else {
                                        sFnType
                                    }
                                    let diagMark = Diagnostics.Count
                                    let preProbe = CaptureNarrowingBindSnapshot()
                                    let probeBound = lambdas.BindLambdaExpression(
                                        sLambda,
                                        sEffFn,
                                        inferReturnTypeFromBody: sInferRet
                                    )
                                    let clean = !Diagnostics.HasErrorSince(diagMark) &&
                                        !(probeBound is BoundErrorExpression)
                                    Diagnostics.TruncateTo(diagMark)
                                    RestoreNarrowingBindSnapshot(preProbe)
                                    if !clean {
                                        formFailed = true
                                        break
                                    }
                                    simArgs[sIdx] = probeBound
                                    simProgressed = true
                                }
                                if !simProgressed {
                                    break
                                }
                            }
                            if !formFailed {
                                for sIdx in deferredIndices {
                                    if simArgs[sIdx] is BoundErrorExpression {
                                        formFailed = true
                                        break
                                    }
                                }
                            }
                            if !formFailed {
                                jointlyViable.Add((srcImpl, simExpanded))
                            }
                        }
                    }
                    if jointlyViable.Count > 0 {
                        for pair in candidateTargets {
                            let filtered = List[
                                (
                                    FnType FunctionTypeSymbol,
                                    InferReturn bool,
                                    Sources List[
                                        (
                                            Candidate ImportedStaticExtensionMethod,
                                            BlockClrArgs[]Type,
                                            BlockSymbolicArgs ImmutableArray[TypeSymbol?],
                                            OpenReceiverPattern Type,
                                            ClosedReceiverClr Type,
                                            IsExpanded bool
                                        )
                                    ]
                                )
                            ]()
                            for targetEntry in pair.Value {
                                let keptSources = List[
                                    (
                                        Candidate ImportedStaticExtensionMethod,
                                        BlockClrArgs[]Type,
                                        BlockSymbolicArgs ImmutableArray[TypeSymbol?],
                                        OpenReceiverPattern Type,
                                        ClosedReceiverClr Type,
                                        IsExpanded bool
                                    )
                                ]()
                                for src in targetEntry.Sources {
                                    var isViableSrc = false
                                    for viableEntry in jointlyViable {
                                        if object.ReferenceEquals(viableEntry.Method, src.Candidate.Implementation) &&
                                            viableEntry.IsExpanded == src.IsExpanded {
                                            isViableSrc = true
                                            break
                                        }
                                    }
                                    if isViableSrc {
                                        keptSources.Add(src)
                                    }
                                }
                                if keptSources.Count > 0 {
                                    filtered.Add((targetEntry.FnType, targetEntry.InferReturn, keptSources))
                                }
                            }
                            pair.Value.Clear()
                            if filtered.Count > 0 {
                                pair.Value.AddRange(filtered)
                            }
                        }
                    }
                }
            }
            var boundAnyInPass = false
            for idx in deferredIndices {
                if !(boundArgs[idx] is BoundErrorExpression) || !candidateTargets.TryGetValue(idx, out var targets) {
                    continue
                }
                let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambdaSyntax {
                    continue
                }
                if targets.Count == 1 {
                    boundArgs[idx] = lambdas.BindLambdaExpression(
                        lambdaSyntax,
                        targets[0].FnType,
                        inferReturnTypeFromBody: targets[0].InferReturn
                    )
                    if !(boundArgs[idx] is BoundErrorExpression) {
                        boundAnyInPass = true
                    }
                } else if targets.Count > 1 {
                    // When all candidates share identical lambda parameter types (differing only in return
                    // contract), try body-inferred return first so final overload resolution picks the best
                    // return match regardless of declaration order. If the body is target-typed (e.g. `default`),
                    // fall through to concrete contract probing + canonical overload ranking (#6388).
                    var allSameInputs = true
                    let firstParams = targets[0].FnType.ParameterTypes
                    for var ti = 1; ti < targets.Count; ti++ {
                        let candParams = targets[ti].FnType.ParameterTypes
                        if candParams.Length != firstParams.Length {
                            allSameInputs = false
                            break
                        }
                        for var pi = 0; pi < firstParams.Length; pi++ {
                            if !firstParams[pi].Equals(candParams[pi]) {
                                allSameInputs = false
                                break
                            }
                        }
                        if !allSameInputs {
                            break
                        }
                    }
                    if allSameInputs {
                        let inferredTarget = FunctionTypeSymbol.Get(firstParams, TypeSymbol.Object)
                        let bodyDiagMark = Diagnostics.Count
                        let preBodyProbe = CaptureNarrowingBindSnapshot()
                        let bodyProbe = lambdas.BindLambdaExpression(
                            lambdaSyntax,
                            inferredTarget,
                            inferReturnTypeFromBody: true
                        )
                        let hasTargetDependentReturn = HasTargetDependentReturnInLambdaBody(lambdaSyntax.Body)
                        let bodyClean = !hasTargetDependentReturn &&
                            !Diagnostics.HasErrorSince(bodyDiagMark) &&
                            !(bodyProbe is BoundErrorExpression) &&
                            bodyProbe.Type is FunctionTypeSymbol{ReturnType: var bodyRet} &&
                            bodyRet != TypeSymbol.Error
                        if bodyClean {
                            boundArgs[idx] = bodyProbe
                            boundAnyInPass = true
                            continue
                        }
                        Diagnostics.TruncateTo(bodyDiagMark)
                        RestoreNarrowingBindSnapshot(preBodyProbe)
                    }
                    // Probe each distinct lambda contract; if one binds cleanly, commit it.
                    // If multiple bind cleanly, rank their originating overloads via canonical
                    // `ResolveStaticExtensionMethodCandidates` (mapping generic winners back through
                    // `OpenExtensionMethodDefinition` and filling still-unbound sibling-lambda type
                    // parameters with `object` for ranking only) (#6388).
                    let viable = List[(TargetIndex int32, ProbeBound BoundExpression)]()
                    for var ti = 0; ti < targets.Count; ti++ {
                        let diagMark = Diagnostics.Count
                        let preProbe = CaptureNarrowingBindSnapshot()
                        let probeBound = lambdas.BindLambdaExpression(
                            lambdaSyntax,
                            targets[ti].FnType,
                            inferReturnTypeFromBody: targets[ti].InferReturn
                        )
                        let clean = !Diagnostics.HasErrorSince(diagMark) && !(probeBound is BoundErrorExpression)
                        Diagnostics.TruncateTo(diagMark)
                        RestoreNarrowingBindSnapshot(preProbe)
                        if clean {
                            viable.Add((ti, probeBound))
                        }
                    }
                    var chosenTargetIdx = -1
                    if viable.Count == 1 {
                        chosenTargetIdx = viable[0].TargetIndex
                    } else if viable.Count > 1 {
                        let rankingPool = List[
                            (
                                Method MethodInfo,
                                GroupingType Type,
                                OpenReceiverPattern Type,
                                ClosedReceiverType Type,
                                SymbolicArgs ImmutableArray[TypeSymbol?]
                            )
                        ]()
                        let methodToTarget = Dictionary[MethodInfo, int32](ReferenceEqualityComparer.Instance)
                        let objClr = $scope.References!!.GetCoreType("System.Object")
                        for (ti, probeBound) in viable {
                            let probeArgsArr = [boundArgs.Length]BoundExpression
                            for var ai = 0; ai < boundArgs.Length; ai++ {
                                probeArgsArr[ai] = if ai == idx {
                                    probeBound
                                } else if boundArgs[ai] is BoundErrorExpression {
                                    BoundLiteralExpression(nil, nil)
                                } else {
                                    boundArgs[ai]
                                }
                            }
                            let probeArgsImm = ImmutableArray.CreateRange(probeArgsArr)
                            for src in targets[ti].Sources {
                                let srcImpl = src.Candidate.Implementation
                                let gArity = src.BlockClrArgs.Length
                                let iArity = if srcImpl.IsGenericMethodDefinition {
                                    srcImpl.GetGenericArguments().Length
                                } else {
                                    0
                                }
                                let oArity = iArity - gArity
                                if hasExplicitTypeArgs {
                                    if oArity != explicitTypeArgs!!.Length {
                                        continue
                                    }
                                    let combinedClr = [iArity]Type
                                    let combinedSym = ImmutableArray.CreateBuilder[TypeSymbol?](iArity)
                                    for var k = 0; k < gArity; k++ {
                                        combinedClr[k] = src.BlockClrArgs[k]
                                        combinedSym.Add(src.BlockSymbolicArgs[k])
                                    }
                                    for var k = 0; k < explicitTypeArgs!!.Length; k++ {
                                        let mappedClr = $scope.References!!.MapClrTypeToReferences(
                                            explicitTypeArgs!![k]
                                        ) ??
                                            explicitTypeArgs!![k]
                                        combinedClr[gArity + k] = mappedClr
                                        if !explicitTypeArgSymbols.IsDefault && k < explicitTypeArgSymbols.Length {
                                            combinedSym.Add(explicitTypeArgSymbols[k])
                                        } else {
                                            combinedSym.Add(
                                                TypeSymbol.FromClrTypeWithoutNullability(
                                                    mappedClr,
                                                    NullabilityFreeReason.TypeStructure
                                                )
                                            )
                                        }
                                    }
                                    let combinedSymImm = combinedSym.MoveToImmutable()
                                    if TryCloseGenericMethodChecked(
                                        srcImpl,
                                        combinedClr,
                                        combinedSymImm,
                                        out var closedExplicit
                                    ) &&
                                        !methodToTarget.ContainsKey(closedExplicit) {
                                        methodToTarget[closedExplicit] = ti
                                        rankingPool.Add(
                                            (
                                                closedExplicit,
                                                src.Candidate.GroupingType,
                                                src.OpenReceiverPattern,
                                                src.ClosedReceiverClr,
                                                combinedSymImm
                                            )
                                        )
                                    }
                                } else if gArity == 0 && oArity == 0 {
                                    if !methodToTarget.ContainsKey(srcImpl) {
                                        methodToTarget[srcImpl] = ti
                                        rankingPool.Add(
                                            (
                                                srcImpl,
                                                src.Candidate.GroupingType,
                                                src.OpenReceiverPattern,
                                                src.ClosedReceiverClr,
                                                default(ImmutableArray[TypeSymbol?])
                                            )
                                        )
                                    }
                                } else if oArity == 0 {
                                    if TryCloseGenericMethodChecked(
                                        srcImpl,
                                        src.BlockClrArgs,
                                        src.BlockSymbolicArgs,
                                        out var closedBlock
                                    ) &&
                                        !methodToTarget.ContainsKey(closedBlock) {
                                        methodToTarget[closedBlock] = ti
                                        rankingPool.Add(
                                            (
                                                closedBlock,
                                                src.Candidate.GroupingType,
                                                src.OpenReceiverPattern,
                                                src.ClosedReceiverClr,
                                                src.BlockSymbolicArgs
                                            )
                                        )
                                    }
                                } else {
                                    var addedAny = false
                                    var sawFullInferenceCandidate = false
                                    for (inferredClr, inferredSym) in InferStaticExtensionMethodTypeArgCandidates(
                                        srcImpl,
                                        src.BlockClrArgs,
                                        src.BlockSymbolicArgs,
                                        probeArgsImm,
                                        callArgumentNames
                                    ) {
                                        sawFullInferenceCandidate = true
                                        if TryCloseGenericMethodChecked(
                                            srcImpl,
                                            inferredClr,
                                            inferredSym,
                                            out var closedInferred
                                        ) &&
                                            !methodToTarget.ContainsKey(closedInferred) {
                                            methodToTarget[closedInferred] = ti
                                            rankingPool.Add(
                                                (
                                                    closedInferred,
                                                    src.Candidate.GroupingType,
                                                    src.OpenReceiverPattern,
                                                    src.ClosedReceiverClr,
                                                    inferredSym
                                                )
                                            )
                                            addedAny = true
                                        }
                                    }
                                    // If another deferred lambda is still unbound (preventing full inference of its
                                    // return type parameter), close any remaining unresolved own type parameters with
                                    // `object` for non-lambda overload ranking only, after verifying all already-resolved
                                    // generic constraints (#6388).
                                    if !addedAny && !sawFullInferenceCandidate {
                                        let srcParams = srcImpl.GetParameters()
                                        let srcImplTypeParams = srcImpl.GetGenericArguments()
                                        let partialProbe = BuildStaticExtensionInferenceProbe(
                                            srcImpl,
                                            srcParams,
                                            probeArgsImm,
                                            callArgumentNames,
                                            anyNamedArgs,
                                            isExpanded: src.IsExpanded
                                        )
                                        let partialInferred = if !partialProbe.IsDefault {
                                            MemberLookup.InferSymbolicMethodTypeArguments(
                                                srcImpl,
                                                partialProbe,
                                                isExpanded: src.IsExpanded
                                            )
                                        } else {
                                            Array.Empty[TypeSymbol?]()
                                        }
                                        let partialClr = [iArity]Type
                                        let constraintCheckClr = [iArity]Type
                                        let partialSym = ImmutableArray.CreateBuilder[TypeSymbol?](iArity)
                                        let constraintCheckSym = ImmutableArray.CreateBuilder[TypeSymbol?](iArity)
                                        for var k = 0; k < gArity; k++ {
                                            partialClr[k] = src.BlockClrArgs[k]
                                            constraintCheckClr[k] = src.BlockClrArgs[k]
                                            partialSym.Add(src.BlockSymbolicArgs[k])
                                            constraintCheckSym.Add(src.BlockSymbolicArgs[k])
                                        }
                                        for var k = gArity; k < iArity; k++ {
                                            let sym TypeSymbol? = if k < partialInferred.Length &&
                                                partialInferred[k] != nil &&
                                                partialInferred[k] != TypeSymbol.Error &&
                                                !MemberLookup.IsSymbolicInferenceConflict(partialInferred[k]) {
                                                partialInferred[k]
                                            } else {
                                                default(TypeSymbol?)
                                            }
                                            if sym != nil {
                                                var clr Type? = NullableLifting.GetEffectiveClrType(sym)
                                                if clr == nil &&
                                                    !MemberLookup.TryProjectErasedClrType(
                                                        sym,
                                                        $scope.References,
                                                        out clr
                                                    ) {
                                                    clr = objClr
                                                }
                                                let mapped = $scope.References!!.MapClrTypeToReferences(
                                                    clr ?? objClr
                                                ) ??
                                                    (clr ?? objClr)
                                                partialClr[k] = mapped
                                                constraintCheckClr[k] = mapped
                                                partialSym.Add(sym)
                                                constraintCheckSym.Add(sym)
                                            } else {
                                                partialClr[k] = objClr
                                                constraintCheckClr[k] = srcImplTypeParams[k]
                                                partialSym.Add(TypeSymbol.Object)
                                                constraintCheckSym.Add(default(TypeSymbol?))
                                            }
                                        }
                                        let partialSymImm = partialSym.MoveToImmutable()
                                        let constraintCheckSymImm = constraintCheckSym.MoveToImmutable()
                                        if !ClrOverloadResolution.SatisfiesGenericConstraints(
                                            srcImpl,
                                            constraintCheckClr,
                                            constraintCheckSymImm,
                                            allowPartialUnresolvedTypeArgs: true
                                        ) {
                                            continue
                                        }
                                        try {
                                            let closedPartial = srcImpl.MakeGenericMethod(partialClr)
                                            if !methodToTarget.ContainsKey(closedPartial) {
                                                methodToTarget[closedPartial] = ti
                                                rankingPool.Add(
                                                    (
                                                        closedPartial,
                                                        src.Candidate.GroupingType,
                                                        src.OpenReceiverPattern,
                                                        src.ClosedReceiverClr,
                                                        partialSymImm
                                                    )
                                                )
                                            }
                                        } catch (ex Exception) when ex is ArgumentException ||
                                            ex is NotSupportedException ||
                                            ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                                            continue
                                        }
                                    }
                                }
                            }
                        }
                        if rankingPool.Count > 0 {
                            let rankArgTypes = [boundArgs.Length]Type?
                            let rankBoundBuilder = ImmutableArray.CreateBuilder[BoundExpression](boundArgs.Length)
                            for var ai = 0; ai < boundArgs.Length; ai++ {
                                if boundArgs[ai] is BoundErrorExpression {
                                    rankArgTypes[ai] = nil
                                    rankBoundBuilder.Add(BoundLiteralExpression(nil, nil))
                                } else {
                                    var t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(boundArgs[ai].Type)
                                    if t == nil && boundArgs[ai].Type != TypeSymbol.Null {
                                        if !MemberLookup.TryProjectErasedClrType(
                                            boundArgs[ai].Type,
                                            $scope.References,
                                            out t
                                        ) {
                                            t = $scope.References!!.GetCoreType("System.Object")
                                        }
                                    }
                                    rankArgTypes[ai] = t
                                    rankBoundBuilder.Add(boundArgs[ai])
                                }
                            }
                            if ResolveStaticExtensionMethodCandidates(
                                rankingPool,
                                classSymbol.ClassType,
                                rankArgTypes,
                                rankBoundBuilder.MoveToImmutable(),
                                callArgumentNames,
                                out var rankRes,
                                out _,
                                out _,
                                interpolatedStringArgs: ComputeInterpolatedStringArgFlags(
                                    ce.Arguments,
                                    boundArgs.Length
                                )
                            ) == ExtensionMemberResolutionKind.Resolved &&
                                rankRes.Best is {} rankWinner &&
                                (
                                    methodToTarget.TryGetValue(rankWinner, out var winTargetIdx) ||
                                        methodToTarget.TryGetValue(
                                            OpenExtensionMethodDefinition(rankWinner),
                                            out winTargetIdx
                                        )
                                ) {
                                chosenTargetIdx = winTargetIdx
                            }
                        }
                    }
                    if chosenTargetIdx >= 0 {
                        boundArgs[idx] = lambdas.BindLambdaExpression(
                            lambdaSyntax,
                            targets[chosenTargetIdx].FnType,
                            inferReturnTypeFromBody: targets[chosenTargetIdx].InferReturn
                        )
                        if !(boundArgs[idx] is BoundErrorExpression) {
                            boundAnyInPass = true
                        }
                    } else {
                        allConflicted.Add(idx)
                    }
                }
            }
            if !boundAnyInPass {
                break
            }
        }
        if allConflicted.Count > 0 {
            conflictedSlots = allConflicted
        }
    }

    private func CollectDeferredArrowLambdaTargetsFromStaticExtensions(
        classSymbol ImportedClassSymbol,
        methodName string,
        ce CallExpressionSyntax,
        explicitTypeArgs []?Type,
        explicitTypeArgSymbols ImmutableArray[TypeSymbol],
        deferredIndices List[int32],
        boundArgs []BoundExpression,
        collectedTargets Dictionary[int32, (FunctionType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind])]
    ) {
        let rawCandidates = this.memberLookup.CollectImportedStaticExtensionMethods(methodName)
        if rawCandidates.Count == 0 {
            return
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let hasExplicitTypeArgs = explicitTypeArgs != nil && explicitTypeArgs.Length > 0
        let deferredSet = HashSet[int32](deferredIndices)
        let agreedTargets = Dictionary[
            int32,
            (FnType FunctionTypeSymbol, RefKinds ImmutableArray[RefKind], InferReturn bool)
        ]()
        var speculativeNaturalTypes Dictionary[int32, TypeSymbol?]? = nil
        let conflicted = HashSet[int32]()
        var matchedAny = false
        for candidate in rawCandidates {
            if !TryMatchStaticExtensionReceiver(
                candidate.GroupingType,
                candidate.MarkerMethod,
                classSymbol.ClassType,
                targetType,
                out var blockClrArgs,
                out var blockSymbolicArgs,
                out _,
                out _
            ) {
                continue
            }
            let groupingArity = blockClrArgs.Length
            if groupingArity == 0 {
                continue
            }
            let impl = candidate.Implementation
            let implArity = if impl.IsGenericMethodDefinition { impl.GetGenericArguments().Length } else { 0 }
            let ownMethodArity = implArity - groupingArity
            if hasExplicitTypeArgs && ownMethodArity != explicitTypeArgs!!.Length {
                continue
            }
            let hasSymbolicBlockArg = blockSymbolicArgs.Any(
                (s TypeSymbol?) -> s != nil && TypeSymbol.ContainsSameCompilationUserType(s)
            )
            if !hasSymbolicBlockArg && ownMethodArity == 0 {
                continue
            }
            let parameters = impl.GetParameters()
            let hasParams = parameters.Length > 0 &&
                ClrOverloadResolution.IsParamsArrayParameter(parameters[parameters.Length - 1])
            let paramsIndex = parameters.Length - 1
            if !hasParams && boundArgs.Length > parameters.Length {
                continue
            }
            let symTypeArgsArray = [implArity]TypeSymbol?
            for var i = 0; i < groupingArity; i++ {
                symTypeArgsArray[i] = blockSymbolicArgs[i]
            }
            for var i = 0; i < ownMethodArity; i++ {
                if !explicitTypeArgSymbols.IsDefault && i < explicitTypeArgSymbols.Length {
                    symTypeArgsArray[groupingArity + i] = explicitTypeArgSymbols[i]
                }
            }
            var symTypeArgs = ImmutableArray.CreateRange(symTypeArgsArray)
            var isExpandedParams = false
            if !AreStaticExtensionNonDeferredArgumentsApplicable(
                targetType,
                impl,
                parameters,
                ce,
                boundArgs,
                deferredIndices,
                deferredSet,
                groupingArity,
                symTypeArgsArray,
                requireRecoveryReachability: true,
                out symTypeArgs,
                out isExpandedParams
            ) {
                continue
            }
            let MapStaticExtParamIndex = func(srcIdx int32) int32 {
                var p = MapSourceArgumentToParameter(parameters, ce, srcIdx, offset: 0)
                if p >= parameters.Length && hasParams {
                    p = paramsIndex
                }
                return p
            }
            let GetEffectiveSlotClrType = func(paramIndex int32) Type {
                let raw = ConversionClassifier.GetPlainValueClrParameterType(parameters[paramIndex])
                return if isExpandedParams &&
                    hasParams &&
                    paramIndex == paramsIndex &&
                    ClrOverloadResolution.GetParamsElementClrType(raw) is {} elemClr {
                    elemClr
                } else {
                    raw
                }
            }
            let GetEffectiveSubstitutedSlotType = func(paramIndex int32) TypeSymbol {
                let raw = MemberLookup.GetClrMethodParameterTypeSymbol(targetType, impl, paramIndex, symTypeArgs)
                return if isExpandedParams &&
                    hasParams &&
                    paramIndex == paramsIndex &&
                    VariadicCarriers.GetElementType(raw) is {} elemSym {
                    elemSym
                } else {
                    raw
                }
            }
            var allDeferredShapesValid = true
            for idx in deferredIndices {
                let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambdaSyntax {
                    allDeferredShapesValid = false
                    break
                }
                let paramIndex = MapStaticExtParamIndex(idx)
                if paramIndex < 0 || paramIndex >= parameters.Length {
                    allDeferredShapesValid = false
                    break
                }
                let slotType = GetEffectiveSlotClrType(paramIndex)
                if slotType.IsByRef {
                    allDeferredShapesValid = false
                    break
                }
                let unwrappedSlot = if MemberLookup.TryGetExpressionTreeDelegateType(slotType, out var exprDelegate) {
                    exprDelegate
                } else {
                    slotType
                }
                if unwrappedSlot.GetMethodSafe("Invoke") is {} invoke {
                    if invoke.GetParameters().Length != lambdaSyntax.Parameters.Count {
                        allDeferredShapesValid = false
                        break
                    }
                } else if AllMethodTypeParametersResolved(unwrappedSlot, impl, symTypeArgsArray) {
                    let substitutedSlot = GetEffectiveSubstitutedSlotType(paramIndex)
                    if MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(substitutedSlot, out var subFn) &&
                        subFn != nil {
                        if subFn.ParameterTypes.Length != lambdaSyntax.Parameters.Count {
                            allDeferredShapesValid = false
                            break
                        }
                    } else {
                        let strippedSub = StripTopLevelNullability(substitutedSlot)
                        let acceptsDelegateValue = MemberLookupHandleQueries.AcceptsDelegateValueType(strippedSub)
                        if !acceptsDelegateValue {
                            allDeferredShapesValid = false
                            break
                        }
                    }
                } else {
                    let argType = boundArgs[idx].Type
                    let knownSiblingDelegate TypeSymbol? = if argType is FunctionTypeSymbol ||
                        argType is DelegateTypeSymbol ||
                        MemberLookupHandleQueries.IsImportedDelegateType(argType.StripToBareShape()) {
                        argType
                    } else {
                        nil
                    }
                    var explicitParamTypes = default(ImmutableArray[TypeSymbol?])
                    var allParamsExplicit = true
                    if knownSiblingDelegate == nil && lambdaSyntax.Parameters.Count > 0 {
                        let diagMark = Diagnostics.Count
                        let builder = ImmutableArray.CreateBuilder[TypeSymbol?](lambdaSyntax.Parameters.Count)
                        for var k = 0; k < lambdaSyntax.Parameters.Count; k++ {
                            let paramSyntax = lambdaSyntax.Parameters[k]
                            if paramSyntax.Type is {} paramTypeClause {
                                let paramType = bindTypeClause(paramTypeClause)
                                builder.Add(paramType)
                                if paramType == TypeSymbol.Error {
                                    allParamsExplicit = false
                                }
                            } else if paramSyntax.DeconstructionPattern is {} pattern &&
                                pattern.Elements.Count >= 2 &&
                                pattern.Elements.All((element ParameterSyntax) -> element.Type != nil) {
                                let elemTypes = ImmutableArray.CreateBuilder[TypeSymbol](pattern.Elements.Count)
                                var validElements = true
                                for element in pattern.Elements {
                                    let elemType = bindTypeClause(element.Type!!) ?? TypeSymbol.Error
                                    if elemType == TypeSymbol.Error {
                                        validElements = false
                                    }
                                    elemTypes.Add(elemType)
                                }
                                if validElements {
                                    builder.Add(TupleTypeSymbol.Get(elemTypes.MoveToImmutable()))
                                } else {
                                    builder.Add(nil)
                                    allParamsExplicit = false
                                }
                            } else {
                                builder.Add(nil)
                                allParamsExplicit = false
                            }
                        }
                        Diagnostics.TruncateTo(diagMark)
                        explicitParamTypes = builder.MoveToImmutable()
                    }
                    let resolveNatural(() -> TypeSymbol?)? = if knownSiblingDelegate == nil && allParamsExplicit {
                        () -> {
                            let cache = speculativeNaturalTypes ?? Dictionary[int32, TypeSymbol?]()
                            speculativeNaturalTypes = cache
                            if cache.TryGetValue(idx, out var cachedNatural) {
                                return cachedNatural
                            }
                            let diagMark = Diagnostics.Count
                            let specBound = lambdas.BindLambdaExpression(lambdaSyntax)
                            let natural TypeSymbol? = if !Diagnostics.HasErrorSince(diagMark) &&
                                specBound is not BoundErrorExpression &&
                                specBound.Type != TypeSymbol.Error {
                                specBound.Type
                            } else {
                                nil
                            }
                            Diagnostics.TruncateTo(diagMark)
                            cache[idx] = natural
                            return natural
                        }
                    } else {
                        nil
                    }
                    let hasNonNoneLambdaRefKinds = lambdaSyntax.Parameters.Any(
                        (p ParameterSyntax) -> p.RefKindModifier != nil
                    ) ||
                        DelegateRefKindUtilities.HasNonNoneSourceParameterRefKinds(boundArgs[idx])
                    if !ClrOverloadResolution.CanDelegateSatisfyGenericParameterConstraints(
                        unwrappedSlot,
                        symTypeArgs,
                        knownDelegateType: knownSiblingDelegate,
                        deferredLambdaParameterCount: lambdaSyntax.Parameters.Count,
                        deferredLambdaExplicitParameterTypes: explicitParamTypes,
                        resolveDeferredNaturalDelegateType: resolveNatural,
                        hasNonNoneLambdaParameterRefKinds: hasNonNoneLambdaRefKinds
                    ) {
                        allDeferredShapesValid = false
                        break
                    }
                }
            }
            if !allDeferredShapesValid {
                continue
            }
            for idx in deferredIndices {
                if !(boundArgs[idx] is BoundErrorExpression) || conflicted.Contains(idx) {
                    continue
                }
                let inner = OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                if OverloadResolver.GetLambdaArgumentSyntax(inner) is not{} lambdaSyntax {
                    continue
                }
                let paramIndex = MapStaticExtParamIndex(idx)
                if paramIndex < 0 || paramIndex >= parameters.Length {
                    continue
                }
                let slotType = GetEffectiveSlotClrType(paramIndex)
                if slotType.IsByRef {
                    continue
                }
                let unwrappedSlot = if MemberLookup.TryGetExpressionTreeDelegateType(slotType, out var exprDelegate) {
                    exprDelegate
                } else {
                    slotType
                }
                var inferReturn = false
                if unwrappedSlot.GetMethodSafe("Invoke") is {} invoke {
                    let invokeParams = invoke.GetParameters()
                    if invokeParams.Length != lambdaSyntax.Parameters.Count {
                        continue
                    }
                    var allInputsKnown = true
                    for p in invokeParams {
                        if !AllMethodTypeParametersResolved(p.ParameterType, impl, symTypeArgsArray) {
                            allInputsKnown = false
                            break
                        }
                    }
                    if !allInputsKnown {
                        continue
                    }
                    inferReturn = !AllMethodTypeParametersResolved(invoke.ReturnType, impl, symTypeArgsArray)
                } else if !AllMethodTypeParametersResolved(unwrappedSlot, impl, symTypeArgsArray) {
                    continue
                }
                let substitutedParamType = GetEffectiveSubstitutedSlotType(paramIndex)
                if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(substitutedParamType, out var fnType) ||
                    fnType == nil ||
                    fnType.ParameterTypes.Length != lambdaSyntax.Parameters.Count {
                    continue
                }
                var allInputsValid = true
                for pType in fnType.ParameterTypes {
                    if pType == TypeSymbol.Error {
                        allInputsValid = false
                        break
                    }
                }
                if !allInputsValid {
                    continue
                }
                inferReturn = inferReturn || fnType.ReturnType == TypeSymbol.Error
                let effectiveFnType = if inferReturn {
                    FunctionTypeSymbol.Get(fnType.ParameterTypes, TypeSymbol.Object)
                } else {
                    fnType
                }
                let candRefKinds = GetDelegateTargetRefKinds(substitutedParamType, fnType.Arity)
                matchedAny = true
                if agreedTargets.TryGetValue(idx, out var existing) {
                    var same = existing.FnType.ParameterTypes.Length == effectiveFnType.ParameterTypes.Length &&
                        RefCapabilities.DeclarationSlotRefKindsCompatible(existing.RefKinds, candRefKinds)
                    if same {
                        for var pi = 0; pi < existing.FnType.ParameterTypes.Length; pi++ {
                            if !DeclarationBinder.TypeSignaturesEquivalent(
                                existing.FnType.ParameterTypes[pi],
                                effectiveFnType.ParameterTypes[pi]
                            ) {
                                same = false
                                break
                            }
                        }
                    }
                    if !same {
                        conflicted.Add(idx)
                        agreedTargets.Remove(idx)
                    }
                } else {
                    agreedTargets[idx] = (effectiveFnType, candRefKinds, inferReturn)
                }
            }
        }
        if !matchedAny || agreedTargets.Count == 0 {
            return
        }
        for idx in deferredIndices {
            if !collectedTargets.ContainsKey(idx) && agreedTargets.TryGetValue(idx, out var target) {
                collectedTargets[idx] = (target.FnType, target.RefKinds)
            }
        }
    }

    private func CanBindStaticExtSingleParamsNormalForm(
        targetType TypeSymbol,
        impl MethodInfo,
        paramsParameter ParameterInfo,
        argExpr BoundExpression,
        symTypeArgsArray []TypeSymbol?,
        symTypeArgs ImmutableArray[TypeSymbol?]
    ) bool {
        if AllMethodTypeParametersResolved(paramsParameter.ParameterType, impl, symTypeArgsArray) {
            var expectedCarrier = MemberLookup.GetClrMethodParameterTypeSymbol(
                targetType,
                impl,
                paramsParameter.Position,
                symTypeArgs
            )
            if !paramsParameter.ParameterType.IsByRef && ClrNullability.HasAllowNull(paramsParameter) {
                expectedCarrier = NullabilityImportRule.ApplyAllowNullInput(expectedCarrier)
            }
            return Conversion.Classify(argExpr.Type, expectedCarrier).IsImplicit ||
                ConversionClassifier.HasUserDefinedImplicitConversionForTypes(argExpr.Type, expectedCarrier)
        }
        return true
    }

    private func AreStaticExtensionNonDeferredArgumentsApplicable(
        targetType TypeSymbol,
        impl MethodInfo,
        parameters []ParameterInfo,
        ce CallExpressionSyntax,
        boundArgs []BoundExpression,
        deferredIndices List[int32],
        deferredSet HashSet[int32],
        groupingArity int32,
        symTypeArgsArray []TypeSymbol?,
        requireRecoveryReachability bool,
        out resolvedSymTypeArgs ImmutableArray[TypeSymbol?],
        out isExpandedParams bool
    ) bool {
        resolvedSymTypeArgs = ImmutableArray.CreateRange(symTypeArgsArray)
        isExpandedParams = false
        let hasParams = parameters.Length > 0 &&
            ClrOverloadResolution.IsParamsArrayParameter(parameters[parameters.Length - 1])
        let paramsIndex = parameters.Length - 1
        let supplied = [parameters.Length]bool
        let sourceByParam = [parameters.Length]int32
        let mappedSymbolicArgs = [parameters.Length]TypeSymbol?
        var expandedParamsSourceIndices List[int32]? = nil
        for var p = 0; p < sourceByParam.Length; p++ {
            sourceByParam[p] = -1
        }
        for var sourceIndex = 0; sourceIndex < boundArgs.Length; sourceIndex++ {
            let paramIndex = MapSourceArgumentToParameter(parameters, ce, sourceIndex, offset: 0)
            if paramIndex >= parameters.Length && hasParams {
                isExpandedParams = true
                supplied[paramsIndex] = true
                if !deferredSet.Contains(sourceIndex) {
                    expandedParamsSourceIndices ??= List[int32]()
                    expandedParamsSourceIndices.Add(sourceIndex)
                }
                continue
            }
            if paramIndex < 0 || paramIndex >= parameters.Length || supplied[paramIndex] {
                return false
            }
            supplied[paramIndex] = true
            sourceByParam[paramIndex] = sourceIndex
            if !deferredSet.Contains(sourceIndex) {
                mappedSymbolicArgs[paramIndex] = boundArgs[sourceIndex]?.Type
            } else if hasParams && paramIndex == paramsIndex {
                isExpandedParams = true
            }
        }
        for var p = 0; p < parameters.Length; p++ {
            if !supplied[p] &&
                !parameters[p].IsOptional &&
                !ClrOverloadResolution.IsParamsArrayParameter(parameters[p]) {
                return false
            }
        }
        let initialSymArgs = ImmutableArray.CreateRange(symTypeArgsArray)
        let TryValidateForm = func(expandedForm bool, out validatedSym ImmutableArray[TypeSymbol?]) bool {
            for var i = 0; i < symTypeArgsArray.Length; i++ {
                symTypeArgsArray[i] = initialSymArgs[i]
            }
            validatedSym = ImmutableArray.CreateRange(symTypeArgsArray)
            // Infer unresolved own method type parameters from non-lambda arguments so
            // their constraints and non-lambda parameter types are validated.
            if impl.IsGenericMethodDefinition && groupingArity < symTypeArgsArray.Length {
                var anyOwnMissing = false
                for var i = groupingArity; i < symTypeArgsArray.Length; i++ {
                    if symTypeArgsArray[i] == nil {
                        anyOwnMissing = true
                        break
                    }
                }
                if anyOwnMissing {
                    var symbolicArgsForInference ImmutableArray[TypeSymbol?]
                    if expandedForm && hasParams {
                        let firstParamsSrc = sourceByParam[paramsIndex]
                        let hasFirstNonDeferred = firstParamsSrc >= 0 && !deferredSet.Contains(firstParamsSrc)
                        let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](
                            paramsIndex +
                                (if hasFirstNonDeferred { 1 } else { 0 }) +
                                (expandedParamsSourceIndices?.Count ?? 0)
                        )
                        for var i = 0; i < paramsIndex; i++ {
                            symBuilder.Add(mappedSymbolicArgs[i])
                        }
                        if hasFirstNonDeferred {
                            symBuilder.Add(boundArgs[firstParamsSrc]?.Type)
                        }
                        if expandedParamsSourceIndices != nil {
                            for extraSrcIdx in expandedParamsSourceIndices {
                                symBuilder.Add(boundArgs[extraSrcIdx]?.Type)
                            }
                        }
                        symbolicArgsForInference = symBuilder.MoveToImmutable()
                    } else {
                        symbolicArgsForInference = ImmutableArray.Create(mappedSymbolicArgs)
                    }
                    let inferredOwn = MemberLookup.InferSymbolicMethodTypeArguments(
                        impl,
                        symbolicArgsForInference,
                        isExpanded: expandedForm
                    )
                    for var i = groupingArity; i < symTypeArgsArray.Length && i < inferredOwn.Length; i++ {
                        if symTypeArgsArray[i] == nil && inferredOwn[i] != nil {
                            symTypeArgsArray[i] = inferredOwn[i]
                        }
                    }
                    validatedSym = ImmutableArray.CreateRange(symTypeArgsArray)
                }
            }
            if requireRecoveryReachability &&
                (
                    !AreUnresolvedMethodTypeParametersInferableFromDeferredLambdas(
                        impl,
                        symTypeArgsArray,
                        parameters,
                        ce,
                        offset: 0,
                        deferredIndices,
                        startGenericIndex: groupingArity
                    ) ||
                        !AreBoundClrMethodConstraintsSatisfied(nil, impl, symTypeArgsArray, validatedSym)
                ) {
                return false
            }
            let capturedResolvedSymTypeArgs = validatedSym
            let resolveForwardedParamClrType = (paramIdx int32) -> {
                if !AllMethodTypeParametersResolved(parameters[paramIdx].ParameterType, impl, symTypeArgsArray) {
                    return default(Type?)
                }
                let sym = MemberLookup.GetClrMethodParameterTypeSymbol(
                    targetType,
                    impl,
                    paramIdx,
                    capturedResolvedSymTypeArgs
                )
                let pointee = if sym is ByRefTypeSymbol byRef { byRef.PointeeType } else { sym }
                return MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    pointee.StripToBareShape(),
                    $scope.References,
                    allowSymbolicErasure: true
                )
            }
            for var p = 0; p < parameters.Length; p++ {
                let sourceIndex = sourceByParam[p]
                let isExpandedParamsSlot = hasParams && p == paramsIndex && expandedForm
                if sourceIndex < 0 && !isExpandedParamsSlot {
                    continue
                }
                if sourceIndex >= 0 && deferredSet.Contains(sourceIndex) && !isExpandedParamsSlot {
                    continue
                }
                if !AllMethodTypeParametersResolved(parameters[p].ParameterType, impl, symTypeArgsArray) {
                    continue
                }
                let expectedParam = MemberLookup.GetClrMethodParameterTypeSymbol(
                    targetType,
                    impl,
                    p,
                    capturedResolvedSymTypeArgs
                )
                if isExpandedParamsSlot {
                    if VariadicCarriers.GetElementType(expectedParam) is not{} paramsElem {
                        return false
                    }
                    if sourceIndex >= 0 &&
                        !deferredSet.Contains(sourceIndex) &&
                        !IsNonDeferredClrArgumentApplicable(
                            boundArgs[sourceIndex],
                            parameters[p],
                            paramsElem,
                            applyAllowNull: false,
                            allParameters: parameters,
                            call: ce,
                            allArguments: boundArgs,
                            argumentOffset: 0,
                            sourceIndex: sourceIndex,
                            resolveParameterClrType: resolveForwardedParamClrType,
                            allowOpenDeferredLambdaPlaceholder: !requireRecoveryReachability
                        ) {
                        return false
                    }
                    if expandedParamsSourceIndices != nil {
                        for extraSrcIdx in expandedParamsSourceIndices {
                            if !IsNonDeferredClrArgumentApplicable(
                                boundArgs[extraSrcIdx],
                                parameters[p],
                                paramsElem,
                                applyAllowNull: false,
                                allParameters: parameters,
                                call: ce,
                                allArguments: boundArgs,
                                argumentOffset: 0,
                                sourceIndex: extraSrcIdx,
                                resolveParameterClrType: resolveForwardedParamClrType,
                                allowOpenDeferredLambdaPlaceholder: !requireRecoveryReachability
                            ) {
                                return false
                            }
                        }
                    }
                } else if !IsNonDeferredClrArgumentApplicable(
                    boundArgs[sourceIndex],
                    parameters[p],
                    expectedParam,
                    allParameters: parameters,
                    call: ce,
                    allArguments: boundArgs,
                    argumentOffset: 0,
                    sourceIndex: sourceIndex,
                    resolveParameterClrType: resolveForwardedParamClrType,
                    allowOpenDeferredLambdaPlaceholder: !requireRecoveryReachability
                ) {
                    return false
                }
            }
            return true
        }
        if TryValidateForm(isExpandedParams, out resolvedSymTypeArgs) {
            return true
        }
        if !isExpandedParams &&
            hasParams &&
            sourceByParam[paramsIndex] >= 0 &&
            !deferredSet.Contains(sourceByParam[paramsIndex]) &&
            TryValidateForm(true, out resolvedSymTypeArgs) {
            isExpandedParams = true
            return true
        }
        return false
    }

    // Core resolution and lowering helpers.

    /// Inspects a static-extension method parameter as a deferred arrow-lambda target across the
    /// arity filter, target collection, and joint-viability simulation, consistently handling
    /// `in` delegate parameters (`GetPlainValueClrParameterType`), `Expression<TDelegate>` wrappers,
    /// expanded `params` delegate arrays, and substituted generic delegate type parameters (#6388).
    private func TryInspectStaticExtensionLambdaSlot(
        targetType TypeSymbol,
        impl MethodInfo,
        parameter ParameterInfo,
        paramIndex int32,
        isExpandedLambdaSlot bool,
        symTypeArgsArray []TypeSymbol?,
        symTypeArgs ImmutableArray[TypeSymbol?],
        lambdaParamCount int32,
        out allInputsKnown bool,
        out fnType FunctionTypeSymbol?,
        out inferReturn bool
    ) bool {
        allInputsKnown = false
        fnType = nil
        inferReturn = false
        let isImplicitIn = ConversionClassifier.IsImplicitInClrParameter(parameter)
        var paramType = ConversionClassifier.GetPlainValueClrParameterType(parameter)
        if isExpandedLambdaSlot && ClrOverloadResolution.GetParamsElementClrType(paramType) is {} elemDelegateClr {
            paramType = elemDelegateClr
        }
        if !paramType.IsByRef && MemberLookup.TryGetExpressionTreeDelegateType(paramType, out var exprDelegateClr) {
            paramType = exprDelegateClr
        }
        if paramType.IsByRef {
            return false
        }
        if paramType.IsGenericParameter {
            if !AllMethodTypeParametersResolved(paramType, impl, symTypeArgsArray) {
                return true
            }
            var subParam = MemberLookup.GetClrMethodParameterTypeSymbol(targetType, impl, paramIndex, symTypeArgs)
            if isImplicitIn && subParam is ByRefTypeSymbol byRefSub {
                subParam = byRefSub.PointeeType
            }
            if isExpandedLambdaSlot {
                subParam = VariadicCarriers.GetElementType(subParam)
            }
            if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(subParam, out var subFn) || subFn == nil {
                let strippedSub = StripTopLevelNullability(subParam)
                return MemberLookupHandleQueries.AcceptsDelegateValueType(strippedSub)
            }
            if subFn.ParameterTypes.Length != lambdaParamCount {
                return false
            }
            var inputsReady = true
            for pType in subFn.ParameterTypes {
                if pType == TypeSymbol.Error {
                    inputsReady = false
                    break
                }
            }
            allInputsKnown = inputsReady
            fnType = subFn
            inferReturn = subFn.ReturnType == TypeSymbol.Error
            return true
        }
        if paramType.GetMethod("Invoke") is not{} invoke {
            if !AllMethodTypeParametersResolved(paramType, impl, symTypeArgsArray) {
                return false
            }
            var subParam = MemberLookup.GetClrMethodParameterTypeSymbol(targetType, impl, paramIndex, symTypeArgs)
            if isImplicitIn && subParam is ByRefTypeSymbol byRefSub {
                subParam = byRefSub.PointeeType
            }
            if isExpandedLambdaSlot {
                subParam = VariadicCarriers.GetElementType(subParam)
            }
            let strippedSub = StripTopLevelNullability(subParam)
            return MemberLookupHandleQueries.AcceptsDelegateValueType(strippedSub)
        }
        let invokeParams = invoke.GetParameters()
        if invokeParams.Length != lambdaParamCount {
            return false
        }
        var inputsResolved = true
        for p in invokeParams {
            if !AllMethodTypeParametersResolved(p.ParameterType, impl, symTypeArgsArray) {
                inputsResolved = false
                break
            }
        }
        if !inputsResolved {
            return true
        }
        var substitutedParamType = MemberLookup.GetClrMethodParameterTypeSymbol(
            targetType,
            impl,
            paramIndex,
            symTypeArgs
        )
        if isImplicitIn && substitutedParamType is ByRefTypeSymbol byRefSubParam {
            substitutedParamType = byRefSubParam.PointeeType
        }
        if isExpandedLambdaSlot {
            substitutedParamType = VariadicCarriers.GetElementType(substitutedParamType)
        }
        if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(substitutedParamType, out var resolvedFn) ||
            resolvedFn == nil ||
            resolvedFn.ParameterTypes.Length != lambdaParamCount {
            return false
        }
        for pType in resolvedFn.ParameterTypes {
            if pType == TypeSymbol.Error {
                return true
            }
        }
        allInputsKnown = true
        fnType = resolvedFn
        inferReturn = !AllMethodTypeParametersResolved(invoke.ReturnType, impl, symTypeArgsArray) ||
            resolvedFn.ReturnType == TypeSymbol.Error
        return true
    }

    /// Detects target-dependent return expressions (`default`, block/branch tail `default`, or
    /// explicit `return default` statements) anywhere in a lambda body (excluding nested lambdas/local
    /// functions) so speculative `object`-return binding never locks in a bogus return type (#6388).
    private func HasTargetDependentReturnInLambdaBody(body ExpressionSyntax) bool {
        if IsTargetDependentExpressionSyntax(body) {
            return true
        }
        let stack = Stack[SyntaxNode]()
        stack.Push(body)
        while stack.Count > 0 {
            let current = stack.Pop()
            if !object.ReferenceEquals(current, body) &&
                (current is LambdaExpressionSyntax or FunctionLiteralExpressionSyntax or FunctionDeclarationSyntax) {
                continue
            }
            if current is ReturnStatementSyntax retStmt &&
                retStmt.Expression is {} retExpr &&
                IsTargetDependentExpressionSyntax(retExpr) {
                return true
            }
            for child in current.GetChildren() {
                if !(child is SyntaxToken) {
                    stack.Push(child)
                }
            }
        }
        return false
    }

    /// Rejects obvious non-array arguments (such as scalar `int` `7`) against an open array parameter
    /// (`U[]` / `U[,]`) in normal form so an invalid normal `params U[]` form cannot mask a competing
    /// overload or short-circuit expanded `params` probing (#6388).
    private func ArgMatchesOpenArrayParameterShape(argType TypeSymbol, openParamClr Type) bool {
        var stripped = argType.StripTopLevelReferenceNullability()
        if stripped is ByRefTypeSymbol byRefArg {
            stripped = byRefArg.PointeeType.StripTopLevelReferenceNullability()
        }
        if stripped == TypeSymbol.Null || stripped == TypeSymbol.Error || stripped is TypeParameterSymbol {
            return true
        }
        let MatchesTargetArray = func(candidate TypeSymbol) bool {
            let bare = candidate.StripTopLevelReferenceNullability()
            if openParamClr.IsSZArray {
                return MemberLookupHandleQueries.IsSzArrayType(bare)
            }
            let expectedRank = openParamClr.GetArrayRank()
            return (bare is RectangularArrayTypeSymbol rect && rect.Rank == expectedRank) ||
                (
                    MemberLookupHandleQueries.TryGetImportedArrayShape(bare, out var rank, out var isSz, out _) &&
                        !isSz &&
                        rank == expectedRank
                )
        }
        if MatchesTargetArray(stripped) {
            return true
        }
        // Preserve user-defined implicit conversions to a matching array/slice type (e.g. `implicit operator int[](Box)`) (#6388).
        if stripped is StructSymbol srcStruct {
            for owner in srcStruct.GetHierarchy() {
                if owner.StaticMethods.IsDefaultOrEmpty {
                    continue
                }
                for m in owner.StaticMethods {
                    if m.Parameters.Length == 1 &&
                        string.Equals(m.Name, "op_Implicit", StringComparison.Ordinal) &&
                        owner.SubstituteMemberType(m.Type) is {} substitutedReturn &&
                        MatchesTargetArray(substitutedReturn) {
                        return true
                    }
                }
            }
        }
        if DeclarationBinderHandleQueries.TryGetMetadataDefinition(stripped, out _) {
            let expectedRank = if openParamClr.IsSZArray { 1 } else { openParamClr.GetArrayRank() }
            if MemberLookupHandleQueries.HasMetadataImplicitArrayConversion(
                stripped,
                openParamClr.IsSZArray,
                expectedRank
            ) {
                return true
            }
        } else if MemberLookupHandleQueries.GetReflectionTypeOrNull(stripped, $scope.References) is {} srcClr {
            let ops = List[MethodInfo]()
            ClrOperatorResolution.CollectOperators(srcClr, "op_Implicit", ops)
            for op in ops {
                let ret = op.ReturnType
                if openParamClr.IsSZArray {
                    if ret.IsSZArray {
                        return true
                    }
                } else if ret.IsArray && !ret.IsSZArray && ret.GetArrayRank() == openParamClr.GetArrayRank() {
                    return true
                }
            }
        }
        return false
    }

    private func TryResolveImportedExtensionProperty(
        receiver BoundExpression,
        propertyName string,
        out resolved ResolvedExtensionProperty,
        out ambiguous ImmutableArray[ImportedExtensionProperty]
    ) ExtensionMemberResolutionKind {
        resolved = default(ResolvedExtensionProperty)
        ambiguous = ImmutableArray[ImportedExtensionProperty].Empty
        let rawCandidates = this.memberLookup.CollectImportedExtensionProperties(propertyName)
        if rawCandidates.Count == 0 {
            return ExtensionMemberResolutionKind.NoneFound
        }
        let receiverType = receiver.Type
        if receiverType == TypeSymbol.Error || receiverType == TypeSymbol.Void {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        let candidates = List[ImportedExtensionProperty]()
        for candidate in rawCandidates {
            let primaryAccessor = candidate.Getter ?? candidate.Setter
            if primaryAccessor == nil {
                continue
            }
            if receiverType.IsStatedNullable && !ExtensionReceiverAcceptsNullable(primaryAccessor, receiverType) {
                continue
            }
            candidates.Add(candidate)
        }
        if candidates.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if !TryProjectExtensionReceiverClrType(receiverType, out var receiverClrType) {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        // Resolve the unified getter + write-only setter pool through ClrOverloadResolution,
        // ignoring the trailing setter value parameter on write-only entries (#6335).
        let accessorMethods = List[MethodInfo](candidates.Count)
        let accessorToProp = Dictionary[MethodInfo, ImportedExtensionProperty](ReferenceEqualityComparer.Instance)
        let writeOnlySetters = HashSet[MethodBase](ReferenceEqualityComparer.Instance)
        for candidate in candidates {
            if candidate.Getter is {} candidateGetter {
                accessorMethods.Add(candidateGetter)
                accessorToProp[candidateGetter] = candidate
            } else if candidate.Setter is {} candidateSetter {
                accessorMethods.Add(candidateSetter)
                accessorToProp[candidateSetter] = candidate
                writeOnlySetters.Add(candidateSetter)
            }
        }
        if accessorMethods.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        let outcome = ResolveSingleReceiverExtensionMethods(
            receiver,
            receiverType,
            receiverClrType,
            accessorMethods,
            writeOnlySetters,
            out var bestAccessor,
            out var symbolicTypeArgs,
            out var ambiguousMethods
        )
        if outcome == ExtensionMemberResolutionKind.Ambiguous {
            let ambBuilder = ImmutableArray.CreateBuilder[ImportedExtensionProperty](ambiguousMethods.Length)
            for m in ambiguousMethods {
                let openMethod = OpenExtensionMethodDefinition(m)
                if accessorToProp.TryGetValue(openMethod, out var prop) || accessorToProp.TryGetValue(m, out prop) {
                    ambBuilder.Add(prop)
                }
            }
            ambiguous = ambBuilder.MoveToImmutable()
            return ExtensionMemberResolutionKind.Ambiguous
        }
        if outcome != ExtensionMemberResolutionKind.Resolved || bestAccessor == nil {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        let openBest = OpenExtensionMethodDefinition(bestAccessor)
        if !accessorToProp.TryGetValue(openBest, out var matchedProp) &&
            !accessorToProp.TryGetValue(bestAccessor, out matchedProp) {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if writeOnlySetters.Contains(openBest) {
            let visibleSetter = if this.memberLookup.GetVisibleExtensionSetter(matchedProp) != nil {
                bestAccessor
            } else {
                default(MethodInfo?)
            }
            resolved = ResolvedExtensionProperty(matchedProp, nil, visibleSetter, symbolicTypeArgs)
            return ExtensionMemberResolutionKind.Resolved
        }
        let visibleGetter = if this.memberLookup.GetVisibleExtensionGetter(matchedProp) != nil {
            bestAccessor
        } else {
            default(MethodInfo?)
        }
        let visibleSetter = CloseSiblingAccessor(
            this.memberLookup.GetVisibleExtensionSetter(matchedProp),
            bestAccessor,
            symbolicTypeArgs
        )
        resolved = ResolvedExtensionProperty(matchedProp, visibleGetter, visibleSetter, symbolicTypeArgs)
        return ExtensionMemberResolutionKind.Resolved
    }

    private func TryResolveImportedExtensionIndexer(
        target BoundExpression,
        boundIndices ImmutableArray[BoundExpression],
        out resolved ResolvedExtensionIndexer,
        out resolvedArguments ImmutableArray[BoundExpression]
    ) ExtensionMemberResolutionKind {
        resolved = default(ResolvedExtensionIndexer)
        resolvedArguments = boundIndices
        let rawCandidates = this.memberLookup.CollectImportedExtensionIndexers()
        if rawCandidates.Count == 0 {
            return ExtensionMemberResolutionKind.NoneFound
        }
        let receiverType = target.Type
        if receiverType == TypeSymbol.Error || receiverType == TypeSymbol.Void {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        let candidates = List[ImportedExtensionIndexer]()
        for candidate in rawCandidates {
            let primaryAccessor = candidate.Getter ?? candidate.Setter
            if primaryAccessor == nil {
                continue
            }
            if receiverType.IsStatedNullable && !ExtensionReceiverAcceptsNullable(primaryAccessor, receiverType) {
                continue
            }
            let primaryParams = primaryAccessor.GetParameters()
            let hasParams = candidate.IndexParameterCount > 0 &&
                candidate.IndexParameterCount < primaryParams.Length &&
                ClrOverloadResolution.IsParamsArrayParameter(primaryParams[candidate.IndexParameterCount])
            if !hasParams && boundIndices.Length > candidate.IndexParameterCount {
                continue
            }
            let requiredTailEnd = if hasParams {
                candidate.IndexParameterCount - 1
            } else {
                candidate.IndexParameterCount
            }
            var hasRequiredOmitted = false
            for var k = boundIndices.Length; k < requiredTailEnd; k++ {
                let paramPos = 1 + k
                if paramPos >= primaryParams.Length || !primaryParams[paramPos].IsOptional {
                    hasRequiredOmitted = true
                    break
                }
            }
            if hasRequiredOmitted {
                continue
            }
            candidates.Add(candidate)
        }
        if candidates.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if !TryProjectExtensionReceiverClrType(receiverType, out var projectedReceiverClr) {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        let receiverClrType Type = projectedReceiverClr
        // Resolve the unified getter + write-only setter pool through ClrOverloadResolution so
        // optional-parameter, constant-narrowing, numeric, reference, and generic tie-breakers stay shared (#6335).
        let accessorMethods = List[MethodInfo](candidates.Count)
        let accessorToIndexer = Dictionary[MethodInfo, ImportedExtensionIndexer](ReferenceEqualityComparer.Instance)
        let writeOnlySetters = HashSet[MethodBase](ReferenceEqualityComparer.Instance)
        for candidate in candidates {
            if candidate.Getter is {} candidateGetter {
                accessorMethods.Add(candidateGetter)
                accessorToIndexer[candidateGetter] = candidate
            } else if candidate.Setter is {} candidateSetter {
                accessorMethods.Add(candidateSetter)
                accessorToIndexer[candidateSetter] = candidate
                writeOnlySetters.Add(candidateSetter)
            }
        }
        if accessorMethods.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        let argTypes = [boundIndices.Length + 1]Type?
        argTypes[0] = receiverClrType
        for var i = 0; i < boundIndices.Length; i++ {
            if boundIndices[i] is BoundDefaultExpression{Type: var defType} && defType == TypeSymbol.Error {
                argTypes[i + 1] = ClrOverloadResolution.DefaultLiteralArgumentType
                continue
            }
            var t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(boundIndices[i].Type)
            if t == nil && boundIndices[i].Type != TypeSymbol.Null {
                if !MemberLookup.TryProjectErasedClrType(boundIndices[i].Type, $scope.References, out t) {
                    t = $scope.References!!.GetCoreType("System.Object")
                }
            }
            argTypes[i + 1] = t
        }
        let symbolicArgs = MemberLookup.BuildSymbolicArgTypeVector(
            receiverType,
            ImmutableArray.CreateRange(boundIndices.Select((arg BoundExpression) -> arg.Type))
        )
        let trailingIgnored = MakeWriteOnlyTrailingParameterIgnore(writeOnlySetters)
        let receiverAndArgClassifier = MakeExtensionReceiverAndArgumentClassifier(
            target,
            receiverType,
            boundIndices,
            argumentOffset: 1
        )
        let ResolvePool = func() ClrOverloadResolution.Result[MethodInfo] {
            return ClrOverloadResolution.Resolve(
                accessorMethods,
                argTypes,
                explicitTypeArgs: nil,
                $scope.References!!.MapClrTypeToReferences,
                recoverTypeArgSymbols: (method MethodInfo, isExpanded bool) -> MemberLookup.BuildSymbolicMethodTypeArgs(
                    method,
                    default(ImmutableArray[TypeSymbol]),
                    symbolicArgs,
                    isExpanded,
                    trailingParameterCountToIgnore: trailingIgnored(method)
                ),
                constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(boundIndices, argumentOffset: 1),
                erasedArgumentMismatchCheck: (index int32, targetClr Type) -> if index == 0 {
                    IsErasedArgumentApplicabilityMismatch(receiverType, targetClr)
                } else {
                    IsErasedArgumentApplicabilityMismatch(boundIndices[index - 1].Type, targetClr)
                },
                symbolicArgTypes: symbolicArgs,
                symbolicArgumentConversionClassifier: receiverAndArgClassifier,
                trailingParameterCountToIgnore: trailingIgnored,
                boundArguments: boundIndices,
                boundArgumentOffset: 1
            )
        }
        var resolution = ResolvePool()
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.NoneApplicable &&
            receiverType.IsStatedNullable &&
            NullableLifting.GetEffectiveClrType(receiverType) is {} liftedReceiverClr &&
            !ClrTypeUtilities.AreSame(liftedReceiverClr, receiverClrType) {
            argTypes[0] = liftedReceiverClr
            let liftedRes = ResolvePool()
            if liftedRes.Outcome != ClrOverloadResolution.ResolutionOutcome.NoneApplicable {
                resolution = liftedRes
            } else {
                argTypes[0] = receiverClrType
            }
        }
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
            return ExtensionMemberResolutionKind.Ambiguous
        }
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved &&
            resolution.Best is {} bestAccessor {
            let openBest = OpenExtensionMethodDefinition(bestAccessor)
            if accessorToIndexer.TryGetValue(openBest, out var matchedIndexer) ||
                accessorToIndexer.TryGetValue(bestAccessor, out matchedIndexer) {
                let methodTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                    bestAccessor,
                    default(ImmutableArray[TypeSymbol]),
                    symbolicArgs,
                    resolution.IsExpanded,
                    trailingParameterCountToIgnore: trailingIgnored(bestAccessor)
                )
                if writeOnlySetters.Contains(openBest) {
                    let visSetter = if this.memberLookup.GetVisibleExtensionIndexerSetter(matchedIndexer) != nil {
                        bestAccessor
                    } else {
                        default(MethodInfo?)
                    }
                    resolved = ResolvedExtensionIndexer(
                        matchedIndexer,
                        nil,
                        visSetter,
                        methodTypeArgs,
                        resolution.IsExpanded
                    )
                    resolvedArguments = boundIndices
                    return ExtensionMemberResolutionKind.Resolved
                }
                let visGetter = if this.memberLookup.GetVisibleExtensionIndexerGetter(matchedIndexer) != nil {
                    bestAccessor
                } else {
                    default(MethodInfo?)
                }
                let visSetter = CloseSiblingAccessor(
                    this.memberLookup.GetVisibleExtensionIndexerSetter(matchedIndexer),
                    bestAccessor,
                    methodTypeArgs
                )
                resolved = ResolvedExtensionIndexer(
                    matchedIndexer,
                    visGetter,
                    visSetter,
                    methodTypeArgs,
                    resolution.IsExpanded
                )
                resolvedArguments = boundIndices
                return ExtensionMemberResolutionKind.Resolved
            }
        }
        return ExtensionMemberResolutionKind.NoneApplicable
    }

    private func ResolveSingleReceiverExtensionMethods(
        receiver BoundExpression,
        receiverType TypeSymbol,
        receiverClrType Type,
        candidates List[MethodInfo],
        writeOnlySetters HashSet[MethodBase],
        out best MethodInfo?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol?],
        out ambiguous ImmutableArray[MethodInfo]
    ) ExtensionMemberResolutionKind {
        best = nil
        symbolicTypeArgs = default(ImmutableArray[TypeSymbol?])
        ambiguous = ImmutableArray[MethodInfo].Empty
        // Keep the concrete receiver for shared ranking; project per candidate only if erased resolution fails (#6335).
        let argTypes = []Type? {receiverClrType}
        let symbolicArgs = ImmutableArray.Create(receiverType)
        let trailingIgnored = MakeWriteOnlyTrailingParameterIgnore(writeOnlySetters)
        let receiverClassifier = MakeExtensionReceiverAndArgumentClassifier(
            receiver,
            receiverType,
            default(ImmutableArray[BoundExpression]),
            argumentOffset: 1
        )
        let ResolveOnce = func() ClrOverloadResolution.Result[MethodInfo] {
            return ClrOverloadResolution.Resolve(
                candidates,
                argTypes,
                explicitTypeArgs: nil,
                $scope.References!!.MapClrTypeToReferences,
                recoverTypeArgSymbols: (method MethodInfo, isExpanded bool) -> MemberLookup.BuildSymbolicMethodTypeArgs(
                    method,
                    default(ImmutableArray[TypeSymbol]),
                    symbolicArgs,
                    isExpanded,
                    trailingParameterCountToIgnore: trailingIgnored(method)
                ),
                structuralProjectionArgumentCheck: (index int32, target Type) -> index == 0 &&
                    (
                        ClrTypeUtilities.IsAssignableByName(target, argTypes[0]) ||
                            Conversion
                                .ClassifyNonStructural(
                                    receiverType,
                                    TypeSymbol.FromClrTypeWithoutNullability(
                                        target,
                                        NullabilityFreeReason.IdentityComparison
                                    )
                                )
                                .IsImplicit
                    ),
                erasedArgumentMismatchCheck: (index int32, target Type) -> index == 0 &&
                    IsErasedArgumentApplicabilityMismatch(receiverType, target),
                symbolicArgTypes: symbolicArgs,
                symbolicArgumentConversionClassifier: receiverClassifier,
                trailingParameterCountToIgnore: trailingIgnored
            )
        }
        var resolution = ResolveOnce()
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.NoneApplicable &&
            receiverType.IsStatedNullable &&
            NullableLifting.GetEffectiveClrType(receiverType) is {} liftedReceiverClr &&
            !ClrTypeUtilities.AreSame(liftedReceiverClr, receiverClrType) {
            argTypes[0] = liftedReceiverClr
            let liftedResolution = ResolveOnce()
            if liftedResolution.Outcome != ClrOverloadResolution.ResolutionOutcome.NoneApplicable {
                resolution = liftedResolution
            } else {
                argTypes[0] = receiverClrType
            }
        }
        // Per-candidate hierarchy projection fallback for erased symbolic receivers (e.g. generic over source types).
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.NoneApplicable &&
            receiverType is ImportedTypeSymbol symbolicReceiver {
            let projectedMatches = List[(Open MethodInfo, Closed MethodInfo, ParamType Type)]()
            for candidate in candidates {
                let ps = candidate.GetParameters()
                if ps.Length == 0 {
                    continue
                }
                let p0 = UnwrapByRefClrType(ps[0].ParameterType)
                if !p0.IsGenericType {
                    continue
                }
                let openP0 = if p0.IsGenericTypeDefinition { p0 } else { p0.GetGenericTypeDefinition() }
                if !MemberLookup.TryProjectConstructedHierarchyClrType(
                    symbolicReceiver,
                    openP0,
                    out var projectedReceiver,
                    $scope.References
                ) ||
                    projectedReceiver == nil {
                    continue
                }
                let singleRes = ClrOverloadResolution.Resolve(
                    List[MethodInfo]{candidate},
                    []Type? {projectedReceiver},
                    explicitTypeArgs: nil,
                    $scope.References!!.MapClrTypeToReferences,
                    recoverTypeArgSymbols: (
                        method MethodInfo,
                        isExpanded bool
                    ) -> MemberLookup.BuildSymbolicMethodTypeArgs(
                        method,
                        default(ImmutableArray[TypeSymbol]),
                        symbolicArgs,
                        isExpanded
                    ),
                    symbolicArgTypes: symbolicArgs,
                    symbolicArgumentConversionClassifier: receiverClassifier,
                    trailingParameterCountToIgnore: trailingIgnored
                )
                if singleRes.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved &&
                    singleRes.Best is {} closed {
                    let closedParam = UnwrapByRefClrType(closed.GetParameters()[0].ParameterType)
                    projectedMatches.Add((candidate, closed, closedParam))
                }
            }
            if projectedMatches.Count == 1 {
                best = projectedMatches[0].Closed
                symbolicTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                    best,
                    default(ImmutableArray[TypeSymbol]),
                    symbolicArgs,
                    isExpanded: false
                )
                return ExtensionMemberResolutionKind.Resolved
            }
            if projectedMatches.Count > 1 {
                var bestIdx = -1
                for var i = 0; i < projectedMatches.Count; i++ {
                    var betterThanAll = true
                    for var j = 0; j < projectedMatches.Count; j++ {
                        if i == j {
                            continue
                        }
                        if !IsBetterProjectedSingleReceiverMatch(
                            projectedMatches[i].Open,
                            projectedMatches[i].ParamType,
                            projectedMatches[j].Open,
                            projectedMatches[j].ParamType,
                            receiverClrType
                        ) {
                            betterThanAll = false
                            break
                        }
                    }
                    if betterThanAll {
                        bestIdx = i
                        break
                    }
                }
                if bestIdx >= 0 {
                    best = projectedMatches[bestIdx].Closed
                    symbolicTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                        best,
                        default(ImmutableArray[TypeSymbol]),
                        symbolicArgs,
                        isExpanded: false
                    )
                    return ExtensionMemberResolutionKind.Resolved
                }
                let ambBuilder = ImmutableArray.CreateBuilder[MethodInfo](projectedMatches.Count)
                for m in projectedMatches {
                    ambBuilder.Add(m.Closed)
                }
                ambiguous = ambBuilder.MoveToImmutable()
                return ExtensionMemberResolutionKind.Ambiguous
            }
        }
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
            ambiguous = resolution.Ambiguous
            return ExtensionMemberResolutionKind.Ambiguous
        }
        if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved || resolution.Best is not{} winner {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        best = winner
        symbolicTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
            winner,
            default(ImmutableArray[TypeSymbol]),
            symbolicArgs,
            resolution.IsExpanded
        )
        return ExtensionMemberResolutionKind.Resolved
    }

    private func TryResolveImportedStaticExtensionProperty(
        classSymbol ImportedClassSymbol,
        propertyName string,
        out resolved ResolvedExtensionProperty,
        out ambiguous ImmutableArray[ImportedExtensionProperty]
    ) ExtensionMemberResolutionKind {
        resolved = default(ResolvedExtensionProperty)
        ambiguous = ImmutableArray[ImportedExtensionProperty].Empty
        let rawCandidates = this.memberLookup.CollectImportedStaticExtensionProperties(propertyName)
        if rawCandidates.Count == 0 {
            return ExtensionMemberResolutionKind.NoneFound
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let matches = List[(Resolved ResolvedExtensionProperty, OpenReceiverPattern Type, ClosedReceiverType Type)]()
        for candidate in rawCandidates {
            if !TryMatchStaticExtensionReceiver(
                candidate.GroupingType,
                candidate.MarkerMethod,
                classSymbol.ClassType,
                targetType,
                out var clrTypeArgs,
                out var symbolicTypeArgs,
                out var openReceiverPattern,
                out var closedReceiverClr
            ) {
                continue
            }
            var closedGetter MethodInfo? = nil
            var closedSetter MethodInfo? = nil
            let visGetter = this.memberLookup.GetVisibleExtensionGetter(candidate)
            let visSetter = this.memberLookup.GetVisibleExtensionSetter(candidate)
            if visGetter != nil {
                if !TryCloseGenericMethodChecked(visGetter, clrTypeArgs, symbolicTypeArgs, out closedGetter) {
                    continue
                }
            }
            if visSetter != nil {
                if !TryCloseGenericMethodChecked(visSetter, clrTypeArgs, symbolicTypeArgs, out closedSetter) {
                    continue
                }
            }
            if closedGetter == nil && closedSetter == nil {
                continue
            }
            matches.Add(
                (
                    ResolvedExtensionProperty(candidate, closedGetter, closedSetter, symbolicTypeArgs),
                    openReceiverPattern,
                    closedReceiverClr
                )
            )
        }
        if matches.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if matches.Count > 1 {
            // Rank static extension property matches by closed receiver conversion and pattern specificity (#6335).
            var bestIdx = -1
            for var i = 0; i < matches.Count; i++ {
                var betterThanAll = true
                for var j = 0; j < matches.Count; j++ {
                    if i == j {
                        continue
                    }
                    if CompareStaticExtensionReceiverSpecificity(
                        matches[i].Resolved.Property.GroupingType,
                        matches[i].OpenReceiverPattern,
                        matches[i].ClosedReceiverType,
                        matches[j].Resolved.Property.GroupingType,
                        matches[j].OpenReceiverPattern,
                        matches[j].ClosedReceiverType,
                        classSymbol.ClassType
                    ) >= 0 {
                        betterThanAll = false
                        break
                    }
                }
                if betterThanAll {
                    bestIdx = i
                    break
                }
            }
            if bestIdx >= 0 {
                resolved = matches[bestIdx].Resolved
                return ExtensionMemberResolutionKind.Resolved
            }
            let ambBuilder = ImmutableArray.CreateBuilder[ImportedExtensionProperty](matches.Count)
            for match_ in matches {
                ambBuilder.Add(match_.Resolved.Property)
            }
            ambiguous = ambBuilder.MoveToImmutable()
            return ExtensionMemberResolutionKind.Ambiguous
        }
        resolved = matches[0].Resolved
        return ExtensionMemberResolutionKind.Resolved
    }

    private func TryProjectExtensionReceiverClrType(
        receiverType TypeSymbol,
        @NotNullWhen(true) out receiverClrType Type?
    ) bool {
        receiverClrType = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            receiverType,
            $scope.References,
            allowSymbolicErasure: true
        )
        if receiverClrType == nil {
            if !MemberLookup.TryProjectErasedClrType(receiverType, $scope.References, out receiverClrType) {
                return false
            }
        }
        if receiverType is ImportedTypeSymbol symbolicImported &&
            symbolicImported.OpenDefinition != nil &&
            !symbolicImported.TypeArguments.IsDefaultOrEmpty {
            let reified Type? = symbolicImported.ReifyClosedClrType()
            if reified != nil && !reified.ContainsGenericParameters {
                receiverClrType = reified
            }
        }
        if receiverType is StructSymbol{IsClass: true} userClass &&
            (receiverClrType == nil || receiverClrType.IsSameAs(typeof(object))) &&
            TryProjectUserClassReceiverInterface(userClass, out var receiverIface) {
            receiverClrType = receiverIface
        }
        return receiverClrType != nil
    }

    /// ADR-0186 / ADR-0193: a stated-nullable receiver (`T?`) matches only an extension whose receiver parameter
    /// explicitly accepts `nil` (`Nullable<V>` or `[Nullable(2)]` reference type).
    private func ExtensionReceiverAcceptsNullable(method MethodInfo, receiverType TypeSymbol) bool {
        let openMethod = if method.IsGenericMethod && !method.IsGenericMethodDefinition {
            method.GetGenericMethodDefinition()
        } else {
            method
        }
        let openParams = openMethod.GetParameters()
        if openParams.Length == 0 {
            return false
        }
        let param0 = openParams[0]
        let unwrappedClr = UnwrapByRefClrType(param0.ParameterType)
        if NullableLifting.IsValueTypeNullableClr(unwrappedClr) {
            return true
        }
        if receiverType.TryGetStatedNullableUnderlying(out var receiverUnderlying) &&
            MemberLookupHandleQueries.IsImportedValueType(receiverUnderlying) {
            return false
        }
        return ClrNullability.GetParameterDeclaredState(param0) == ClrNullabilityState.Annotated
    }

    /// Matches a static extension property or method against [`receiverType`](paramref) for
    /// SemanticModel member enumeration, verifying generic constraints and returning substituted
    /// block type arguments (#6335).
    internal func TryMatchStaticExtensionMemberForLookup(
        groupingType Type,
        markerMethod MethodInfo,
        implementation MethodInfo,
        receiverType TypeSymbol,
        out closedOrOpenMethod MethodInfo?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol?]
    ) bool {
        closedOrOpenMethod = nil
        symbolicTypeArgs = default(ImmutableArray[TypeSymbol?])
        // Issue #6388: unwrap platform and reference-type nullability while keeping value-type `Nullable<T>` intact.
        let unwrapped = receiverType.StripTopLevelReferenceNullability()
        var targetClrType Type? = nil
        if NullableLifting.IsAnyValueTypeNullable(unwrapped) {
            let valueUnderlying = unwrapped.UnwrapAnyNullability()
            if $scope.References != nil &&
                NullableLifting.TryConstructNullable(
                    $scope.References!!,
                    MemberLookupHandleQueries.GetReflectionTypeOrNull(valueUnderlying, $scope.References),
                    out var constructedNullable
                ) {
                targetClrType = constructedNullable
            } else {
                targetClrType = NullableLifting.GetEffectiveClrType(unwrapped)
            }
            // Source-defined structs, source-defined enums, and `T : struct` type parameters have no
            // CLR `Type` yet; use a structural `Nullable<int32>` carrier for pattern unification while
            // `UnifyStaticExtensionSymbolicPattern` binds the real symbolic underlying type (#6388).
            if targetClrType == nil {
                if $scope.References != nil &&
                    NullableLifting.TryConstructNullable(
                        $scope.References!!,
                        typeof(int32),
                        out var placeholderNullable
                    ) {
                    targetClrType = placeholderNullable
                } else {
                    targetClrType = typeof(Nullable[int32])
                }
            }
            if targetClrType == nil {
                return false
            }
        } else if !TryProjectExtensionReceiverClrType(unwrapped, out targetClrType) || targetClrType == nil {
            return false
        }
        if !TryMatchStaticExtensionReceiver(
            groupingType,
            markerMethod,
            targetClrType,
            unwrapped,
            out var blockClrArgs,
            out var blockSymbolicArgs,
            out _,
            out _
        ) {
            return false
        }
        let groupingArity = blockClrArgs.Length
        let implArity = if implementation.IsGenericMethodDefinition {
            implementation.GetGenericArguments().Length
        } else {
            0
        }
        if groupingArity == 0 {
            closedOrOpenMethod = implementation
            return true
        }
        if implArity == groupingArity {
            if TryCloseGenericMethodChecked(implementation, blockClrArgs, blockSymbolicArgs, out var closedImpl) {
                closedOrOpenMethod = closedImpl
                symbolicTypeArgs = blockSymbolicArgs
                return true
            }
            // If symbolic constraints pass (e.g. source struct implementing `IDisposable` with a
            // placeholder CLR `int32` arg) and only CLR `MakeGenericMethod` rejected the placeholder,
            // surface the open method with exact symbolic type arguments (#6388).
            if ClrOverloadResolution.SatisfiesGenericConstraints(implementation, blockClrArgs, blockSymbolicArgs) {
                closedOrOpenMethod = implementation
                symbolicTypeArgs = blockSymbolicArgs
                return true
            }
            return false
        }
        if implArity > groupingArity {
            if !ClrOverloadResolution.SatisfiesGenericTypeConstraints(groupingType, blockClrArgs, blockSymbolicArgs) {
                return false
            }
            let padded = ImmutableArray.CreateBuilder[TypeSymbol?](implArity)
            for var i = 0; i < groupingArity; i++ {
                padded.Add(blockSymbolicArgs[i])
            }
            for var i = groupingArity; i < implArity; i++ {
                padded.Add(nil)
            }
            closedOrOpenMethod = implementation
            symbolicTypeArgs = padded.MoveToImmutable()
            return true
        }
        return false
    }

    private func TryMatchStaticExtensionReceiver(
        groupingType Type,
        markerMethod MethodInfo,
        targetClrType Type,
        targetType TypeSymbol,
        out inferredClrArgs []Type,
        out inferredSymbolicArgs ImmutableArray[TypeSymbol?],
        out openReceiverPattern Type,
        out closedReceiverClr Type
    ) bool {
        inferredClrArgs = Array.Empty[Type]()
        inferredSymbolicArgs = default(ImmutableArray[TypeSymbol?])
        openReceiverPattern = targetClrType
        closedReceiverClr = targetClrType
        let markerParams = markerMethod.GetParameters()
        if markerParams.Length != 1 {
            return false
        }
        let pattern = UnwrapByRefClrType(markerParams[0].ParameterType)
        openReceiverPattern = pattern
        let arity = if groupingType.IsGenericTypeDefinition { groupingType.GetGenericArguments().Length } else { 0 }
        if arity == 0 {
            // Erased nullable value types (source struct/enum/`T : struct`) use a placeholder
            // `Nullable<int32>` carrier and must never match concrete `Nullable<ConcreteClr>` blocks (#6388).
            if targetType.TryGetValueNullableUnderlying(out var targetNullUnderlying) &&
                !MemberLookupHandleQueries.HasImportedClrMemberSurface(targetNullUnderlying) &&
                NullableLifting.IsValueTypeNullableClr(pattern) {
                return false
            }
            // Static extension blocks match via identity or implicit reference/interface/boxing inheritance,
            // validated symbolically so object-erased source type arguments cannot match concrete `object` slots (#6335).
            // Never allow `T` to match `Nullable<T>` via `Type.IsAssignableFrom` (#6388).
            if (
                ClrTypeUtilities.AreSame(pattern, targetClrType) ||
                    (
                        !NullableLifting.IsValueTypeNullableClr(pattern) &&
                            ClrTypeUtilities.IsAssignableByName(pattern, targetClrType)
                    )
            ) &&
                !IsErasedArgumentApplicabilityMismatch(targetType, pattern, requireImplicit: true) {
                closedReceiverClr = pattern
                return true
            }
            return false
        }
        let clrBindings = [arity]Type?
        if !TryUnifyStaticExtensionPatternThroughHierarchy(pattern, targetClrType, clrBindings) {
            return false
        }
        let finalizedClr = [arity]Type
        for var i = 0; i < arity; i++ {
            if clrBindings[i] is not{} bound {
                return false
            }
            finalizedClr[i] = $scope.References!!.MapClrTypeToReferences(bound) ?? bound
        }
        let symbolicBindings = [arity]TypeSymbol?
        if !UnifyStaticExtensionSymbolicPattern(pattern, targetType, symbolicBindings) {
            return false
        }
        if pattern.IsGenericType {
            let pDef = if pattern.IsGenericTypeDefinition { pattern } else { pattern.GetGenericTypeDefinition() }
            let pArgs = pattern.GetGenericArguments()
            var hasMissing = false
            for slot in symbolicBindings {
                if slot == nil {
                    hasMissing = true
                    break
                }
            }
            if hasMissing {
                let hierarchyArgs = MemberLookup
                    .EnumerateConstructedTypeArgumentsThroughHierarchy(targetType, pDef)
                    .ToList()
                if hierarchyArgs.Count == 1 && hierarchyArgs[0].Length == pArgs.Length {
                    for var i = 0; i < pArgs.Length; i++ {
                        if !UnifyStaticExtensionSymbolicPattern(pArgs[i], hierarchyArgs[0][i], symbolicBindings) {
                            return false
                        }
                    }
                }
            }
        }
        let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](arity)
        for var i = 0; i < arity; i++ {
            symBuilder.Add(
                symbolicBindings[i] ??
                    TypeSymbol.FromClrTypeWithoutNullability(finalizedClr[i], NullabilityFreeReason.TypeStructure)
            )
        }
        inferredClrArgs = finalizedClr
        inferredSymbolicArgs = symBuilder.MoveToImmutable()
        closedReceiverClr = SubstituteStaticExtensionPatternClr(pattern, finalizedClr)
        return true
    }

    private func TryUnifyStaticExtensionPatternThroughHierarchy(
        pattern Type,
        targetClrType Type,
        bindings []Type?
    ) bool {
        if UnifyStaticExtensionPattern(pattern, targetClrType, bindings) {
            return true
        }
        if pattern.IsGenericParameter {
            return false
        }
        // Walk base classes from most-derived to System.Object.
        var cur Type? = ClrTypeUtilities.SafeGetBaseType(targetClrType)
        while cur != nil {
            Array.Clear(bindings, 0, bindings.Length)
            if UnifyStaticExtensionPattern(pattern, cur, bindings) {
                return true
            }
            cur = ClrTypeUtilities.SafeGetBaseType(cur)
        }
        // Check implemented interfaces, requiring a unique consistent binding across all matching interfaces.
        let patternDef = if pattern.IsGenericType && !pattern.IsGenericTypeDefinition {
            pattern.GetGenericTypeDefinition()
        } else {
            pattern
        }
        if patternDef.IsInterface {
            var uniqueBindings []?Type? = nil
            for iface in ClrTypeUtilities.SafeGetInterfaces(targetClrType) {
                let trial = [bindings.Length]Type?
                if !UnifyStaticExtensionPattern(pattern, iface, trial) {
                    continue
                }
                if uniqueBindings == nil {
                    uniqueBindings = trial
                } else {
                    for var i = 0; i < trial.Length; i++ {
                        if trial[i] == nil ||
                            uniqueBindings[i] == nil ||
                            !ClrTypeUtilities.AreSame(trial[i], uniqueBindings[i]) {
                            return false
                        }
                    }
                }
            }
            if uniqueBindings != nil {
                Array.Copy(uniqueBindings, bindings, bindings.Length)
                return true
            }
        }
        return false
    }

    private func SubstituteStaticExtensionPatternClr(pattern Type, bindings []Type) Type {
        if pattern.IsGenericParameter && pattern.DeclaringMethod == nil {
            let pos = pattern.GenericParameterPosition
            if pos >= 0 && pos < bindings.Length {
                return bindings[pos]
            }
            return pattern
        }
        if pattern.IsArray && pattern.GetElementType() is {} elem {
            let substElem = SubstituteStaticExtensionPatternClr(elem, bindings)
            return if pattern.IsSZArray {
                substElem.MakeArrayType()
            } else {
                substElem.MakeArrayType(pattern.GetArrayRank())
            }
        }
        if pattern.IsGenericType {
            let def = if pattern.IsGenericTypeDefinition { pattern } else { pattern.GetGenericTypeDefinition() }
            let args = pattern.GetGenericArguments()
            let subst = [args.Length]Type
            for var i = 0; i < args.Length; i++ {
                subst[i] = SubstituteStaticExtensionPatternClr(args[i], bindings)
            }
            try {
                return def.MakeGenericType(subst)
            } catch (Exception) {
                return pattern
            }
        }
        return pattern
    }

    private func UnifyStaticExtensionPattern(pattern Type, actual Type, bindings []Type?) bool {
        if pattern.IsGenericParameter && pattern.DeclaringMethod == nil {
            let pos = pattern.GenericParameterPosition
            if pos < 0 || pos >= bindings.Length {
                return false
            }
            if bindings[pos] is {} existing {
                return ClrTypeUtilities.AreSame(existing, actual)
            }
            bindings[pos] = actual
            return true
        }
        if pattern.IsArray || actual.IsArray {
            return pattern.IsArray &&
                actual.IsArray &&
                pattern.GetArrayRank() == actual.GetArrayRank() &&
                pattern.IsSZArray == actual.IsSZArray &&
                pattern.GetElementType() is {} pe &&
                actual.GetElementType() is {} ae &&
                UnifyStaticExtensionPattern(pe, ae, bindings)
        }
        if pattern.IsGenericType || actual.IsGenericType {
            if !pattern.IsGenericType || !actual.IsGenericType {
                return false
            }
            let pDef = if pattern.IsGenericTypeDefinition { pattern } else { pattern.GetGenericTypeDefinition() }
            let aDef = if actual.IsGenericTypeDefinition { actual } else { actual.GetGenericTypeDefinition() }
            if !ClrTypeUtilities.AreSame(pDef, aDef) {
                return false
            }
            let pArgs = pattern.GetGenericArguments()
            let aArgs = actual.GetGenericArguments()
            if pArgs.Length != aArgs.Length {
                return false
            }
            for var i = 0; i < pArgs.Length; i++ {
                if !UnifyStaticExtensionPattern(pArgs[i], aArgs[i], bindings) {
                    return false
                }
            }
            return true
        }
        return ClrTypeUtilities.AreSame(pattern, actual)
    }

    private func UnifyStaticExtensionSymbolicPattern(pattern Type, actual TypeSymbol, bindings []TypeSymbol?) bool {
        if pattern.IsGenericParameter && pattern.DeclaringMethod == nil {
            let pos = pattern.GenericParameterPosition
            if pos < 0 || pos >= bindings.Length {
                return false
            }
            if bindings[pos] is {} existing {
                // Reject conflicting repeated type-parameter slots (e.g. `Pair[A, B]` vs `Pair<T, T>`) (#6335).
                return existing.Equals(actual) ||
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(existing, actual)
            }
            bindings[pos] = actual
            return true
        }
        if !pattern.ContainsGenericParameters {
            return !IsErasedArgumentApplicabilityMismatch(actual, pattern)
        }
        if pattern.IsArray && pattern.IsSZArray && pattern.GetElementType() is {} pe {
            let elemPositions = actual.GetElementPositions()
            if elemPositions.Length == 1 {
                return UnifyStaticExtensionSymbolicPattern(pe, elemPositions[0], bindings)
            }
            return true
        }
        if actual.TryGetValueNullableUnderlying(out var actualUnderlying) &&
            NullableLifting.GetValueTypeNullableUnderlyingClr(pattern) is {} patternUnderlying {
            return UnifyStaticExtensionSymbolicPattern(patternUnderlying, actualUnderlying, bindings)
        }
        if pattern.IsGenericType &&
            MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(actual) is ConstructedMetadataTypeSymbol constructed &&
            !constructed.TypeArguments.IsDefaultOrEmpty {
            let pDef = if pattern.IsGenericTypeDefinition { pattern } else { pattern.GetGenericTypeDefinition() }
            if MemberLookupHandleQueries.MetadataDefinitionMatchesReflectionType(constructed.Definition, pDef) {
                let pArgs = pattern.GetGenericArguments()
                if pArgs.Length == constructed.TypeArguments.Length {
                    for var i = 0; i < pArgs.Length; i++ {
                        if !UnifyStaticExtensionSymbolicPattern(pArgs[i], constructed.TypeArguments[i], bindings) {
                            return false
                        }
                    }
                    return true
                }
            }
        }
        if pattern.IsGenericType && actual is ImportedTypeSymbol imported && !imported.TypeArguments.IsDefaultOrEmpty {
            let pDef = if pattern.IsGenericTypeDefinition { pattern } else { pattern.GetGenericTypeDefinition() }
            let aDef Type? = imported.OpenDefinition ??
                (
                    if MemberLookupHandleQueries.TryGetLegacyClrType(imported, out var ac) && ac.IsGenericType {
                        ac.GetGenericTypeDefinition()
                    } else {
                        default(Type?)
                    }
                )
            // Only pair arguments directly when the generic definitions match; derived/reordered
            // subclasses (e.g. `Swapped<A,B> : Dictionary<B,A>`) must use hierarchy projection (#6335).
            if aDef != nil && ClrTypeUtilities.AreSame(pDef, aDef) {
                let pArgs = pattern.GetGenericArguments()
                if pArgs.Length == imported.TypeArguments.Length {
                    for var i = 0; i < pArgs.Length; i++ {
                        if !UnifyStaticExtensionSymbolicPattern(pArgs[i], imported.TypeArguments[i], bindings) {
                            return false
                        }
                    }
                }
            }
        }
        return true
    }

    private func TryReportMissingUnavailableExtensionBlockMember(
        location TextLocation,
        receiverClrType Type?,
        receiverSymbol TypeSymbol,
        memberName string,
        isStatic bool,
        isProperty bool,
        callArgCount int32,
        explicitTypeArgCount int32,
        exactArityOnly bool = false
    ) bool {
        if receiverClrType == nil || string.IsNullOrEmpty(memberName) {
            return false
        }
        for holderType in this.memberLookup.GetImportedExtensionClasses() {
            let blockMembers = binderCtx.References.GetExtensionBlockMembers(holderType)
            if blockMembers.UnavailableMembers.IsEmpty {
                continue
            }
            let allowInternal = binderCtx.CanAccessInternalMembers(holderType.Assembly)
            for member in blockMembers.UnavailableMembers {
                if member.IsStatic != isStatic || member.IsProperty != isProperty {
                    continue
                }
                if !ClrTypeUtilities.EmittedMemberNameMatches(member.SkeletonMember, memberName) {
                    continue
                }
                let isAccessible = if member.SkeletonMember is MethodInfo skeletonMethod {
                    ClrMemberVisibility.IsVisible(skeletonMethod, allowInternal)
                } else if member.SkeletonMember is PropertyInfo skeletonProp {
                    ClrMemberVisibility.IsVisible(skeletonProp, allowInternal)
                } else {
                    false
                }
                if !isAccessible {
                    continue
                }
                if !TryMatchStaticExtensionReceiver(
                    member.GroupingType,
                    member.MarkerMethod,
                    receiverClrType,
                    receiverSymbol,
                    out _,
                    out _,
                    out _,
                    out _
                ) {
                    continue
                }
                if MissingAssemblyReferenceInspector.TryFindMissingExtensionBlockMemberReference(
                    member,
                    $scope.References,
                    callArgCount,
                    explicitTypeArgCount,
                    exactArityOnly,
                    out var missingExtBlockMember
                ) {
                    Diagnostics.ReportMissingAssemblyReference(
                        location,
                        missingExtBlockMember.TypeName,
                        missingExtBlockMember.AssemblyName
                    )
                    return true
                }
            }
        }
        return false
    }

    private func StaticExtensionArityAcceptsCall(impl MethodInfo, argCount int32) bool {
        try {
            let ps = impl.GetParameters()
            return ClrOverloadResolution.CandidateArityAcceptsCall(ps, 0, argCount, expanded: false) ||
                ClrOverloadResolution.CandidateArityAcceptsCall(ps, 0, argCount, expanded: true)
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return true
        }
    }

    private func TryCloseGenericMethodChecked(
        method MethodInfo,
        typeArguments []Type,
        symbolicTypeArguments ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out closed MethodInfo?,
        missingArgHierarchy ClrOverloadResolution.MissingArgHierarchyBox? = nil
    ) bool {
        closed = nil
        if !method.IsGenericMethodDefinition {
            closed = method
            return true
        }
        if typeArguments.Length != method.GetGenericArguments().Length {
            return false
        }
        // MetadataLoadContext.MakeGenericMethod skips constraint checks; enforce them explicitly (#6335).
        if !ClrOverloadResolution.SatisfiesGenericConstraints(
            method,
            typeArguments,
            symbolicTypeArguments,
            missingArgHierarchy: missingArgHierarchy
        ) {
            return false
        }
        try {
            closed = method.MakeGenericMethod(typeArguments)
            return true
        } catch (ex Exception) when ex is ArgumentException ||
            ex is NotSupportedException ||
            ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
    }

    private func CloseSiblingAccessor(
        sibling MethodInfo?,
        referenceClosed MethodInfo,
        symbolicTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
    ) MethodInfo? {
        if sibling == nil {
            return nil
        }
        if !sibling.IsGenericMethodDefinition {
            return sibling
        }
        if !referenceClosed.IsGenericMethod {
            return nil
        }
        return if TryCloseGenericMethodChecked(
            sibling,
            referenceClosed.GetGenericArguments(),
            symbolicTypeArguments,
            out var closed
        ) {
            closed
        } else {
            nil
        }
    }

    private func BuildExtensionPropertyGetterCall(
        receiver BoundExpression,
        property ImportedExtensionProperty,
        closedGetter MethodInfo,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        location TextLocation,
        syntax SyntaxNode?,
        autoDereference bool = true
    ) BoundExpression {
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        if !TryPrepareExtensionReceiverForCall(
            receiver,
            closedGetter,
            symbolicTypeArgs,
            property.Name,
            location,
            statements,
            captureForOrdering: false,
            out var preparedReceiver,
            out var receiverRefKind
        ) {
            return BoundErrorExpression(syntax)
        }
        let call = BuildDirectExtensionCall(
            property.HolderType,
            closedGetter,
            symbolicTypeArgs,
            ImmutableArray.Create(preparedReceiver),
            ImmutableArray.Create(receiverRefKind),
            receiver.Type,
            syntax,
            autoDereference,
            associatedProperty: property
        )
        return if statements.Count == 0 { call } else { BoundBlockExpression(syntax, statements.ToImmutable(), call) }
    }

    private func BuildExtensionPropertySetterBlock(
        property ImportedExtensionProperty,
        closedSetter MethodInfo,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        originalReceiverType TypeSymbol,
        preparedReceiver BoundExpression,
        receiverRefKind RefKind,
        boundValue BoundExpression,
        valueType TypeSymbol,
        statements ImmutableArray[BoundStatement].Builder
    ) BoundExpression {
        let resultLocal = DeclareExtensionTemp("extPropVal", valueType, boundValue, statements)
        let resultRead = BoundVariableExpression(nil, resultLocal)
        let setterCall = BuildDirectExtensionCall(
            property.HolderType,
            closedSetter,
            symbolicTypeArgs,
            ImmutableArray.Create[BoundExpression](preparedReceiver, resultRead),
            ImmutableArray.Create(receiverRefKind, RefKind.None),
            originalReceiverType,
            syntax: nil,
            autoDereference: false,
            associatedProperty: property
        )
        statements.Add(BoundExpressionStatement(nil, setterCall))
        return BoundBlockExpression(nil, statements.ToImmutable(), resultRead)
    }

    private func BuildDirectExtensionCall(
        holderType Type,
        closedMethod MethodInfo,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        arguments ImmutableArray[BoundExpression],
        refKinds ImmutableArray[RefKind],
        receiverType TypeSymbol,
        syntax SyntaxNode?,
        autoDereference bool,
        associatedProperty ImportedExtensionProperty? = nil,
        associatedIndexer ImportedExtensionIndexer? = nil,
        isStaticExtensionMethod bool = false
    ) BoundExpression {
        let importedClass = $scope.CreateImportedClassSymbol(holderType, syntax as ExpressionSyntax)
        let mergedTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(closedMethod, symbolicTypeArgs)
        var returnType = MemberLookup.GetClrMethodReturnTypeSymbol(receiverType, closedMethod, mergedTypeArgs)
        returnType = NormalizeImportedSemanticAggregate(returnType, closedMethod)
        let function = ImportedFunctionSymbol(
            closedMethod.Name,
            importedClass,
            closedMethod,
            syntax as ExpressionSyntax,
            returnType
        )
        function.AssociatedExtensionProperty = associatedProperty
        function.AssociatedExtensionIndexer = associatedIndexer
        function.AssociatedExtensionReceiverType = receiverType
        function.IsStaticExtensionMethodCall = isStaticExtensionMethod
        let call BoundExpression = BoundImportedCallExpression(syntax, function, arguments, refKinds, symbolicTypeArgs)
        return if autoDereference { ConversionClassifier.AutoDereferenceRefReturn(call) } else { call }
    }

    /// Prepares the receiver expression for parameter 0 of an imported extension accessor.
    /// Handles `ref` (writable address), `in` (readonly address or spilled temp), and by-value conversions.
    private func TryPrepareExtensionReceiverForCall(
        receiver BoundExpression,
        closedAccessor MethodInfo,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        memberName string,
        location TextLocation,
        statements ImmutableArray[BoundStatement].Builder,
        captureForOrdering bool,
        @NotNullWhen(true) out prepared BoundExpression?,
        out refKind RefKind
    ) bool {
        prepared = nil
        refKind = RefKind.None
        let parameters = closedAccessor.GetParameters()
        if parameters.Length == 0 {
            return false
        }
        let param0 = parameters[0]
        refKind = RefCapabilities.GetParameterRefKind(param0)
        let mergedTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(closedAccessor, symbolicTypeArgs)
        var targetParamType = MemberLookup.GetClrMethodParameterTypeSymbol(
            receiver.Type,
            closedAccessor,
            0,
            mergedTypeArgs
        )
        if targetParamType is ByRefTypeSymbol byRef && param0.ParameterType.IsByRef {
            targetParamType = byRef.PointeeType
        }
        if refKind == RefKind.Ref {
            let actualPointee = if receiver.Type is ByRefTypeSymbol rb {
                rb.PointeeType
            } else if receiver is BoundAddressOfExpression addrRecv {
                ByRefStorageMatching.TryGetStorageType(addrRecv, RefKind.Ref) ?? addrRecv.Operand.Type
            } else if TryGetAddressedStorageType(
                receiver,
                out var declaredRefStorage,
                useEffectiveNullability: false
            ) &&
                declaredRefStorage != TypeSymbol.Error {
                declaredRefStorage
            } else {
                receiver.Type
            }
            if !IsExactByRefReceiverStorageMatch(actualPointee, targetParamType) {
                Diagnostics.ReportCannotAssign(location, memberName)
                return false
            }
            let recvParamSymbol = RefCapabilities.CreateParameterSymbol(param0, targetParamType, param0.Name ?? "this")
            // Accept an already-captured writable managed pointer (e.g. from BindIndexedWriteThroughChain).
            if receiver.Type is ByRefTypeSymbol && !RefCapabilities.IsReadOnlyReference(receiver) {
                let _ = conversions.CheckByRefArgumentStorage(
                    location,
                    recvParamSymbol,
                    actualPointee,
                    targetParamType,
                    receiver
                )
                prepared = receiver
                return true
            }
            if !IsLvalue(receiver) ||
                RefCapabilities.IsReadOnlyValueReference(receiver) ||
                RefCapabilities.IsReadOnlyStorage(receiver) {
                Diagnostics.ReportCannotAssign(location, memberName)
                return false
            }
            let addr BoundExpression = if receiver is BoundAddressOfExpression {
                receiver
            } else {
                BoundAddressOfExpression(receiver.Syntax, receiver, unmanaged: false, isReadOnly: false)
            }
            let _ = conversions.CheckByRefArgumentStorage(
                location,
                recvParamSymbol,
                actualPointee,
                targetParamType,
                addr
            )
            // Capture non-variable address once to prevent double evaluation in compound writes.
            if captureForOrdering && !(receiver is BoundVariableExpression) && !(receiver is BoundAddressOfExpression) {
                let addrLocal = DeclareExtensionTemp("extRefRecv", addr.Type, addr, statements)
                prepared = BoundVariableExpression(nil, addrLocal)
            } else {
                prepared = addr
            }
            return true
        }
        if RefCapabilities.IsReadOnlyParameterKind(refKind) {
            let recvParamSymbol = RefCapabilities.CreateParameterSymbol(param0, targetParamType, param0.Name ?? "this")
            if receiver.Type is ByRefTypeSymbol inByRef {
                if IsExactByRefReceiverStorageMatch(inByRef.PointeeType, targetParamType) {
                    let _ = conversions.CheckByRefArgumentStorage(
                        location,
                        recvParamSymbol,
                        inByRef.PointeeType,
                        targetParamType,
                        receiver
                    )
                    prepared = receiver
                    return true
                }
                let deref = BoundDereferenceExpression(receiver.Syntax, receiver)
                let convertedFromRef = conversions.BindConversion(location, deref, targetParamType)
                let tempFromRef = DeclareExtensionTemp("extIn", targetParamType, convertedFromRef, statements)
                prepared = BoundAddressOfExpression(
                    nil,
                    BoundVariableExpression(nil, tempFromRef),
                    unmanaged: false,
                    isReadOnly: true
                )
                return true
            }
            if receiver is BoundAddressOfExpression addrIn {
                let addrInStorage = ByRefStorageMatching.TryGetStorageType(addrIn, RefKind.In) ?? addrIn.Operand.Type
                if IsExactByRefReceiverStorageMatch(addrInStorage, targetParamType) {
                    let _ = conversions.CheckByRefArgumentStorage(
                        location,
                        recvParamSymbol,
                        addrInStorage,
                        targetParamType,
                        addrIn
                    )
                    prepared = addrIn
                    return true
                }
            }
            let inStorageType = if TryGetAddressedStorageType(
                receiver,
                out var declaredInStorage,
                useEffectiveNullability: true
            ) &&
                declaredInStorage != TypeSymbol.Error {
                declaredInStorage
            } else {
                receiver.Type
            }
            let sameType = IsExactByRefReceiverStorageMatch(inStorageType, targetParamType)
            // Keep addressable lvalues referencing their live storage (capturing address once for complex lvalues);
            // spill a value temp only for rvalues or when a conversion is required (#6335).
            if sameType && IsLvalue(receiver) {
                let addr = BoundAddressOfExpression(receiver.Syntax, receiver, unmanaged: false, isReadOnly: true)
                let _ = conversions.CheckByRefArgumentStorage(
                    location,
                    recvParamSymbol,
                    inStorageType,
                    targetParamType,
                    addr
                )
                if captureForOrdering && !(receiver is BoundVariableExpression) {
                    let addrLocal = DeclareExtensionTemp("extInAddr", addr.Type, addr, statements)
                    addrLocal.IsReadOnlyManagedPointer = true
                    prepared = BoundVariableExpression(nil, addrLocal)
                } else {
                    prepared = addr
                }
                return true
            }
            let converted = if sameType {
                receiver
            } else {
                conversions.BindConversion(location, receiver, targetParamType)
            }
            let temp = DeclareExtensionTemp("extIn", targetParamType, converted, statements)
            prepared = BoundAddressOfExpression(
                nil,
                BoundVariableExpression(nil, temp),
                unmanaged: false,
                isReadOnly: true
            )
            return true
        }
        let convertedReceiver = if receiver.Type.Equals(targetParamType) {
            receiver
        } else {
            conversions.BindConversion(location, receiver, targetParamType)
        }
        // Capture mutable receivers and read-only reference aliases (`in` parameters, `let ref` aliases)
        // before evaluating RHS so RHS mutations through another alias cannot affect a by-value setter (#6335).
        let isImmutableValueVariable = convertedReceiver is BoundVariableExpression{Variable: var variable} &&
            variable.IsReadOnly &&
            variable.Type is not ByRefTypeSymbol &&
            variable is not ParameterSymbol{RefKind: not RefKind.None} &&
            variable is not LocalVariableSymbol{RefKind: not RefKind.None}
        if captureForOrdering && !isImmutableValueVariable {
            let recvTemp = DeclareExtensionTemp("extRecv", convertedReceiver.Type, convertedReceiver, statements)
            prepared = BoundVariableExpression(nil, recvTemp)
        } else {
            prepared = convertedReceiver
        }
        return true
    }

    private func AdaptPreparedReceiverForAccessor(
        sharedReceiver BoundExpression,
        sharedRefKind RefKind,
        otherAccessor MethodInfo,
        out otherRefKind RefKind
    ) BoundExpression {
        let params_ = otherAccessor.GetParameters()
        otherRefKind = if params_.Length > 0 { RefCapabilities.GetParameterRefKind(params_[0]) } else { RefKind.None }
        if otherRefKind == sharedRefKind {
            return sharedReceiver
        }
        if sharedRefKind == RefKind.Ref &&
            RefCapabilities.IsReadOnlyParameterKind(otherRefKind) &&
            sharedReceiver is BoundAddressOfExpression addr {
            return BoundAddressOfExpression(addr.Syntax, addr.Operand, unmanaged: false, isReadOnly: true)
        }
        if (sharedRefKind == RefKind.Ref || RefCapabilities.IsReadOnlyParameterKind(sharedRefKind)) &&
            otherRefKind == RefKind.None &&
            sharedReceiver is BoundAddressOfExpression addr2 {
            return addr2.Operand
        }
        return sharedReceiver
    }

    private func BindExtensionIndexerArguments(
        receiverType TypeSymbol,
        closedAccessor MethodInfo,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        boundIndices ImmutableArray[BoundExpression],
        indexLocations ImmutableArray[TextLocation],
        location TextLocation,
        indexCount int32,
        isExpanded bool,
        out refKinds ImmutableArray[RefKind],
        receiverSyntax ExpressionSyntax? = nil,
        indexSyntaxAt((int32) -> ExpressionSyntax?)? = nil
    ) ImmutableArray[BoundExpression] {
        let parameters = closedAccessor.GetParameters()
        let mergedTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(closedAccessor, symbolicTypeArgs)
        let argsBuilder = ImmutableArray.CreateBuilder[BoundExpression](indexCount)
        let refKindsBuilder = ImmutableArray.CreateBuilder[RefKind](indexCount)
        let fixedCount = if isExpanded && indexCount > 0 { indexCount - 1 } else { indexCount }
        for var k = 0; k < fixedCount; k++ {
            let paramPos = 1 + k
            let paramInfo = parameters[paramPos]
            let rk = RefCapabilities.GetParameterRefKind(paramInfo)
            refKindsBuilder.Add(rk)
            var paramType = MemberLookup.GetClrMethodParameterTypeSymbol(
                receiverType,
                closedAccessor,
                paramPos,
                mergedTypeArgs
            )
            if paramType is ByRefTypeSymbol byRef && paramInfo.ParameterType.IsByRef {
                paramType = byRef.PointeeType
            }
            if k < boundIndices.Length {
                let argLoc = if !indexLocations.IsDefault && k < indexLocations.Length {
                    indexLocations[k]
                } else {
                    location
                }
                let rawArg = boundIndices[k]
                if rawArg.Syntax is RefArgumentExpressionSyntax refArgument {
                    let argumentRefKind = Binder.GetRefKindFromModifier(refArgument.RefKindModifier)
                    if !RefCapabilities.IsCompatibleArgumentRefKind(rk, argumentRefKind) {
                        Diagnostics.ReportRefKindMismatch(
                            argLoc,
                            k + 1,
                            paramInfo.Name ?? "index",
                            Binder.RefKindToString(rk),
                            Binder.RefKindToString(argumentRefKind)
                        )
                        argsBuilder.Add(BoundErrorExpression(refArgument))
                        continue
                    }
                }
                if rk != RefKind.None {
                    // Use BindCallArgumentWithRefKind so implicit `in` spills stay inside their argument
                    // expressions (preserving receiver-before-index evaluation order) and explicit `in`
                    // addresses receive storage-type validation (#6335).
                    let paramSymbol = RefCapabilities.CreateParameterSymbol(
                        paramInfo,
                        paramType,
                        paramInfo.Name ?? "index"
                    )
                    argsBuilder.Add(
                        conversions.BindCallArgumentWithRefKind(argLoc, rawArg, paramType, paramSymbol, k + 1)
                    )
                } else {
                    argsBuilder.Add(conversions.BindConversion(argLoc, rawArg, paramType))
                }
            } else {
                // Fill omitted optional index parameter with its metadata default value.
                let defExpr = ConversionClassifier.CreateOptionalDefaultArgument(
                    paramInfo,
                    closedAccessor,
                    receiverType,
                    mergedTypeArgs,
                    paramType,
                    CallerInfo.ForPositionalClrCall(
                        location,
                        getCurrentFunction(),
                        parameters,
                        (idx int32) -> if idx > 0 && idx - 1 < boundIndices.Length {
                            indexSyntaxAt?(idx - 1) ?? boundIndices[idx - 1].Syntax as ExpressionSyntax
                        } else {
                            default(ExpressionSyntax?)
                        },
                        boundIndices.Length + 1,
                        resolveReceiverText: () -> CallerInfo.ResolveIndexerReceiverText(boundIndices, receiverSyntax)
                    )
                )
                if RefCapabilities.IsReadOnlyParameterKind(rk) {
                    argsBuilder.Add(conversions.CreateImplicitInReference(defExpr, paramType))
                } else {
                    argsBuilder.Add(defExpr)
                }
            }
        }
        if isExpanded && indexCount > 0 {
            let paramsPos = 1 + fixedCount
            let paramsInfo = parameters[paramsPos]
            refKindsBuilder.Add(RefKind.None)
            var carrierType = MemberLookup.GetClrMethodParameterTypeSymbol(
                receiverType,
                closedAccessor,
                paramsPos,
                mergedTypeArgs
            )
            let elemType = VariadicCarriers.GetElementType(carrierType)
            let packedCount = Math.Max(0, boundIndices.Length - fixedCount)
            let packed = ImmutableArray.CreateBuilder[BoundExpression](packedCount)
            for var m = fixedCount; m < boundIndices.Length; m++ {
                let argLoc = if !indexLocations.IsDefault && m < indexLocations.Length {
                    indexLocations[m]
                } else {
                    location
                }
                let rawArg = boundIndices[m]
                if rawArg.Syntax is RefArgumentExpressionSyntax refArgument {
                    let argumentRefKind = Binder.GetRefKindFromModifier(refArgument.RefKindModifier)
                    if argumentRefKind != RefKind.None {
                        Diagnostics.ReportRefKindMismatch(
                            argLoc,
                            m + 1,
                            paramsInfo.Name ?? "index",
                            Binder.RefKindToString(RefKind.None),
                            Binder.RefKindToString(argumentRefKind)
                        )
                        packed.Add(BoundErrorExpression(refArgument))
                        continue
                    }
                }
                packed.Add(
                    VariadicCarriers.KeepOriginalAddElement(
                        paramsInfo.ParameterType,
                        rawArg,
                        conversions.BindConversion(argLoc, rawArg, elemType)
                    )
                )
            }
            let packedArray = BoundArrayCreationExpression(nil, SliceTypeSymbol.Get(elemType), packed.MoveToImmutable())
            argsBuilder.Add(
                VariadicCarriers.WrapImportedParams(
                    conversions,
                    Diagnostics,
                    packedArray.Syntax,
                    paramsInfo.ParameterType,
                    carrierType,
                    elemType,
                    packedArray
                )
            )
        }
        refKinds = refKindsBuilder.MoveToImmutable()
        return argsBuilder.MoveToImmutable()
    }

    private func TryCaptureExtensionIndexerArguments(
        convertedIndices ImmutableArray[BoundExpression],
        location TextLocation,
        statements ImmutableArray[BoundStatement].Builder,
        out captured ImmutableArray[BoundExpression],
        out hasNonReconstructableAddress bool
    ) bool {
        let builder = ImmutableArray.CreateBuilder[BoundExpression](convertedIndices.Length)
        hasNonReconstructableAddress = false
        for converted in convertedIndices {
            if hasNonReconstructableAddress && HasExtensionSuspension(converted) {
                Diagnostics.ReportManagedReference(
                    location,
                    "a borrowed argument cannot survive a later suspension; evaluate the suspending value before selecting the borrow"
                )
                captured = ImmutableArray[BoundExpression].Empty
                return false
            }
            hasNonReconstructableAddress |= RequiresSuspensionFreeAddressCapture(converted)
            builder.Add(CaptureUserIndexerArgument(converted, statements))
        }
        captured = builder.MoveToImmutable()
        return true
    }

    private func GetExtensionSetterValueTypeSymbol(
        receiverType TypeSymbol,
        closedSetter MethodInfo,
        symbolicTypeArgs ImmutableArray[TypeSymbol?]
    ) TypeSymbol {
        let parameters = closedSetter.GetParameters()
        let valueIndex = parameters.Length - 1
        let mergedTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(closedSetter, symbolicTypeArgs)
        var valueType = MemberLookup.GetClrMethodParameterTypeSymbol(
            receiverType,
            closedSetter,
            valueIndex,
            mergedTypeArgs
        )
        valueType = NormalizeImportedSemanticAggregate(valueType, closedSetter)
        return valueType
    }

    /// Binds and converts the RHS of any imported extension property/indexer assignment (#6335).
    private func BindExtensionAssignedValue(
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        targetType TypeSymbol,
        location TextLocation
    ) BoundExpression {
        let rawValue = if boundValueOverride != nil {
            boundValueOverride
        } else {
            let syntax = Invariant.Required(
                valueSyntax,
                "extension property or indexer write requires a value syntax",
                expression: "valueSyntax"
            )
            BindAssignmentRhs(syntax, targetType)
        }
        return conversions.BindConversion(valueSyntax?.Location ?? location, rawValue, targetType)
    }

    private func DeclareExtensionTemp(
        prefix string,
        type TypeSymbol,
        initializer BoundExpression,
        statements ImmutableArray[BoundStatement].Builder
    ) LocalVariableSymbol {
        let name = "<${prefix}_${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>"
        let local = LocalVariableSymbol(name, isReadOnly: true, type)
        $scope.TryDeclareVariable(local)
        statements.Add(BoundVariableDeclaration(nil, local, initializer))
        return local
    }

    private func GetStaticExtensionTargetType(classSymbol ImportedClassSymbol) TypeSymbol ->
    classSymbol.ConstructedReceiver ??
        classSymbol.SymbolicReceiver ??
        TypeSymbol.FromClrTypeWithoutNullability(classSymbol.ClassType, NullabilityFreeReason.TypeStructure)

    /// Requires symbolic storage-type identity (never equal erased CLR types) for by-ref extension receivers (#6335).
    private func IsExactByRefReceiverStorageMatch(actual TypeSymbol, target TypeSymbol) bool ->
    ByRefStorageMatching.AreSameStorageType(actual, target, out _, out _, out _)

    private func OpenExtensionMethodDefinition(method MethodInfo) MethodInfo ->
    if method.IsGenericMethod && !method.IsGenericMethodDefinition {
        method.GetGenericMethodDefinition()
    } else {
        method
    }

    private func MakeWriteOnlyTrailingParameterIgnore(writeOnlySetters HashSet[MethodBase])(MethodBase) -> int32 {
        return (m MethodBase) -> {
            let openMethod MethodBase = if m is MethodInfo mi && mi.IsGenericMethod && !mi.IsGenericMethodDefinition {
                mi.GetGenericMethodDefinition()
            } else {
                m
            }
            return if writeOnlySetters.Contains(openMethod) { 1 } else { 0 }
        }
    }

    private func MakeExtensionReceiverAndArgumentClassifier(
        receiver BoundExpression,
        receiverType TypeSymbol,
        boundIndices ImmutableArray[BoundExpression],
        argumentOffset int32,
        explicitMethodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    )(int32, Type, ParameterInfo, ImmutableArray[TypeSymbol?]) -> ClrOverloadResolution.ImplicitConversionKind? {
        let baseClassifier = if boundIndices.IsDefaultOrEmpty {
            default(
                (
                    (
                        int32,
                        Type,
                        ParameterInfo,
                        ImmutableArray[TypeSymbol?]
                    ) -> ClrOverloadResolution.ImplicitConversionKind?
                )?
            )
        } else {
            MakeSymbolicArgumentConversionClassifier(
                boundIndices,
                argumentOffset: argumentOffset,
                nativeConversions: conversions,
                receiverType: receiverType,
                explicitMethodTypeArguments: explicitMethodTypeArguments,
                // Reduced inference can withhold the lambda's CLR type. Do not admit a discard when a value target may be missing.
                allowExpressionTreeValueDiscard: argumentOffset == 0
            )
        }
        return (
            index int32,
            targetClr Type,
            parameter ParameterInfo,
            resolvedTypeArgSymbols ImmutableArray[TypeSymbol?]
        ) -> {
            if index == 0 && RefCapabilities.GetParameterRefKind(parameter) == RefKind.Ref {
                if parameter.Member is MethodInfo closedMethod {
                    let mergedTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(
                        closedMethod,
                        resolvedTypeArgSymbols
                    )
                    var paramSymbol = MemberLookup.GetClrMethodParameterTypeSymbol(
                        receiverType,
                        closedMethod,
                        0,
                        mergedTypeArgs
                    )
                    if paramSymbol is ByRefTypeSymbol byRefParam {
                        paramSymbol = byRefParam.PointeeType
                    }
                    let actualPointee = if receiverType is ByRefTypeSymbol actualByRef {
                        actualByRef.PointeeType
                    } else {
                        receiverType
                    }
                    return if IsExactByRefReceiverStorageMatch(actualPointee, paramSymbol) {
                        ClrOverloadResolution.ImplicitConversionKind.Identity
                    } else {
                        ClrOverloadResolution.ImplicitConversionKind.None
                    }
                }
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            if index == 0 &&
                argumentOffset != 0 &&
                !targetClr.IsByRef &&
                Conversion.OneDimensionalArrayElement(receiverType) != nil &&
                parameter.Member is MethodInfo method {
                let span = targetClr.IsGenericType &&
                    VariadicCarriers.IsSpanInferencePair(targetClr.GetGenericTypeDefinition().FullName, "[]")
                if span && receiverType.StripToBareShape() is ArrayTypeSymbol {
                    // Fixed arrays retain their ordinary extension receiver ranking.
                    return nil
                }
                let symbolicArray = Conversion.NeedsSymbolicNominalProof(receiverType)
                if span || (symbolicArray && (targetClr.IsArray || targetClr.IsInterface)) {
                    let methodTypeArguments = if !explicitMethodTypeArguments.IsDefaultOrEmpty {
                        ImmutableArray.CreateRange[TypeSymbol?](explicitMethodTypeArguments)
                    } else {
                        resolvedTypeArgSymbols
                    }
                    let target = MemberLookup.GetClrMethodParameterTypeSymbol(
                        receiverType,
                        method,
                        parameter.Position,
                        methodTypeArguments
                    )
                    if span && VariadicCarriers.GetImplicitArraySpanOperand(receiverType, target) != nil {
                        return if function?.IsExpressionTreeBody == true {
                            ClrOverloadResolution.ImplicitConversionKind.None
                        } else {
                            ClrOverloadResolution.ImplicitConversionKind.ArrayToSpan
                        }
                    }
                    if symbolicArray {
                        return ClassifySubstitutedCallArgument(receiver, target, conversions)
                    }
                }
            }
            return baseClassifier?(index, targetClr, parameter, resolvedTypeArgSymbols)
        }
    }

    private func UnwrapByRefClrType(type Type) Type -> if type.IsByRef && type.GetElementType() is {} element {
        element
    } else {
        type
    }

    private func FormatExtensionPropertySignature(prop ImportedExtensionProperty) string ->
    (prop.HolderType.FullName ?? prop.HolderType.Name) + "." + prop.Name

    private func ExtractIndexLocations(
        syntaxes GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax]
    ) ImmutableArray[TextLocation] {
        let builder = ImmutableArray.CreateBuilder[TextLocation](syntaxes.Count)
        for item in syntaxes {
            builder.Add(item.Location)
        }
        return builder.MoveToImmutable()
    }

    /// Determines whether any visible imported extension indexer for [`receiverType`](paramref) uses a `ref` or `in`
    /// receiver so `BindIndexedWriteThroughChain` can capture its address once (#6335).
    private func TryGetByRefExtensionIndexerCaptureKind(
        receiverType TypeSymbol,
        storageIsReadOnly bool,
        out isReadOnlyCapture bool
    ) bool {
        isReadOnlyCapture = false
        let candidates = this.memberLookup.CollectImportedExtensionIndexers()
        if candidates.Count == 0 {
            return false
        }
        let receiverClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            receiverType,
            $scope.References,
            allowSymbolicErasure: true
        )
        var hasMatchingRef = false
        var hasMatchingIn = false
        for candidate in candidates {
            let primary = candidate.Setter ?? candidate.Getter
            if primary == nil {
                continue
            }
            let ps = primary.GetParameters()
            if ps.Length == 0 {
                continue
            }
            let rk = RefCapabilities.GetParameterRefKind(ps[0])
            if rk != RefKind.Ref && !RefCapabilities.IsReadOnlyParameterKind(rk) {
                continue
            }
            let p0 = UnwrapByRefClrType(ps[0].ParameterType)
            if !p0.ContainsGenericParameters && receiverClr != nil && !ClrTypeUtilities.AreSame(p0, receiverClr) {
                continue
            }
            if rk == RefKind.Ref {
                hasMatchingRef = true
            } else {
                hasMatchingIn = true
            }
        }
        if hasMatchingRef && !storageIsReadOnly {
            isReadOnlyCapture = false
            return true
        }
        if hasMatchingIn {
            isReadOnlyCapture = true
            return true
        }
        return false
    }

    /// Returns the effective return TypeSymbol of an imported extension getter accessor (#6335).
    private func GetExtensionGetterReturnTypeSymbol(
        receiverType TypeSymbol,
        closedGetter MethodInfo,
        symbolicTypeArgs ImmutableArray[TypeSymbol?]
    ) TypeSymbol {
        let merged = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(closedGetter, symbolicTypeArgs)
        var ret = MemberLookup.GetClrMethodReturnTypeSymbol(receiverType, closedGetter, merged)
        if ret is ByRefTypeSymbol byRef {
            ret = byRef.PointeeType
        }
        return NormalizeImportedSemanticAggregate(ret, closedGetter)
    }

    /// Returns true when [`type`](paramref) is a source-defined class declaring a non-static compound operator (#6335).
    private func CanHaveInPlaceReferenceCompoundOperator(type TypeSymbol, operatorKind SyntaxKind) bool {
        if type is not StructSymbol targetStruct || !targetStruct.IsClass {
            return false
        }
        let operatorName string? = OperatorNames.TryGetCompoundAssignmentName(operatorKind)
        if operatorName == nil {
            return false
        }
        return TypeMemberModel.TryGetMethodIncludingInherited(targetStruct, operatorName, out var op) &&
            op != nil &&
            !op.IsStatic
    }

    /// Attempts to bind a user-defined compound-assignment operator (`operator +=`, `operator ++`, etc.)
    /// against an imported extension property/indexer getter result, staging value types for setter write-back
    /// and mutating reference types in place without requiring a setter (#6335).
    private func TryBindExtensionUserCompoundOperator(
        outerSyntax SyntaxNode,
        operatorToken SyntaxToken,
        returnsPreviousValue bool,
        isIncrementDecrement bool,
        rhsSyntax ExpressionSyntax,
        leftRead BoundExpression,
        boundRhs BoundExpression,
        statements ImmutableArray[BoundStatement].Builder,
        writeBack((BoundExpression) -> BoundExpression)?
    ) BoundExpression? {
        let isValueType = ReflectionMetadataEmitter.IsValueTypeSymbol(leftRead.Type)
        if isValueType && writeBack == nil {
            return nil
        }
        let stageLocal = LocalVariableSymbol(
            "<extCompound${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
            isReadOnly: !isValueType,
            leftRead.Type
        )
        let stageRead = BoundVariableExpression(nil, stageLocal)
        let userCompound BoundExpression? = TryBindUserCompoundAssignmentOperator(
            operatorToken.Kind,
            stageRead,
            boundRhs,
            rhsSyntax.Location
        )
        if userCompound == nil {
            return nil
        }
        $scope.TryDeclareVariable(stageLocal)
        statements.Add(BoundVariableDeclaration(outerSyntax, stageLocal, leftRead))
        var prevTarget BoundExpression = stageRead
        let previousValue = CapturePostfixCompoundValue(
            returnsPreviousValue,
            outerSyntax,
            &prevTarget,
            out var previousDeclaration
        )
        if isValueType {
            if previousDeclaration != nil {
                statements.Add(previousDeclaration)
            }
            statements.Add(BoundExpressionStatement(outerSyntax, userCompound))
            let written = writeBack!!(stageRead)
            let tail BoundExpression = previousValue ?? written
            return BoundBlockExpression(outerSyntax, statements.ToImmutable(), tail)
        }
        return FinishUserCompoundIncrement(
            outerSyntax,
            returnsPreviousValue,
            isIncrementDecrement,
            stageRead,
            userCompound,
            previousDeclaration,
            previousValue,
            statements
        )
    }

    /// Reports whether [`expression`](paramref) suspends via `await` or `yield` (#6335).
    private func HasExtensionSuspension(expression BoundExpression) bool ->
    AsyncBoundTreeQueries.HasAwait(expression) || BodyFacts.ContainsYield(BoundExpressionStatement(nil, expression))

    /// Captures a writable `ref T`-returning extension getter once and performs an indirect compound write (#6335).
    private func BindRefReturningExtensionCompoundAssignment(
        outerSyntax SyntaxNode,
        refGetterCall BoundExpression,
        baseOpSyntaxKind SyntaxKind,
        rhsSyntax ExpressionSyntax,
        operatorToken SyntaxToken,
        returnsPreviousValue bool,
        isIncrementDecrement bool,
        statements ImmutableArray[BoundStatement].Builder
    ) BoundExpression {
        let pointeeType = if refGetterCall.Type is ByRefTypeSymbol byRef { byRef.PointeeType } else { TypeSymbol.Error }
        let refLocal = DeclareExtensionTemp("extRefTarget", refGetterCall.Type, refGetterCall, statements)
        let refRead = BoundVariableExpression(nil, refLocal)
        var derefRead BoundExpression = BoundDereferenceExpression(nil, refRead)
        let boundRhs = BindExpression(rhsSyntax)
        if boundRhs is BoundErrorExpression || boundRhs.Type == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(boundRhs)
            return BoundErrorExpression(outerSyntax)
        }
        if HasExtensionSuspension(boundRhs) {
            Diagnostics.ReportManagedReference(
                rhsSyntax.Location,
                "a ref-returning assignment target cannot survive suspension; evaluate the value before selecting the target"
            )
            return BoundErrorExpression(outerSyntax)
        }
        let userCompound BoundExpression? = TryBindUserCompoundAssignmentOperator(
            operatorToken.Kind,
            derefRead,
            boundRhs,
            rhsSyntax.Location
        )
        if userCompound != nil {
            var prevRefTarget = derefRead
            let userPrev = CapturePostfixCompoundValue(
                returnsPreviousValue,
                outerSyntax,
                &prevRefTarget,
                out var userPrevDecl
            )
            return FinishUserCompoundIncrement(
                outerSyntax,
                returnsPreviousValue,
                isIncrementDecrement,
                derefRead,
                userCompound,
                userPrevDecl,
                userPrev,
                statements
            )
        }
        let previousValue = CapturePostfixCompoundValue(
            returnsPreviousValue,
            outerSyntax,
            &derefRead,
            out var previousDeclaration
        )
        if previousDeclaration != nil {
            statements.Add(previousDeclaration)
        }
        let binary BoundExpression? = TryBindCompoundBinaryOperation(
            baseOpSyntaxKind,
            derefRead,
            boundRhs,
            rhsSyntax.Location
        )
        if binary == nil {
            Diagnostics.ReportUndefinedBinaryOperator(
                operatorToken.Location,
                operatorToken.Text,
                pointeeType,
                boundRhs.Type
            )
            let failed = BoundErrorExpression.WithFailedOperands(
                previousDeclaration?.Initializer ?? derefRead,
                boundRhs
            )
            KeepCapturedOperands(failed, statements)
            return failed
        }
        let converted = conversions.BindConversion(rhsSyntax.Location, binary, pointeeType)
        let indirect = BoundIndirectAssignmentExpression(nil, refRead, converted)
        if previousValue != nil {
            statements.Add(BoundExpressionStatement(nil, indirect))
            return BoundBlockExpression(outerSyntax, statements.ToImmutable(), previousValue)
        }
        return BoundBlockExpression(outerSyntax, statements.ToImmutable(), indirect)
    }

    /// Infers own method type arguments of a static extension method inside a generic extension block,
    /// retaining separately inferred normal and expanded `params` candidates when distinct (#6335).
    private func InferStaticExtensionMethodTypeArgCandidates(
        impl MethodInfo,
        blockClrArgs []Type,
        blockSymbolicArgs ImmutableArray[TypeSymbol?],
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        missingArgHierarchy ClrOverloadResolution.MissingArgHierarchyBox? = nil
    ) List[(ClrArgs[]Type, SymArgs ImmutableArray[TypeSymbol?])] {
        let inferred = List[(ClrArgs[]Type, SymArgs ImmutableArray[TypeSymbol?])]()
        let methodParams = impl.GetParameters()
        let hasNamedArgs = !argumentNames.IsDefault && argumentNames.Any((n string?) -> !string.IsNullOrEmpty(n))
        let hasParams = methodParams.Length > 0 && ClrOverloadResolution.IsParamsArrayParameter(methodParams[^1])
        var normalClr []?Type = nil
        var normalSym = default(ImmutableArray[TypeSymbol?])
        if arguments.Length <= methodParams.Length &&
            TryInferStaticExtensionForm(
                impl,
                blockClrArgs,
                blockSymbolicArgs,
                arguments,
                argumentNames,
                hasNamedArgs,
                isExpanded: false,
                out var nClr,
                out var nSym,
                missingArgHierarchy
            ) {
            normalClr = nClr
            normalSym = nSym
            inferred.Add((nClr, nSym))
        }
        if hasParams &&
            TryInferStaticExtensionForm(
                impl,
                blockClrArgs,
                blockSymbolicArgs,
                arguments,
                argumentNames,
                hasNamedArgs,
                isExpanded: true,
                out var eClr,
                out var eSym,
                missingArgHierarchy
            ) {
            var sameAsNormal = normalClr != nil && normalClr.Length == eClr.Length && normalSym.Length == eSym.Length
            if sameAsNormal {
                for var i = 0; i < eClr.Length; i++ {
                    if !ClrTypeUtilities.AreSame(normalClr!![i], eClr[i]) ||
                        !(normalSym[i]?.Equals(eSym[i]) ?? (eSym[i] == nil)) {
                        sameAsNormal = false
                        break
                    }
                }
            }
            if !sameAsNormal {
                inferred.Add((eClr, eSym))
            }
        }
        return inferred
    }

    private func TryInferStaticExtensionForm(
        impl MethodInfo,
        blockClrArgs []Type,
        blockSymbolicArgs ImmutableArray[TypeSymbol?],
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        hasNamedArgs bool,
        isExpanded bool,
        out combinedClr []Type,
        out combinedSym ImmutableArray[TypeSymbol?],
        missingArgHierarchy ClrOverloadResolution.MissingArgHierarchyBox? = nil
    ) bool {
        combinedClr = Array.Empty[Type]()
        combinedSym = default(ImmutableArray[TypeSymbol?])
        let groupingArity = blockClrArgs.Length
        let genericParams = impl.GetGenericArguments()
        let totalArity = genericParams.Length
        let methodParams = impl.GetParameters()
        let probe = BuildStaticExtensionInferenceProbe(
            impl,
            methodParams,
            arguments,
            argumentNames,
            hasNamedArgs,
            isExpanded
        )
        if probe.IsDefault {
            return false
        }
        let inferred = MemberLookup.InferSymbolicMethodTypeArguments(impl, probe, isExpanded)
        if inferred.Length != totalArity {
            return false
        }
        let knownClr = [totalArity]Type?
        let knownSym = [totalArity]TypeSymbol?
        for var i = 0; i < groupingArity; i++ {
            knownClr[i] = blockClrArgs[i]
            knownSym[i] = blockSymbolicArgs[i]
        }
        var missingOwn = false
        for var i = groupingArity; i < totalArity; i++ {
            if inferred[i] is {} sym {
                knownSym[i] = sym
                var clr Type? = NullableLifting.GetEffectiveClrType(sym)
                if clr == nil && !MemberLookup.TryProjectErasedClrType(sym, $scope.References, out clr) {
                    clr = $scope.References!!.GetCoreType("System.Object")
                }
                if clr != nil {
                    knownClr[i] = $scope.References!!.MapClrTypeToReferences(clr) ?? clr
                } else {
                    missingOwn = true
                }
            } else {
                missingOwn = true
            }
        }
        if missingOwn && arguments.Any(ClrOverloadResolution.IsUnresolvedMethodGroupArgument) {
            TryInferStaticExtensionMethodGroups(
                impl,
                methodParams,
                groupingArity,
                arguments,
                argumentNames,
                hasNamedArgs,
                isExpanded,
                knownClr,
                knownSym
            )
        }
        let clrResult = [totalArity]Type
        let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](totalArity)
        for var i = 0; i < totalArity; i++ {
            if knownClr[i] is not{} resolvedClr || knownSym[i] is not{} resolvedSym {
                return false
            }
            clrResult[i] = resolvedClr
            symBuilder.Add(resolvedSym)
        }
        var symArray = symBuilder.MoveToImmutable()
        let formMissingBox = if ClrOverloadResolution.CandidateArityAcceptsCall(
            methodParams,
            0,
            arguments.Length,
            expanded: isExpanded
        ) {
            missingArgHierarchy
        } else {
            default(ClrOverloadResolution.MissingArgHierarchyBox?)
        }
        if !ClrOverloadResolution.SatisfiesGenericConstraints(
            impl,
            clrResult,
            symArray,
            missingArgHierarchy: formMissingBox
        ) {
            return false
        }
        if arguments.Any(ClrOverloadResolution.IsUnresolvedMethodGroupArgument) &&
            TryCloseGenericMethodChecked(impl, clrResult, symArray, out var closedForSym) {
            let argSymbols = ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
            let nullableArgNames IReadOnlyList[string?]? = if argumentNames.IsDefault {
                default(IReadOnlyList[string?]?)
            } else {
                cast[IReadOnlyList[string?]](argumentNames)
            }
            let refinedArgs = RefineSymbolicArgsForMethodGroups(
                closedForSym,
                arguments,
                argSymbols,
                receiverArgCount: 0,
                isExpanded: isExpanded,
                argumentNames: nullableArgNames,
                parameterMapping: default(ImmutableArray[int32]),
                methodGroupSlots: out var groupSlots
            )
            groupSlots = MergeMethodGroupArgumentSlots(arguments, receiverArgCount: 0, refinedArgs.Length, groupSlots)
            let recovered = MemberLookup.BuildSymbolicMethodTypeArgs(
                closedForSym,
                default(ImmutableArray[TypeSymbol]),
                refinedArgs,
                isExpanded,
                nullableArgNames,
                groupSlots
            )
            if !recovered.IsDefault && recovered.Length == totalArity {
                let mergedBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](totalArity)
                for var i = 0; i < totalArity; i++ {
                    if i < groupingArity {
                        mergedBuilder.Add(blockSymbolicArgs[i])
                    } else {
                        mergedBuilder.Add(recovered[i] ?? symArray[i])
                    }
                }
                let merged = mergedBuilder.MoveToImmutable()
                if ClrOverloadResolution.SatisfiesGenericConstraints(impl, clrResult, merged) {
                    symArray = merged
                }
            }
        }
        combinedClr = clrResult
        combinedSym = symArray
        return true
    }

    private func TryInferStaticExtensionMethodGroups(
        impl MethodInfo,
        methodParams []ParameterInfo,
        groupingArity int32,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        hasNamedArgs bool,
        isExpanded bool,
        knownClr []Type?,
        knownSym []TypeSymbol?
    ) {
        var mapping []?int32 = nil
        if hasNamedArgs &&
            !ClrOverloadResolution.TryBuildNamedArgumentReordering(
                impl,
                arguments.Length,
                argumentNames,
                isExpanded,
                out mapping
            ) {
            return
        }
        let methodGroupInference = MakeMethodGroupInference(arguments, GetEffectiveArgumentClrTypeForOverloadResolution)
        let paramsIndex = methodParams.Length - 1
        for var i = 0; i < arguments.Length; i++ {
            if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                continue
            }
            let slot = if mapping != nil && i < mapping.Length {
                mapping[i]
            } else if isExpanded && i >= paramsIndex {
                paramsIndex
            } else {
                i
            }
            if slot < 0 || slot >= methodParams.Length {
                continue
            }
            var paramClr = methodParams[slot].ParameterType
            if isExpanded &&
                slot == paramsIndex &&
                ClrOverloadResolution.GetParamsElementClrType(paramClr) is {} elemClr {
                paramClr = elemClr
            }
            if paramClr.IsByRef || paramClr.GetMethod("Invoke") is not{} invoke {
                continue
            }
            let invokeParams = invoke.GetParameters()
            let closedInputs = [invokeParams.Length]Type
            var inputsClosed = true
            for var pi = 0; pi < invokeParams.Length; pi++ {
                if SubstituteKnownMethodClrType(invokeParams[pi].ParameterType, impl, knownClr) is {} closedInput {
                    closedInputs[pi] = closedInput
                } else {
                    inputsClosed = false
                    break
                }
            }
            if !inputsClosed {
                continue
            }
            let sig = methodGroupInference?(i, closedInputs)
            if sig == nil {
                continue
            }
            let (_, resolvedReturn) = sig.Value
            UnifyOpenMethodClrType(invoke.ReturnType, resolvedReturn, impl, groupingArity, knownClr, knownSym)
        }
    }

    private func SubstituteKnownMethodClrType(type Type, impl MethodInfo, knownClr []Type?) Type? {
        if type.IsGenericMethodParameter {
            let pos = type.GenericParameterPosition
            return if pos >= 0 && pos < knownClr.Length { knownClr[pos] } else { default(Type?) }
        }
        if !type.ContainsGenericParameters {
            return type
        }
        if type.IsArray {
            if type.GetElementType() is {} elem && SubstituteKnownMethodClrType(elem, impl, knownClr) is {} closedElem {
                return if type.GetArrayRank() == 1 {
                    closedElem.MakeArrayType()
                } else {
                    closedElem.MakeArrayType(type.GetArrayRank())
                }
            }
            return nil
        }
        if type.IsByRef {
            if type.GetElementType() is {} elem && SubstituteKnownMethodClrType(elem, impl, knownClr) is {} closedElem {
                return closedElem.MakeByRefType()
            }
            return nil
        }
        if type.IsGenericType {
            let openDef = type.GetGenericTypeDefinition()
            let args = type.GetGenericArguments()
            let closedArgs = [args.Length]Type
            for var i = 0; i < args.Length; i++ {
                if SubstituteKnownMethodClrType(args[i], impl, knownClr) is {} closedArg {
                    closedArgs[i] = closedArg
                } else {
                    return nil
                }
            }
            try {
                return openDef.MakeGenericType(closedArgs)
            } catch {
                return nil
            }
        }
        return nil
    }

    private func UnifyOpenMethodClrType(
        openType Type,
        actualClr Type,
        impl MethodInfo,
        groupingArity int32,
        knownClr []Type?,
        knownSym []TypeSymbol?
    ) {
        if openType.IsGenericMethodParameter {
            let pos = openType.GenericParameterPosition
            if pos >= groupingArity && pos < knownClr.Length && knownClr[pos] == nil {
                let mapped = $scope.References!!.MapClrTypeToReferences(actualClr) ?? actualClr
                knownClr[pos] = mapped
                knownSym[pos] = TypeSymbol.FromClrTypeWithoutNullability(mapped, NullabilityFreeReason.TypeStructure)
            }
            return
        }
        if openType.IsArray && actualClr.IsArray && openType.GetArrayRank() == actualClr.GetArrayRank() {
            if openType.GetElementType() is {} oe && actualClr.GetElementType() is {} ae {
                UnifyOpenMethodClrType(oe, ae, impl, groupingArity, knownClr, knownSym)
            }
            return
        }
        if openType.IsGenericType && actualClr.IsGenericType {
            let oDef = openType.GetGenericTypeDefinition()
            let aDef = actualClr.GetGenericTypeDefinition()
            if ClrTypeUtilities.AreSame(oDef, aDef) {
                let oArgs = openType.GetGenericArguments()
                let aArgs = actualClr.GetGenericArguments()
                if oArgs.Length == aArgs.Length {
                    for var i = 0; i < oArgs.Length; i++ {
                        UnifyOpenMethodClrType(oArgs[i], aArgs[i], impl, groupingArity, knownClr, knownSym)
                    }
                }
            }
        }
    }

    private func BuildStaticExtensionInferenceProbe(
        impl MethodInfo,
        methodParams []ParameterInfo,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        hasNamedArgs bool,
        isExpanded bool
    ) ImmutableArray[TypeSymbol?] {
        let InferenceArgType = func(arg BoundExpression) TypeSymbol? {
            if arg is BoundDefaultExpression{Type: var defType} && defType == TypeSymbol.Error {
                return nil
            }
            if arg is BoundAddressOfExpression{Operand: {Type: var outVarPointee}} &&
                outVarPointee == TypeSymbol.Error {
                return nil
            }
            if ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arg) {
                return nil
            }
            return arg.Type
        }
        if !hasNamedArgs {
            let count = if isExpanded {
                Math.Max(arguments.Length, methodParams.Length - 1)
            } else {
                methodParams.Length
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol?](count)
            for var i = 0; i < count; i++ {
                builder.Add(if i < arguments.Length { InferenceArgType(arguments[i]) } else { default(TypeSymbol?) })
            }
            return builder.MoveToImmutable()
        }
        if !ClrOverloadResolution.TryBuildNamedArgumentReordering(
            impl,
            arguments.Length,
            argumentNames,
            isExpanded,
            out var mapping
        ) {
            return default(ImmutableArray[TypeSymbol?])
        }
        if !isExpanded {
            let slots = [methodParams.Length]TypeSymbol?
            for var i = 0; i < arguments.Length && i < mapping.Length; i++ {
                let targetSlot = mapping[i]
                if targetSlot >= 0 && targetSlot < slots.Length {
                    slots[targetSlot] = InferenceArgType(arguments[i])
                }
            }
            return ImmutableArray.CreateRange(slots)
        }
        let paramsIndex = methodParams.Length - 1
        let fixedSlots = [paramsIndex]TypeSymbol?
        let expandedTail = List[TypeSymbol?]()
        for var i = 0; i < arguments.Length && i < mapping.Length; i++ {
            let targetSlot = mapping[i]
            if targetSlot == paramsIndex {
                expandedTail.Add(InferenceArgType(arguments[i]))
            } else if targetSlot >= 0 && targetSlot < paramsIndex {
                fixedSlots[targetSlot] = InferenceArgType(arguments[i])
            }
        }
        let expandedBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](paramsIndex + expandedTail.Count)
        for slot in fixedSlots {
            expandedBuilder.Add(slot)
        }
        for tail in expandedTail {
            expandedBuilder.Add(tail)
        }
        return expandedBuilder.MoveToImmutable()
    }

    /// Resolves static extension method candidates combining ClrOverloadResolution argument ranking
    /// with static extension receiver conversion and pattern specificity (#6335).
    private func ResolveStaticExtensionMethodCandidates(
        matchedCandidates List[
            (
                Method MethodInfo,
                GroupingType Type,
                OpenReceiverPattern Type,
                ClosedReceiverType Type,
                SymbolicArgs ImmutableArray[TypeSymbol?]
            )
        ],
        targetClrType Type,
        argTypes []Type?,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        out winningResolution ClrOverloadResolution.Result[MethodInfo],
        out winningSymbolicArgs ImmutableArray[TypeSymbol?],
        out ambiguousMethods ImmutableArray[MethodInfo],
        interpolatedStringArgs IReadOnlyList[bool]? = nil
    ) ExtensionMemberResolutionKind {
        winningResolution = ClrOverloadResolution.Result[MethodInfo].NoneApplicable()
        winningSymbolicArgs = default(ImmutableArray[TypeSymbol?])
        ambiguousMethods = ImmutableArray[MethodInfo].Empty
        let argNameList IReadOnlyList[string]? = if argumentNames.IsDefault {
            default(IReadOnlyList[string]?)
        } else {
            argumentNames
        }
        let constCheck = MakeConstantNarrowingArgumentCheck(arguments, argumentOffset: 0)
        let argSymbols = ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
        let symbolicClassifier = MakeSymbolicArgumentConversionClassifier(
            arguments,
            argumentOffset: 0,
            nativeConversions: conversions
        )
        // Map every already-closed generic-block candidate to its saved symbolic type arguments so
        // parameter classification checks substituted source-defined types during applicability (#6335).
        let symByMethod = Dictionary[MethodInfo, ImmutableArray[TypeSymbol?]](ReferenceEqualityComparer.Instance)
        for item in matchedCandidates {
            if !item.SymbolicArgs.IsDefaultOrEmpty {
                symByMethod[item.Method] = item.SymbolicArgs
            }
        }
        let targetTypeSym = TypeSymbol.FromClrTypeWithoutNullability(targetClrType, NullabilityFreeReason.TypeStructure)
        let effectiveClassifier = (
            index int32,
            targetClr Type,
            parameter ParameterInfo,
            resolvedTypeArgSymbols ImmutableArray[TypeSymbol?]
        ) -> {
            var effectiveSymArgs = resolvedTypeArgSymbols
            if effectiveSymArgs.IsDefaultOrEmpty &&
                parameter.Member is MethodInfo memberMethod &&
                symByMethod.TryGetValue(memberMethod, out var savedSym) {
                effectiveSymArgs = savedSym
            }
            if !effectiveSymArgs.IsDefaultOrEmpty &&
                index >= 0 &&
                index < arguments.Length &&
                parameter.Member is MethodInfo closedMember {
                var projectedTarget = MemberLookup.GetClrMethodParameterTypeSymbol(
                    targetTypeSym,
                    closedMember,
                    parameter.Position,
                    effectiveSymArgs
                )
                if targetClr.IsByRef && projectedTarget is ByRefTypeSymbol byRefProj {
                    projectedTarget = byRefProj.PointeeType
                }
                if ClrOverloadResolution.IsParamsArrayParameter(parameter) &&
                    ClrOverloadResolution.GetParamsElementClrType(parameter.ParameterType) != nil &&
                    !ClrTypeUtilities.AreSame(parameter.ParameterType, targetClr) {
                    projectedTarget = VariadicCarriers.GetElementType(projectedTarget)
                }
                if !targetClr.IsByRef && TypeSymbol.ContainsSameCompilationUserType(projectedTarget) {
                    let sourceArgType = arguments[index].Type
                    if sourceArgType is FunctionTypeSymbol &&
                        MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(projectedTarget, out var projectedFn) &&
                        projectedFn != nil {
                        let fnConv = Conversion.Classify(sourceArgType, projectedFn)
                        if fnConv.IsImplicit {
                            return ClrOverloadResolution.ImplicitConversionKind.Reference
                        }
                        return ClrOverloadResolution.ImplicitConversionKind.None
                    }
                    let symConv = Conversion.ClassifyNonStructural(sourceArgType, projectedTarget)
                    if symConv.IsIdentity ||
                        (
                            symConv.IsImplicit &&
                                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                                    sourceArgType,
                                    projectedTarget
                                )
                        ) {
                        return ClrOverloadResolution.ImplicitConversionKind.Identity
                    }
                    if symConv.IsImplicit {
                        return if Conversion.IsReferenceLikeTarget(sourceArgType.StripToBareShape()) {
                            ClrOverloadResolution.ImplicitConversionKind.Reference
                        } else {
                            ClrOverloadResolution.ImplicitConversionKind.Boxing
                        }
                    }
                    if ConversionClassifier.HasUserDefinedImplicitConversionForTypes(sourceArgType, projectedTarget) {
                        return ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
                    }
                    if interpolatedStringArgs != nil &&
                        index < interpolatedStringArgs.Count &&
                        interpolatedStringArgs[index] &&
                        IsFormattableStringTargetType(projectedTarget) {
                        return default(ClrOverloadResolution.ImplicitConversionKind?)
                    }
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
            }
            return symbolicClassifier?(index, targetClr, parameter, effectiveSymArgs)
        }
        let ResolveMethods = func(methods List[MethodInfo]) ClrOverloadResolution.Result[MethodInfo] {
            let nullableArgNames IReadOnlyList[string?]? = if argumentNames.IsDefault {
                default(IReadOnlyList[string?]?)
            } else {
                cast[IReadOnlyList[string?]](argumentNames)
            }
            let RecoverSymbols = func(method MethodInfo, isExpanded bool) ImmutableArray[TypeSymbol?] {
                let refinedArgs = RefineSymbolicArgsForMethodGroups(
                    method,
                    arguments,
                    argSymbols,
                    receiverArgCount: 0,
                    isExpanded: isExpanded,
                    argumentNames: nullableArgNames,
                    parameterMapping: default(ImmutableArray[int32]),
                    methodGroupSlots: out var groupSlots
                )
                groupSlots = MergeMethodGroupArgumentSlots(
                    arguments,
                    receiverArgCount: 0,
                    refinedArgs.Length,
                    groupSlots
                )
                return MemberLookup.BuildSymbolicMethodTypeArgs(
                    method,
                    default(ImmutableArray[TypeSymbol]),
                    refinedArgs,
                    isExpanded,
                    nullableArgNames,
                    groupSlots
                )
            }
            return ClrOverloadResolution.Resolve(
                methods,
                argTypes,
                explicitTypeArgs: nil,
                $scope.References!!.MapClrTypeToReferences,
                argumentNames: argNameList,
                recoverTypeArgSymbols: RecoverSymbols,
                constantNarrowingArgumentCheck: constCheck,
                structuralProjectionArgumentCheck: MakeStructuralProjectionArgumentCheck(
                    arguments,
                    nativeConversions: conversions
                ),
                erasedArgumentMismatchCheck: (index int32, targetClr Type) -> IsErasedArgumentApplicabilityMismatch(
                    arguments[index].Type,
                    targetClr
                ),
                delegateArgumentCheck: MakeDelegateArgumentCheck(arguments),
                methodGroupInference: MakeMethodGroupInference(
                    arguments,
                    GetEffectiveArgumentClrTypeForOverloadResolution
                ),
                methodGroupArgumentCheck: MakeMethodGroupArgumentCheck(arguments),
                openLiteralArgumentCheck: MakeOpenLiteralArgumentCheck(arguments),
                interpolatedStringArgs: interpolatedStringArgs,
                symbolicArgTypes: argSymbols,
                symbolicArgumentConversionClassifier: effectiveClassifier,
                symbolicParameterType: (method MethodBase, index int32, isExpanded bool) -> {
                    var typeArgs = default(ImmutableArray[TypeSymbol?])
                    if method is MethodInfo info {
                        if !symByMethod.TryGetValue(info, out typeArgs) || typeArgs.IsDefaultOrEmpty {
                            typeArgs = RecoverSymbols(info, isExpanded)
                        }
                    }
                    return MemberLookup.GetClrMethodParameterTypeSymbol(targetTypeSym, method, index, typeArgs)
                },
                anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(arguments),
                boundArguments: arguments
            )
        }
        // Check if all candidates share the same receiver pattern and closed receiver type.
        var allSameReceiver = true
        for var i = 1; i < matchedCandidates.Count; i++ {
            if !ClrTypeUtilities.AreSame(
                matchedCandidates[i].ClosedReceiverType,
                matchedCandidates[0].ClosedReceiverType
            ) ||
                !ClrTypeUtilities.AreSame(
                    matchedCandidates[i].OpenReceiverPattern,
                    matchedCandidates[0].OpenReceiverPattern
                ) ||
                matchedCandidates[i].GroupingType.IsGenericTypeDefinition !=
            matchedCandidates[0].GroupingType.IsGenericTypeDefinition {
                allSameReceiver = false
                break
            }
        }
        if allSameReceiver {
            let methods = List[MethodInfo](matchedCandidates.Count)
            for item in matchedCandidates {
                methods.Add(item.Method)
            }
            let direct = ResolveMethods(methods)
            if direct.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                ambiguousMethods = direct.Ambiguous
                return ExtensionMemberResolutionKind.Ambiguous
            }
            if direct.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved && direct.Best is {} bestDirect {
                winningResolution = direct
                symByMethod.TryGetValue(bestDirect, out winningSymbolicArgs)
                return ExtensionMemberResolutionKind.Resolved
            }
            winningResolution = direct
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        // Distinct receiver blocks: gather argument-applicable candidates and rank complete
        // (receiver, arg_0, ..., arg_{n-1}) conversion vectors together per C# extension rules (#6335).
        let applicable = List[
            (
                Item(
                    Method MethodInfo,
                    GroupingType Type,
                    OpenReceiverPattern Type,
                    ClosedReceiverType Type,
                    SymbolicArgs ImmutableArray[TypeSymbol?]
                ),
                Resolution ClrOverloadResolution.Result[MethodInfo]
            )
        ]()
        var firstMissingSingle ClrOverloadResolution.Result[MethodInfo]? = nil
        for item in matchedCandidates {
            let single = ResolveMethods(List[MethodInfo]{item.Method})
            if single.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved && single.Best != nil {
                applicable.Add((item, single))
            } else if firstMissingSingle == nil &&
                (
                    single.MissingAssemblyReference != nil ||
                        single.MissingConstraintMethod != nil ||
                        single.MissingArgumentHierarchyType != nil
                ) {
                firstMissingSingle = single
            }
        }
        if firstMissingSingle is {} missingSingleResolution {
            winningResolution = missingSingleResolution
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if applicable.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if applicable.Count == 1 {
            winningResolution = applicable[0].Resolution
            winningSymbolicArgs = applicable[0].Item.SymbolicArgs
            return ExtensionMemberResolutionKind.Resolved
        }
        let ResolveArgumentTarget = func(
            closed MethodInfo,
            res ClrOverloadResolution.Result[MethodInfo],
            argIndex int32,
            out paramInfo ParameterInfo?,
            out targetType Type
        ) {
            let ps = closed.GetParameters()
            let slot = if !res.ParameterMapping.IsDefault && argIndex < res.ParameterMapping.Length {
                res.ParameterMapping[argIndex]
            } else if res.IsExpanded && argIndex >= ps.Length - 1 {
                ps.Length - 1
            } else {
                argIndex
            }
            if slot >= 0 && slot < ps.Length {
                paramInfo = ps[slot]
                if res.IsExpanded &&
                    slot == ps.Length - 1 &&
                    ClrOverloadResolution.GetParamsElementClrType(ps[slot].ParameterType) is {} elem {
                    targetType = elem
                } else {
                    targetType = ps[slot].ParameterType
                }
            } else {
                paramInfo = nil
                targetType = $scope.References!!.GetCoreType("System.Object")
            }
        }
        let ClassifyArgConv = func(
            argIndex int32,
            targetType Type,
            paramInfo ParameterInfo?,
            symArgs ImmutableArray[TypeSymbol?]
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            var conv = ClrOverloadResolution.ClassifyImplicit(targetType, argTypes[argIndex])
            if conv == ClrOverloadResolution.ImplicitConversionKind.None &&
                constCheck != nil &&
                constCheck(argIndex, targetType) {
                conv = ClrOverloadResolution.ImplicitConversionKind.ConstantNarrowing
            }
            if paramInfo != nil &&
                effectiveClassifier(argIndex, targetType, paramInfo, symArgs) is {} symConv &&
                symConv != ClrOverloadResolution.ImplicitConversionKind.None {
                conv = symConv
            }
            return conv
        }
        let IsBetter = func(
            left(
                Item(
                    Method MethodInfo,
                    GroupingType Type,
                    OpenReceiverPattern Type,
                    ClosedReceiverType Type,
                    SymbolicArgs ImmutableArray[TypeSymbol?]
                ),
                Resolution ClrOverloadResolution.Result[MethodInfo]
            ),
            right(
                Item(
                    Method MethodInfo,
                    GroupingType Type,
                    OpenReceiverPattern Type,
                    ClosedReceiverType Type,
                    SymbolicArgs ImmutableArray[TypeSymbol?]
                ),
                Resolution ClrOverloadResolution.Result[MethodInfo]
            )
        ) bool {
            // Compare complete (receiver, arg_0, ..., arg_{n-1}) conversion vectors BEFORE normal-vs-expanded
            // tie-breakers so an expanded params candidate with better conversions still wins (#6335).
            var leftBetter = false
            var rightBetter = false
            let recvConvCmp = CompareStaticExtensionReceiverConversion(
                left.Item.ClosedReceiverType,
                right.Item.ClosedReceiverType,
                targetClrType
            )
            if recvConvCmp < 0 {
                leftBetter = true
            } else if recvConvCmp > 0 {
                rightBetter = true
            }
            let leftMethod = left.Resolution.Best!!
            let rightMethod = right.Resolution.Best!!
            for var i = 0; i < argTypes.Length; i++ {
                ResolveArgumentTarget(leftMethod, left.Resolution, i, out var leftParam, out var leftTarget)
                ResolveArgumentTarget(rightMethod, right.Resolution, i, out var rightParam, out var rightTarget)
                let leftConv = ClassifyArgConv(i, leftTarget, leftParam, left.Item.SymbolicArgs)
                let rightConv = ClassifyArgConv(i, rightTarget, rightParam, right.Item.SymbolicArgs)
                let argCmp = ClrOverloadResolution.CompareConversions(
                    leftConv,
                    leftTarget,
                    rightConv,
                    rightTarget,
                    argTypes[i],
                    i < arguments.Length && ExpressionBinder.IsAnonymousFunctionArgument(arguments[i]),
                    if i < argSymbols.Length { argSymbols[i] } else { nil }
                )
                if argCmp < 0 {
                    leftBetter = true
                } else if argCmp > 0 {
                    rightBetter = true
                }
            }
            if leftBetter && !rightBetter {
                return true
            }
            if rightBetter && !leftBetter {
                return false
            }
            if leftBetter && rightBetter {
                // Conflicting positions across receiver and arguments remain ambiguous.
                return false
            }
            // All conversions (receiver + arguments) tied: prefer normal form over expanded params,
            // then standard overload tie-breakers, then open receiver pattern specificity.
            if !left.Resolution.IsExpanded && right.Resolution.IsExpanded {
                return true
            }
            if left.Resolution.IsExpanded && !right.Resolution.IsExpanded {
                return false
            }
            let pair = ResolveMethods(List[MethodInfo]{left.Item.Method, right.Item.Method})
            if pair.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved {
                return object.ReferenceEquals(pair.Best, leftMethod)
            }
            if pair.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                return CompareStaticExtensionReceiverPattern(
                    left.Item.GroupingType,
                    left.Item.OpenReceiverPattern,
                    right.Item.GroupingType,
                    right.Item.OpenReceiverPattern
                ) < 0
            }
            return false
        }
        var bestIdx = -1
        for var i = 0; i < applicable.Count; i++ {
            var betterThanAll = true
            for var j = 0; j < applicable.Count; j++ {
                if i == j {
                    continue
                }
                if !IsBetter(applicable[i], applicable[j]) {
                    betterThanAll = false
                    break
                }
            }
            if betterThanAll {
                bestIdx = i
                break
            }
        }
        if bestIdx >= 0 {
            winningResolution = applicable[bestIdx].Resolution
            winningSymbolicArgs = applicable[bestIdx].Item.SymbolicArgs
            return ExtensionMemberResolutionKind.Resolved
        }
        let ambBuilder = ImmutableArray.CreateBuilder[MethodInfo](applicable.Count)
        for item in applicable {
            ambBuilder.Add(item.Resolution.Best!!)
        }
        ambiguousMethods = ambBuilder.MoveToImmutable()
        return ExtensionMemberResolutionKind.Ambiguous
    }

    /// Ranks two static extension receivers by closed conversion specificity first, then open pattern specificity (#6335).
    private func CompareStaticExtensionReceiverSpecificity(
        leftGrouping Type,
        leftPattern Type,
        leftClosed Type,
        rightGrouping Type,
        rightPattern Type,
        rightClosed Type,
        targetClrType Type
    ) int32 {
        let convCmp = CompareStaticExtensionReceiverConversion(leftClosed, rightClosed, targetClrType)
        if convCmp != 0 {
            return convCmp
        }
        return CompareStaticExtensionReceiverPattern(leftGrouping, leftPattern, rightGrouping, rightPattern)
    }

    private func CompareStaticExtensionReceiverConversion(leftClosed Type, rightClosed Type, targetClrType Type) int32 {
        if ClrTypeUtilities.AreSame(leftClosed, rightClosed) {
            return 0
        }
        let leftExact = ClrTypeUtilities.AreSame(leftClosed, targetClrType)
        let rightExact = ClrTypeUtilities.AreSame(rightClosed, targetClrType)
        if leftExact && !rightExact {
            return -1
        }
        if rightExact && !leftExact {
            return 1
        }
        return ClrOverloadResolution.CompareReferenceTargets(leftClosed, rightClosed)
    }

    private func CompareStaticExtensionReceiverPattern(
        leftGrouping Type,
        leftPattern Type,
        rightGrouping Type,
        rightPattern Type
    ) int32 {
        let leftArity = if leftGrouping.IsGenericTypeDefinition { leftGrouping.GetGenericArguments().Length } else { 0 }
        let rightArity = if rightGrouping.IsGenericTypeDefinition {
            rightGrouping.GetGenericArguments().Length
        } else {
            0
        }
        if leftArity == 0 && rightArity > 0 {
            return -1
        }
        if leftArity > 0 && rightArity == 0 {
            return 1
        }
        return CompareStaticExtensionPatternSpecificity(leftPattern, rightPattern)
    }

    private func CompareStaticExtensionPatternSpecificity(left Type, right Type) int32 {
        let leftIsParam = left.IsGenericParameter
        let rightIsParam = right.IsGenericParameter
        if !leftIsParam && rightIsParam {
            return -1
        }
        if leftIsParam && !rightIsParam {
            return 1
        }
        if leftIsParam && rightIsParam {
            return 0
        }
        if left.IsArray && right.IsArray {
            if left.GetElementType() is {} le && right.GetElementType() is {} re {
                return CompareStaticExtensionPatternSpecificity(le, re)
            }
            return 0
        }
        if left.IsGenericType && right.IsGenericType {
            let lDef = if left.IsGenericTypeDefinition { left } else { left.GetGenericTypeDefinition() }
            let rDef = if right.IsGenericTypeDefinition { right } else { right.GetGenericTypeDefinition() }
            if ClrTypeUtilities.AreSame(lDef, rDef) {
                let lArgs = left.GetGenericArguments()
                let rArgs = right.GetGenericArguments()
                if lArgs.Length == rArgs.Length {
                    var leftBetter = false
                    var rightBetter = false
                    for var i = 0; i < lArgs.Length; i++ {
                        let cmp = CompareStaticExtensionPatternSpecificity(lArgs[i], rArgs[i])
                        if cmp < 0 {
                            leftBetter = true
                        } else if cmp > 0 {
                            rightBetter = true
                        }
                    }
                    if leftBetter && !rightBetter {
                        return -1
                    }
                    if rightBetter && !leftBetter {
                        return 1
                    }
                }
            }
        }
        return 0
    }

    private func IsBetterProjectedSingleReceiverMatch(
        candidateOpen MethodInfo,
        candidateParam Type,
        otherOpen MethodInfo,
        otherParam Type,
        actualReceiver Type
    ) bool {
        let convCmp = CompareStaticExtensionReceiverConversion(candidateParam, otherParam, actualReceiver)
        if convCmp < 0 {
            return true
        }
        if convCmp > 0 {
            return false
        }
        let candGeneric = candidateOpen.IsGenericMethodDefinition
        let otherGeneric = otherOpen.IsGenericMethodDefinition
        if !candGeneric && otherGeneric {
            return true
        }
        if candGeneric && !otherGeneric {
            return false
        }
        let candParams = candidateOpen.GetParameters()
        let otherParams = otherOpen.GetParameters()
        if candParams.Length == 0 || otherParams.Length == 0 {
            return false
        }
        return CompareStaticExtensionPatternSpecificity(
            UnwrapByRefClrType(candParams[0].ParameterType),
            UnwrapByRefClrType(otherParams[0].ParameterType)
        ) < 0
    }
}
