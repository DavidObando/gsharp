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
        SymbolicTypeArgs ImmutableArray[TypeSymbol?]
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
        result = BuildExtensionPropertyGetterCall(
            receiver,
            resolved.Property,
            closedGetter,
            resolved.SymbolicTypeArgs,
            name.IdentifierToken.Location,
            name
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
        if (
            (
                receiverRefKind == RefKind.Ref &&
                    (preparedReceiver is BoundAddressOfExpression || preparedReceiver.Type is ByRefTypeSymbol)
            ) ||
                (
                receiverRefKind == RefKind.In &&
                    preparedReceiver is BoundVariableExpression &&
                    preparedReceiver.Type is ByRefTypeSymbol
            )
        ) &&
            AsyncBoundTreeQueries.HasAwait(boundValue) {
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
                    syntax: nil,
                    autoDereference: false
                )
                return BindRefReturningExtensionCompoundAssignment(
                    syntax,
                    refGetterCall,
                    baseOpSyntaxKind,
                    syntax.Value,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    refStatements
                )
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
            autoDereference: true
        )
        ApplySubExpressionNarrowingEffects(memberNameSyntax, leftRead)
        let boundRhs = BindExpression(syntax.Value)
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
        if binary == nil {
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
        let valueType = GetExtensionSetterValueTypeSymbol(checkedReceiver.Type, closedSetter, resolved.SymbolicTypeArgs)
        let converted = conversions.BindConversion(syntax.Value.Location, binary, valueType)
        let resultLocal = DeclareExtensionTemp("extPropVal", valueType, converted, statements)
        let resultRead = BoundVariableExpression(nil, resultLocal)
        let setterCall = BuildDirectExtensionCall(
            resolved.Property.HolderType,
            closedSetter,
            resolved.SymbolicTypeArgs,
            ImmutableArray.Create[BoundExpression](sharedReceiver, resultRead),
            ImmutableArray.Create(setterReceiverRefKind, RefKind.None),
            checkedReceiver.Type,
            syntax: nil,
            autoDereference: false
        )
        statements.Add(BoundExpressionStatement(syntax, setterCall))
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
        let effectiveReceiver = if (getterRecvKind == RefKind.Ref || getterRecvKind == RefKind.In) &&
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
            statements,
            out var indexRefKinds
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
            autoDereference: true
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
                let effectiveRefReceiver = if (refGetterRecvKind == RefKind.Ref || refGetterRecvKind == RefKind.In) &&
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
                    refStatements,
                    out var refIdxKinds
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
                    autoDereference: false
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
        let effectiveReceiver = if (receiverParamKind == RefKind.Ref || receiverParamKind == RefKind.In) &&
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
            statements,
            out var indexRefKinds
        )
        let capturedIndices = ImmutableArray.CreateBuilder[BoundExpression](convertedIndices.Length)
        for var i = 0; i < convertedIndices.Length; i++ {
            if i < indexRefKinds.Length && indexRefKinds[i] != RefKind.None {
                capturedIndices.Add(convertedIndices[i])
            } else {
                capturedIndices.Add(CaptureUserIndexerArgument(convertedIndices[i], statements))
            }
        }
        let valueType = GetExtensionSetterValueTypeSymbol(checkedTarget.Type, closedSetter, resolved.SymbolicTypeArgs)
        let boundValue = BindExtensionAssignedValue(valueSyntax, boundValueOverride, valueType, diagnosticLocation)
        if receiverRefKind == RefKind.Ref &&
            (preparedReceiver is BoundAddressOfExpression || preparedReceiver.Type is ByRefTypeSymbol) &&
            AsyncBoundTreeQueries.HasAwait(boundValue) {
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
        let callArgs = ImmutableArray.CreateBuilder[BoundExpression](2 + capturedIndices.Count)
        callArgs.Add(preparedReceiver)
        callArgs.AddRange(capturedIndices.MoveToImmutable())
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
            autoDereference: false
        )
        statements.Add(BoundExpressionStatement(nil, setterCall))
        result = BoundBlockExpression(nil, statements.ToImmutable(), resultRead)
        return true
    }

    /// Attempts to bind a multi-index compound assignment (`recv[i, j] op= rhs`, `recv[i, j]++`) via C# 15 extension indexers (#6335).
    private func TryBindImportedExtensionMultiIndexCompoundAssignment(
        target BoundExpression,
        indexSyntaxes SeparatedSyntaxList[ExpressionSyntax],
        syntax CompoundIndexAssignmentExpressionSyntax,
        baseOperator SyntaxKind
    ) BoundExpression? {
        let checkedTarget = PlatformCoercion.InsertCheck(target, syntax.Target.Target.Location, "an indexer receiver")
        let rawIndices = ImmutableArray.CreateBuilder[BoundExpression](indexSyntaxes.Count)
        for indexSyntax in indexSyntaxes {
            let boundIdx = BindIndexArgumentExpression(indexSyntax)
            ApplySubExpressionNarrowingEffects(indexSyntax, boundIdx)
            rawIndices.Add(boundIdx)
        }
        let boundIndices = rawIndices.MoveToImmutable()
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
                    refStatements,
                    out var refIdxKinds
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
                    syntax: nil,
                    autoDereference: false
                )
                return BindRefReturningExtensionCompoundAssignment(
                    syntax,
                    refGetterCall,
                    baseOperator,
                    syntax.Value,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    refStatements
                )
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
            statements,
            out var indexRefKinds
        )
        let capturedIndices = ImmutableArray.CreateBuilder[BoundExpression](convertedIndices.Length)
        for var i = 0; i < convertedIndices.Length; i++ {
            if i < indexRefKinds.Length && indexRefKinds[i] != RefKind.None {
                capturedIndices.Add(convertedIndices[i])
            } else {
                capturedIndices.Add(CaptureUserIndexerArgument(convertedIndices[i], statements))
            }
        }
        let sharedIndices = capturedIndices.MoveToImmutable()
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
            autoDereference: true
        )
        let previousValue = CapturePostfixCompoundValue(
            syntax.ReturnsPreviousValue,
            syntax,
            &read,
            out var previousDeclaration
        )
        if previousDeclaration != nil {
            statements.Add(previousDeclaration)
        }
        let rhs = BindExpression(syntax.Value)
        if rhs is BoundErrorExpression || rhs.Type == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(rhs)
            return BoundErrorExpression(syntax)
        }
        let combined BoundExpression? = TryBindCompoundBinaryOperation(baseOperator, read, rhs, syntax.Value.Location)
        if combined == nil {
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
        let valueType = GetExtensionSetterValueTypeSymbol(checkedTarget.Type, closedSetter, resolved.SymbolicTypeArgs)
        let converted = conversions.BindConversion(syntax.Value.Location, combined, valueType)
        let resultLocal = DeclareExtensionTemp("extIdxVal", valueType, converted, statements)
        let resultRead = BoundVariableExpression(nil, resultLocal)
        let setterArgs = ImmutableArray.CreateBuilder[BoundExpression](2 + sharedIndices.Length)
        setterArgs.Add(sharedReceiver)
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
            autoDereference: false
        )
        statements.Add(BoundExpressionStatement(syntax, setterCall))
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
        result = BuildDirectExtensionCall(
            resolved.Property.HolderType,
            closedGetter,
            resolved.SymbolicTypeArgs,
            ImmutableArray[BoundExpression].Empty,
            default(ImmutableArray[RefKind]),
            targetType,
            name,
            autoDereference: true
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
                    autoDereference: false
                )
                let pointeeType = if getterExpr.Type is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    TypeSymbol.Error
                }
                let boundVal = BindAssignmentRhs(valueSyntax, pointeeType)
                result = BoundIndirectAssignmentExpression(nil, getterExpr, boundVal)
                return true
            }
            Diagnostics.ReportCannotAssign(equalsLocation, propertyName)
            result = BoundErrorExpression(nil)
            return true
        }
        let valueType = GetExtensionSetterValueTypeSymbol(targetType, closedSetter, resolved.SymbolicTypeArgs)
        let boundValue = BindAssignmentRhs(valueSyntax, valueType)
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
            autoDereference: false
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
                    syntax: nil,
                    autoDereference: false
                )
                return BindRefReturningExtensionCompoundAssignment(
                    syntax,
                    refGetterCall,
                    baseOpSyntaxKind,
                    syntax.Value,
                    syntax.OperatorToken,
                    syntax.ReturnsPreviousValue,
                    refStatements
                )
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
            autoDereference: true
        )
        ApplySubExpressionNarrowingEffects(memberNameSyntax, leftRead)
        let boundRhs = BindExpression(syntax.Value)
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
        if binary == nil {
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
        let valueType = GetExtensionSetterValueTypeSymbol(targetType, closedSetter, resolved.SymbolicTypeArgs)
        let converted = conversions.BindConversion(syntax.Value.Location, binary, valueType)
        let resultLocal = DeclareExtensionTemp("extStaticPropVal", valueType, converted, statements)
        let resultRead = BoundVariableExpression(nil, resultLocal)
        let setterCall = BuildDirectExtensionCall(
            resolved.Property.HolderType,
            closedSetter,
            resolved.SymbolicTypeArgs,
            ImmutableArray.Create[BoundExpression](resultRead),
            ImmutableArray.Create(RefKind.None),
            targetType,
            syntax: nil,
            autoDereference: false
        )
        statements.Add(BoundExpressionStatement(syntax, setterCall))
        let tail BoundExpression = previousValue ?? resultRead
        return BoundBlockExpression(syntax, statements.ToImmutable(), tail)
    }

    /// Attempts to bind a static call (`Type.Method(...)`) on an imported C# 14 static extension method (#6335).
    private func TryBindImportedStaticExtensionCall(
        classSymbol ImportedClassSymbol,
        methodName string,
        arguments ImmutableArray[BoundExpression],
        ce CallExpressionSyntax,
        explicitTypeArgs[]?Type,
        typeArgSymbols ImmutableArray[TypeSymbol],
        argumentNames ImmutableArray[string],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let rawCandidates = this.memberLookup.CollectImportedStaticExtensionMethods(methodName)
        if rawCandidates.Count == 0 {
            return false
        }
        let targetType = GetStaticExtensionTargetType(classSymbol)
        let argTypes = [arguments.Length]Type?
        for var i = 0; i < arguments.Length; i++ {
            var t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(arguments[i].Type)
            if t == nil && arguments[i].Type != TypeSymbol.Null {
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(arguments[i]) {
                    if !MemberLookup.TryProjectErasedClrType(arguments[i].Type, out t) {
                        return false
                    }
                }
            }
            argTypes[i] = t
        }
        let hasExplicitTypeArgs = explicitTypeArgs != nil && explicitTypeArgs.Length > 0
        let matchedMethods = List[MethodInfo]()
        let symbolicBlockArgsByImpl = Dictionary[MethodInfo, ImmutableArray[TypeSymbol?]](
            ReferenceEqualityComparer.Instance
        )
        for candidate in rawCandidates {
            if !TryMatchStaticExtensionReceiver(
                candidate.GroupingType,
                candidate.MarkerMethod,
                classSymbol.ClassType,
                targetType,
                out var blockClrArgs,
                out var blockSymbolicArgs
            ) {
                continue
            }
            let impl = candidate.Implementation
            let groupingArity = blockClrArgs.Length
            let implArity = if impl.IsGenericMethodDefinition {
                impl.GetGenericArguments().Length
            } else {
                0
            }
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
                if TryCloseGenericMethodChecked(impl, combinedClr, combinedSymArray, out var closedExplicit) {
                    matchedMethods.Add(closedExplicit)
                    symbolicBlockArgsByImpl[closedExplicit] = combinedSymArray
                }
                continue
            }
            if groupingArity == 0 {
                matchedMethods.Add(impl)
                continue
            }
            if ownMethodArity == 0 {
                if TryCloseGenericMethodChecked(impl, blockClrArgs, blockSymbolicArgs, out var closedImpl) {
                    matchedMethods.Add(closedImpl)
                    symbolicBlockArgsByImpl[closedImpl] = blockSymbolicArgs
                }
            } else if ownMethodArity > 0 &&
                TryInferStaticExtensionMethodTypeArgs(
                impl,
                blockClrArgs,
                blockSymbolicArgs,
                arguments,
                argumentNames,
                out var inferredClr,
                out var inferredSym
            ) &&
                TryCloseGenericMethodChecked(impl, inferredClr, inferredSym, out var closedInferred) {
                matchedMethods.Add(closedInferred)
                symbolicBlockArgsByImpl[closedInferred] = inferredSym
            }
        }
        if matchedMethods.Count == 0 {
            return false
        }
        let resolution = ClrOverloadResolution.Resolve(
            matchedMethods,
            argTypes,
            explicitTypeArgs: nil,
            $scope.References!!.MapClrTypeToReferences,
            argumentNames: if argumentNames.IsDefault {
                default(IReadOnlyList[string]?)
            } else {
                argumentNames
            },
            constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(arguments, argumentOffset: 0)
        )
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.Ambiguous {
            Diagnostics.ReportAmbiguousOverload(
                ce.Location,
                methodName,
                resolution.Ambiguous.Length,
                resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
            )
            result = BoundErrorExpression(ce)
            return true
        }
        if resolution.Outcome != ClrOverloadResolution.ResolutionOutcome.Resolved || resolution.Best is not{} best {
            return false
        }
        let declaringType = best.DeclaringType
        if declaringType == nil {
            return false
        }
        var symbolicArgs = default(ImmutableArray[TypeSymbol?])
        if symbolicBlockArgsByImpl.TryGetValue(best, out var savedBlockArgs) {
            symbolicArgs = savedBlockArgs
        } else if best.IsGenericMethod {
            let argSymbols = ImmutableArray.CreateRange(arguments.Select((a BoundExpression) -> a.Type))
            symbolicArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                best,
                typeArgSymbols,
                argSymbols,
                resolution.IsExpanded,
                if argumentNames.IsDefault {
                    default(IReadOnlyList[string]?)
                } else {
                    argumentNames
                }
            )
        }
        let parameters = best.GetParameters()
        let boundArgs = BuildResolvedClrCallArguments(
            arguments,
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
            if resolution.IsExpanded {
                default(ImmutableArray[int32])
            } else {
                resolution.ParameterMapping
            },
            parameters,
            method: best,
            receiverType: targetType,
            symbolicMethodTypeArgs: symbolicArgs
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
            autoDereference: true
        )
        result = WrapWithHandlerPrelude(call, prelude, ce)
        return true
    }

    // Core resolution and lowering helpers.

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
            if receiverType is NullableTypeSymbol nullableReceiver &&
                !ExtensionReceiverAcceptsNullable(primaryAccessor, nullableReceiver) {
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
        let getterMethods = List[MethodInfo]()
        let getterToProp = Dictionary[MethodInfo, ImportedExtensionProperty](ReferenceEqualityComparer.Instance)
        let writeOnlyCandidates = List[ImportedExtensionProperty]()
        for candidate in candidates {
            if candidate.Getter is {} candidateGetter {
                getterMethods.Add(candidateGetter)
                getterToProp[candidateGetter] = candidate
            } else if candidate.Setter != nil {
                writeOnlyCandidates.Add(candidate)
            }
        }
        // Filter write-only candidates by actual receiver applicability first so unrelated write-only
        // properties do not bypass ClrOverloadResolution for getter-bearing overloads (#6335).
        let applicableWriteOnly = List[
            (
                Prop ImportedExtensionProperty,
                OpenAccessor MethodInfo,
                ClosedSetter MethodInfo?,
                ParamTypes ImmutableArray[Type],
                SymbolicArgs ImmutableArray[TypeSymbol?]
            )
        ]()
        for candidate in writeOnlyCandidates {
            if candidate.Setter is {} candidateSetter &&
                TryMatchWriteOnlyPropertyReceiver(
                receiverType,
                receiverClrType,
                candidateSetter,
                out var closedSetter,
                out var symArgs
            ) {
                let visSetter = if this.memberLookup.GetVisibleExtensionSetter(candidate) != nil {
                    closedSetter
                } else {
                    default(MethodInfo?)
                }
                let recvParamType = UnwrapByRefClrType(closedSetter.GetParameters()[0].ParameterType)
                applicableWriteOnly.Add(
                    (candidate, candidateSetter, visSetter, ImmutableArray.Create(recvParamType), symArgs)
                )
            }
        }
        // When no write-only candidate applies, use ClrOverloadResolution directly over getter methods.
        if applicableWriteOnly.Count == 0 {
            if getterMethods.Count == 0 {
                return ExtensionMemberResolutionKind.NoneApplicable
            }
            let outcome = ResolveSingleReceiverExtensionMethods(
                receiver,
                receiverType,
                receiverClrType,
                getterMethods,
                out var bestGetter,
                out var symbolicTypeArgs,
                out var ambiguousMethods
            )
            if outcome == ExtensionMemberResolutionKind.Ambiguous {
                let ambBuilder = ImmutableArray.CreateBuilder[ImportedExtensionProperty](ambiguousMethods.Length)
                for m in ambiguousMethods {
                    let openMethod = if m.IsGenericMethod && !m.IsGenericMethodDefinition {
                        m.GetGenericMethodDefinition()
                    } else {
                        m
                    }
                    if getterToProp.TryGetValue(openMethod, out var prop) || getterToProp.TryGetValue(m, out prop) {
                        ambBuilder.Add(prop)
                    }
                }
                ambiguous = ambBuilder.MoveToImmutable()
                return ExtensionMemberResolutionKind.Ambiguous
            }
            if outcome != ExtensionMemberResolutionKind.Resolved || bestGetter == nil {
                return ExtensionMemberResolutionKind.NoneApplicable
            }
            let openBest = if bestGetter.IsGenericMethod && !bestGetter.IsGenericMethodDefinition {
                bestGetter.GetGenericMethodDefinition()
            } else {
                bestGetter
            }
            if !getterToProp.TryGetValue(openBest, out var matchedProp) && !getterToProp.TryGetValue(
                bestGetter,
                out matchedProp
            ) {
                return ExtensionMemberResolutionKind.NoneApplicable
            }
            let visibleGetter = if this.memberLookup.GetVisibleExtensionGetter(matchedProp) != nil {
                bestGetter
            } else {
                default(MethodInfo?)
            }
            let visibleSetter = CloseSiblingAccessor(
                this.memberLookup.GetVisibleExtensionSetter(matchedProp),
                bestGetter,
                symbolicTypeArgs
            )
            resolved = ResolvedExtensionProperty(matchedProp, visibleGetter, visibleSetter, symbolicTypeArgs)
            return ExtensionMemberResolutionKind.Resolved
        }
        // Mixed applicable getter + write-only pool: rank uniformly with shared conversion and tie-break rules (#6335).
        let applicable = List[
            (
                Prop ImportedExtensionProperty,
                OpenAccessor MethodInfo,
                ClosedGetter MethodInfo?,
                ClosedSetter MethodInfo?,
                ParamTypes ImmutableArray[Type],
                SymbolicArgs ImmutableArray[TypeSymbol?]
            )
        ]()
        for item in applicableWriteOnly {
            applicable.Add((item.Prop, item.OpenAccessor, nil, item.ClosedSetter, item.ParamTypes, item.SymbolicArgs))
        }
        for candidate in candidates {
            if candidate.Getter is {} candidateGetter {
                let singleOutcome = ResolveSingleReceiverExtensionMethods(
                    receiver,
                    receiverType,
                    receiverClrType,
                    List[MethodInfo]{candidateGetter},
                    out var closedGetter,
                    out var symArgs,
                    out _
                )
                if singleOutcome == ExtensionMemberResolutionKind.Resolved && closedGetter != nil {
                    let visGetter = if this.memberLookup.GetVisibleExtensionGetter(candidate) != nil {
                        closedGetter
                    } else {
                        default(MethodInfo?)
                    }
                    let visSetter = CloseSiblingAccessor(
                        this.memberLookup.GetVisibleExtensionSetter(candidate),
                        closedGetter,
                        symArgs
                    )
                    let recvParamType = UnwrapByRefClrType(closedGetter.GetParameters()[0].ParameterType)
                    applicable.Add(
                        (
                            candidate,
                            candidateGetter,
                            visGetter,
                            visSetter,
                            ImmutableArray.Create(recvParamType),
                            symArgs
                        )
                    )
                }
            }
        }
        if applicable.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if applicable.Count == 1 {
            let winner = applicable[0]
            resolved = ResolvedExtensionProperty(
                winner.Prop,
                winner.ClosedGetter,
                winner.ClosedSetter,
                winner.SymbolicArgs
            )
            return ExtensionMemberResolutionKind.Resolved
        }
        let actualReceiverTypes = []Type? {receiverClrType}
        var bestIndex = -1
        for var i = 0; i < applicable.Count; i++ {
            var betterThanAll = true
            for var j = 0; j < applicable.Count; j++ {
                if i == j {
                    continue
                }
                if !IsBetterExtensionCandidate(
                    applicable[i].OpenAccessor,
                    applicable[i].ParamTypes,
                    applicable[j].OpenAccessor,
                    applicable[j].ParamTypes,
                    actualReceiverTypes
                ) {
                    betterThanAll = false
                    break
                }
            }
            if betterThanAll {
                bestIndex = i
                break
            }
        }
        if bestIndex >= 0 {
            let winner = applicable[bestIndex]
            resolved = ResolvedExtensionProperty(
                winner.Prop,
                winner.ClosedGetter,
                winner.ClosedSetter,
                winner.SymbolicArgs
            )
            return ExtensionMemberResolutionKind.Resolved
        }
        let ambBuilder = ImmutableArray.CreateBuilder[ImportedExtensionProperty](applicable.Count)
        for item in applicable {
            ambBuilder.Add(item.Prop)
        }
        ambiguous = ambBuilder.MoveToImmutable()
        return ExtensionMemberResolutionKind.Ambiguous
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
            if receiverType is NullableTypeSymbol nullableReceiver &&
                !ExtensionReceiverAcceptsNullable(primaryAccessor, nullableReceiver) {
                continue
            }
            if boundIndices.Length > candidate.IndexParameterCount {
                continue
            }
            let primaryParams = primaryAccessor.GetParameters()
            var hasRequiredOmitted = false
            for var k = boundIndices.Length; k < candidate.IndexParameterCount; k++ {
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
        var receiverClrType Type = projectedReceiverClr
        let getterMethods = List[MethodInfo]()
        let getterToIndexer = Dictionary[MethodInfo, ImportedExtensionIndexer](ReferenceEqualityComparer.Instance)
        let writeOnlyCandidates = List[ImportedExtensionIndexer]()
        for candidate in candidates {
            if candidate.Getter is {} candidateGetter {
                getterMethods.Add(candidateGetter)
                getterToIndexer[candidateGetter] = candidate
            } else if candidate.Setter != nil {
                writeOnlyCandidates.Add(candidate)
            }
        }
        let argTypes = [boundIndices.Length + 1]Type?
        argTypes[0] = receiverClrType
        for var i = 0; i < boundIndices.Length; i++ {
            var t Type? = GetEffectiveArgumentClrTypeForOverloadResolution(boundIndices[i].Type)
            if t == nil && boundIndices[i].Type != TypeSymbol.Null {
                if !MemberLookup.TryProjectErasedClrType(boundIndices[i].Type, out t) {
                    t = $scope.References!!.GetCoreType("System.Object")
                }
            }
            argTypes[i + 1] = t
        }
        // Keep the concrete reconstructed receiver type for shared overload ranking so metadata
        // declaration order never forces a less-specific base/interface projection onto all candidates (#6335).
        let symbolicArgs = MemberLookup.BuildSymbolicArgTypeVector(
            receiverType,
            ImmutableArray.CreateRange(boundIndices.Select((arg BoundExpression) -> arg.Type))
        )
        // Filter write-only indexers by applicability first so unrelated write-only candidates
        // keep getter-bearing indexers on ClrOverloadResolution (#6335).
        let applicableWriteOnly = List[
            (
                Indexer ImportedExtensionIndexer,
                OpenAccessor MethodInfo,
                ClosedSetter MethodInfo?,
                ParamTypes ImmutableArray[Type],
                SymbolicArgs ImmutableArray[TypeSymbol?]
            )
        ]()
        for candidate in writeOnlyCandidates {
            if candidate.Setter is {} candidateSetter &&
                TryMatchWriteOnlyIndexerReceiverAndIndices(
                receiverType,
                receiverClrType,
                boundIndices,
                candidateSetter,
                candidate.IndexParameterCount,
                out var closedSetter,
                out var symArgs
            ) {
                let visSetter = if this.memberLookup.GetVisibleExtensionIndexerSetter(candidate) != nil {
                    closedSetter
                } else {
                    default(MethodInfo?)
                }
                let closedParams = closedSetter.GetParameters()
                let pTypes = ImmutableArray.CreateBuilder[Type](1 + boundIndices.Length)
                for var k = 0; k < 1 + boundIndices.Length && k < closedParams.Length; k++ {
                    pTypes.Add(UnwrapByRefClrType(closedParams[k].ParameterType))
                }
                applicableWriteOnly.Add((candidate, candidateSetter, visSetter, pTypes.MoveToImmutable(), symArgs))
            }
        }
        // Fast path when no write-only indexer applies: ClrOverloadResolution ranks all getter candidates together.
        if applicableWriteOnly.Count == 0 {
            if getterMethods.Count == 0 {
                return ExtensionMemberResolutionKind.NoneApplicable
            }
            let ResolveGetters = func () ClrOverloadResolution.Result[MethodInfo] {
                return ClrOverloadResolution.Resolve(
                    getterMethods,
                    argTypes,
                    explicitTypeArgs: nil,
                    $scope.References!!.MapClrTypeToReferences,
                    constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(boundIndices, argumentOffset: 1),
                    erasedArgumentMismatchCheck: (index int32, targetClr Type) -> if index == 0 {
                        IsErasedArgumentApplicabilityMismatch(receiverType, targetClr)
                    } else {
                        IsErasedArgumentApplicabilityMismatch(boundIndices[index - 1].Type, targetClr)
                    },
                    symbolicArgTypes: symbolicArgs,
                    symbolicArgumentConversionClassifier: MakeSymbolicArgumentConversionClassifier(
                        boundIndices,
                        argumentOffset: 1,
                        nativeConversions: conversions,
                        receiverType: receiverType
                    )
                )
            }
            var resolution = ResolveGetters()
            if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.NoneApplicable &&
                receiverType is NullableTypeSymbol &&
                NullableLifting.GetEffectiveClrType(receiverType) is {} liftedReceiverClr && !ClrTypeUtilities.AreSame(
                liftedReceiverClr,
                receiverClrType
            ) {
                argTypes[0] = liftedReceiverClr
                let liftedRes = ResolveGetters()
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
                resolution.Best is {} bestGetter {
                let openBest = if bestGetter.IsGenericMethod && !bestGetter.IsGenericMethodDefinition {
                    bestGetter.GetGenericMethodDefinition()
                } else {
                    bestGetter
                }
                if getterToIndexer.TryGetValue(openBest, out var matchedIndexer) || getterToIndexer.TryGetValue(
                    bestGetter,
                    out matchedIndexer
                ) {
                    let methodTypeArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                        bestGetter,
                        default(ImmutableArray[TypeSymbol]),
                        symbolicArgs,
                        resolution.IsExpanded
                    )
                    let visGetter = if this.memberLookup.GetVisibleExtensionIndexerGetter(matchedIndexer) != nil {
                        bestGetter
                    } else {
                        default(MethodInfo?)
                    }
                    let visSetter = CloseSiblingAccessor(
                        this.memberLookup.GetVisibleExtensionIndexerSetter(matchedIndexer),
                        bestGetter,
                        methodTypeArgs
                    )
                    resolved = ResolvedExtensionIndexer(matchedIndexer, visGetter, visSetter, methodTypeArgs)
                    resolvedArguments = boundIndices
                    return ExtensionMemberResolutionKind.Resolved
                }
            }
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        // Mixed getter + write-only pool: evaluate every candidate uniformly so accessor presence never biases ranking (#6335).
        let applicable = List[
            (
                Indexer ImportedExtensionIndexer,
                OpenAccessor MethodInfo,
                ClosedGetter MethodInfo?,
                ClosedSetter MethodInfo?,
                ParamTypes ImmutableArray[Type],
                SymbolicArgs ImmutableArray[TypeSymbol?]
            )
        ]()
        for item in applicableWriteOnly {
            applicable.Add(
                (item.Indexer, item.OpenAccessor, nil, item.ClosedSetter, item.ParamTypes, item.SymbolicArgs)
            )
        }
        for candidate in candidates {
            if candidate.Getter is {} candidateGetter {
                let singleList = List[MethodInfo]{candidateGetter}
                let ResolveSingle = func () ClrOverloadResolution.Result[MethodInfo] {
                    return ClrOverloadResolution.Resolve(
                        singleList,
                        argTypes,
                        explicitTypeArgs: nil,
                        $scope.References!!.MapClrTypeToReferences,
                        constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(
                            boundIndices,
                            argumentOffset: 1
                        ),
                        erasedArgumentMismatchCheck: (index int32, targetClr Type) -> if index == 0 {
                            IsErasedArgumentApplicabilityMismatch(receiverType, targetClr)
                        } else {
                            IsErasedArgumentApplicabilityMismatch(boundIndices[index - 1].Type, targetClr)
                        },
                        symbolicArgTypes: symbolicArgs,
                        symbolicArgumentConversionClassifier: MakeSymbolicArgumentConversionClassifier(
                            boundIndices,
                            argumentOffset: 1,
                            nativeConversions: conversions,
                            receiverType: receiverType
                        )
                    )
                }
                var singleRes = ResolveSingle()
                if singleRes.Outcome == ClrOverloadResolution.ResolutionOutcome.NoneApplicable &&
                    receiverType is NullableTypeSymbol &&
                    NullableLifting.GetEffectiveClrType(receiverType) is {} liftedReceiverClr &&
                    !ClrTypeUtilities.AreSame(liftedReceiverClr, receiverClrType) {
                    argTypes[0] = liftedReceiverClr
                    let liftedSingle = ResolveSingle()
                    argTypes[0] = receiverClrType
                    if liftedSingle.Outcome != ClrOverloadResolution.ResolutionOutcome.NoneApplicable {
                        singleRes = liftedSingle
                    }
                }
                if singleRes.Outcome == ClrOverloadResolution.ResolutionOutcome.Resolved &&
                    singleRes.Best is {} closedGetter {
                    let symArgs = MemberLookup.BuildSymbolicMethodTypeArgs(
                        closedGetter,
                        default(ImmutableArray[TypeSymbol]),
                        symbolicArgs,
                        singleRes.IsExpanded
                    )
                    let visGetter = if this.memberLookup.GetVisibleExtensionIndexerGetter(candidate) != nil {
                        closedGetter
                    } else {
                        default(MethodInfo?)
                    }
                    let visSetter = CloseSiblingAccessor(
                        this.memberLookup.GetVisibleExtensionIndexerSetter(candidate),
                        closedGetter,
                        symArgs
                    )
                    let closedParams = closedGetter.GetParameters()
                    let pTypes = ImmutableArray.CreateBuilder[Type](1 + boundIndices.Length)
                    for var k = 0; k < 1 + boundIndices.Length && k < closedParams.Length; k++ {
                        pTypes.Add(UnwrapByRefClrType(closedParams[k].ParameterType))
                    }
                    applicable.Add(
                        (candidate, candidateGetter, visGetter, visSetter, pTypes.MoveToImmutable(), symArgs)
                    )
                }
            }
        }
        if applicable.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if applicable.Count == 1 {
            let winner = applicable[0]
            resolved = ResolvedExtensionIndexer(
                winner.Indexer,
                winner.ClosedGetter,
                winner.ClosedSetter,
                winner.SymbolicArgs
            )
            resolvedArguments = boundIndices
            return ExtensionMemberResolutionKind.Resolved
        }
        var bestIdx = -1
        for var i = 0; i < applicable.Count; i++ {
            var betterThanAll = true
            for var j = 0; j < applicable.Count; j++ {
                if i == j {
                    continue
                }
                if !IsBetterExtensionCandidate(
                    applicable[i].OpenAccessor,
                    applicable[i].ParamTypes,
                    applicable[j].OpenAccessor,
                    applicable[j].ParamTypes,
                    argTypes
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
            let winner = applicable[bestIdx]
            resolved = ResolvedExtensionIndexer(
                winner.Indexer,
                winner.ClosedGetter,
                winner.ClosedSetter,
                winner.SymbolicArgs
            )
            resolvedArguments = boundIndices
            return ExtensionMemberResolutionKind.Resolved
        }
        return ExtensionMemberResolutionKind.Ambiguous
    }

    private func ResolveSingleReceiverExtensionMethods(
        receiver BoundExpression,
        receiverType TypeSymbol,
        receiverClrType Type,
        candidates List[MethodInfo],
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
        let ResolveOnce = func () ClrOverloadResolution.Result[MethodInfo] {
            return ClrOverloadResolution.Resolve(
                candidates,
                argTypes,
                explicitTypeArgs: nil,
                $scope.References!!.MapClrTypeToReferences,
                structuralProjectionArgumentCheck: (index int32, target Type) -> index == 0 &&
                    (
                    ClrTypeUtilities.IsAssignableByName(target, argTypes[0]) || Conversion.ClassifyNonStructural(
                        receiverType,
                        TypeSymbol.FromClrTypeWithoutNullability(target, NullabilityFreeReason.IdentityComparison)
                    )
                        .IsImplicit
                ),
                erasedArgumentMismatchCheck: (index int32, target Type) -> index == 0 &&
                    IsErasedArgumentApplicabilityMismatch(receiverType, target),
                symbolicArgTypes: symbolicArgs
            )
        }
        var resolution = ResolveOnce()
        if resolution.Outcome == ClrOverloadResolution.ResolutionOutcome.NoneApplicable &&
            receiverType is NullableTypeSymbol &&
            NullableLifting.GetEffectiveClrType(receiverType) is {} liftedReceiverClr && !ClrTypeUtilities.AreSame(
            liftedReceiverClr,
            receiverClrType
        ) {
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
                let openP0 = if p0.IsGenericTypeDefinition {
                    p0
                } else {
                    p0.GetGenericTypeDefinition()
                }
                if !MemberLookup.TryProjectConstructedHierarchyClrType(
                    symbolicReceiver,
                    openP0,
                    out var projectedReceiver
                ) ||
                    projectedReceiver == nil {
                    continue
                }
                let singleRes = ClrOverloadResolution.Resolve(
                    List[MethodInfo]{candidate},
                    []Type? {projectedReceiver},
                    explicitTypeArgs: nil,
                    $scope.References!!.MapClrTypeToReferences,
                    symbolicArgTypes: symbolicArgs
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
                        if !IsBetterExtensionCandidate(
                            projectedMatches[i].Open,
                            ImmutableArray.Create(projectedMatches[i].ParamType),
                            projectedMatches[j].Open,
                            ImmutableArray.Create(projectedMatches[j].ParamType),
                            []Type? {receiverClrType}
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
        let matches = List[ResolvedExtensionProperty]()
        for candidate in rawCandidates {
            if !TryMatchStaticExtensionReceiver(
                candidate.GroupingType,
                candidate.MarkerMethod,
                classSymbol.ClassType,
                targetType,
                out var clrTypeArgs,
                out var symbolicTypeArgs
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
            matches.Add(ResolvedExtensionProperty(candidate, closedGetter, closedSetter, symbolicTypeArgs))
        }
        if matches.Count == 0 {
            return ExtensionMemberResolutionKind.NoneApplicable
        }
        if matches.Count > 1 {
            // Rank static extension property matches by receiver pattern specificity before reporting ambiguity (#6335).
            var bestIdx = -1
            for var i = 0; i < matches.Count; i++ {
                var betterThanAll = true
                for var j = 0; j < matches.Count; j++ {
                    if i == j {
                        continue
                    }
                    if !IsBetterStaticExtensionPropertyMatch(matches[i].Property, matches[j].Property) {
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
                resolved = matches[bestIdx]
                return ExtensionMemberResolutionKind.Resolved
            }
            let ambBuilder = ImmutableArray.CreateBuilder[ImportedExtensionProperty](matches.Count)
            for match_ in matches {
                ambBuilder.Add(match_.Property)
            }
            ambiguous = ambBuilder.MoveToImmutable()
            return ExtensionMemberResolutionKind.Ambiguous
        }
        resolved = matches[0]
        return ExtensionMemberResolutionKind.Resolved
    }

    private func TryProjectExtensionReceiverClrType(
        receiverType TypeSymbol,
        @NotNullWhen(true) out receiverClrType Type?
    ) bool {
        receiverClrType = receiverType.ClrType
        if receiverClrType == nil {
            if !MemberLookup.TryProjectErasedClrType(receiverType, out receiverClrType) {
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
    private func ExtensionReceiverAcceptsNullable(method MethodInfo, receiverType NullableTypeSymbol) bool {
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
        if receiverType.UnderlyingType.ClrType?.IsValueType == true {
            return false
        }
        return ClrNullability.GetParameterDeclaredState(param0) == ClrNullabilityState.Annotated
    }

    private func TryMatchWriteOnlyPropertyReceiver(
        receiverType TypeSymbol,
        receiverClrType Type,
        setter MethodInfo,
        @NotNullWhen(true) out closedSetter MethodInfo?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol?]
    ) bool {
        closedSetter = nil
        symbolicTypeArgs = default(ImmutableArray[TypeSymbol?])
        let parameters = setter.GetParameters()
        if parameters.Length != 2 {
            return false
        }
        if !setter.IsGenericMethodDefinition {
            if !IsReceiverClrAssignableToParameter(receiverType, receiverClrType, parameters[0]) {
                return false
            }
            closedSetter = setter
            return true
        }
        let inferred = MemberLookup.InferSymbolicMethodTypeArguments(
            setter,
            ImmutableArray.Create[TypeSymbol?](receiverType, nil)
        )
        let genericParams = setter.GetGenericArguments()
        if inferred.Length != genericParams.Length {
            return false
        }
        let clrArgs = [genericParams.Length]Type
        let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](genericParams.Length)
        for var i = 0; i < genericParams.Length; i++ {
            if inferred[i] is not{} sym {
                return false
            }
            symBuilder.Add(sym)
            var clr Type? = NullableLifting.GetEffectiveClrType(sym)
            if clr == nil {
                if !MemberLookup.TryProjectErasedClrType(sym, out clr) {
                    clr = $scope.References!!.GetCoreType("System.Object")
                }
            }
            if clr == nil {
                return false
            }
            clrArgs[i] = $scope.References!!.MapClrTypeToReferences(clr) ?? clr
        }
        let symArgs = symBuilder.MoveToImmutable()
        if !TryCloseGenericMethodChecked(setter, clrArgs, symArgs, out var closed) {
            return false
        }
        if !IsReceiverClrAssignableToParameter(receiverType, receiverClrType, closed.GetParameters()[0]) {
            return false
        }
        closedSetter = closed
        symbolicTypeArgs = symArgs
        return true
    }

    private func TryMatchWriteOnlyIndexerReceiverAndIndices(
        receiverType TypeSymbol,
        receiverClrType Type,
        boundIndices ImmutableArray[BoundExpression],
        setter MethodInfo,
        indexCount int32,
        @NotNullWhen(true) out closedSetter MethodInfo?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol?]
    ) bool {
        closedSetter = nil
        symbolicTypeArgs = default(ImmutableArray[TypeSymbol?])
        let parameters = setter.GetParameters()
        if parameters.Length != indexCount + 2 {
            return false
        }
        var effectiveSetter = setter
        if setter.IsGenericMethodDefinition {
            let probe = ImmutableArray.CreateBuilder[TypeSymbol?](parameters.Length)
            probe.Add(receiverType)
            for idx in boundIndices {
                probe.Add(idx.Type)
            }
            while probe.Count < parameters.Length {
                probe.Add(nil)
            }
            let inferred = MemberLookup.InferSymbolicMethodTypeArguments(setter, probe.MoveToImmutable())
            let genericParams = setter.GetGenericArguments()
            if inferred.Length != genericParams.Length {
                return false
            }
            let clrArgs = [genericParams.Length]Type
            let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](genericParams.Length)
            for var i = 0; i < genericParams.Length; i++ {
                if inferred[i] is not{} sym {
                    return false
                }
                symBuilder.Add(sym)
                var clr Type? = NullableLifting.GetEffectiveClrType(sym)
                if clr == nil && !MemberLookup.TryProjectErasedClrType(sym, out clr) {
                    clr = $scope.References!!.GetCoreType("System.Object")
                }
                if clr == nil {
                    return false
                }
                clrArgs[i] = $scope.References!!.MapClrTypeToReferences(clr) ?? clr
            }
            let symArgs = symBuilder.MoveToImmutable()
            if !TryCloseGenericMethodChecked(setter, clrArgs, symArgs, out var closed) {
                return false
            }
            effectiveSetter = closed
            symbolicTypeArgs = symArgs
        }
        let closedParams = effectiveSetter.GetParameters()
        if !IsReceiverClrAssignableToParameter(receiverType, receiverClrType, closedParams[0]) {
            return false
        }
        let constantNarrowing = MakeConstantNarrowingArgumentCheck(boundIndices, argumentOffset: 1)
        for var k = 0; k < boundIndices.Length; k++ {
            var targetParamType = MemberLookup.GetClrMethodParameterTypeSymbol(
                receiverType,
                effectiveSetter,
                k + 1,
                symbolicTypeArgs
            )
            if targetParamType is ByRefTypeSymbol byRef && closedParams[k + 1].ParameterType.IsByRef {
                targetParamType = byRef.PointeeType
            }
            if !Conversion.Classify(boundIndices[k].Type, targetParamType).IsImplicit {
                let targetClr = targetParamType.ClrType ?? UnwrapByRefClrType(closedParams[k + 1].ParameterType)
                if constantNarrowing == nil || !constantNarrowing(k + 1, targetClr) {
                    return false
                }
            }
        }
        closedSetter = effectiveSetter
        return true
    }

    private func TryMatchStaticExtensionReceiver(
        groupingType Type,
        markerMethod MethodInfo,
        targetClrType Type,
        targetType TypeSymbol,
        out inferredClrArgs[]Type,
        out inferredSymbolicArgs ImmutableArray[TypeSymbol?]
    ) bool {
        inferredClrArgs = Array.Empty[Type]()
        inferredSymbolicArgs = default(ImmutableArray[TypeSymbol?])
        let markerParams = markerMethod.GetParameters()
        if markerParams.Length != 1 {
            return false
        }
        let pattern = UnwrapByRefClrType(markerParams[0].ParameterType)
        let arity = if groupingType.IsGenericTypeDefinition {
            groupingType.GetGenericArguments().Length
        } else {
            0
        }
        if arity == 0 {
            return ClrTypeUtilities.AreSame(pattern, targetClrType)
        }
        let clrBindings = [arity]Type?
        if !UnifyStaticExtensionPattern(pattern, targetClrType, clrBindings) {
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
        UnifyStaticExtensionSymbolicPattern(pattern, targetType, symbolicBindings)
        let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](arity)
        for var i = 0; i < arity; i++ {
            symBuilder.Add(
                symbolicBindings[i] ?? TypeSymbol.FromClrTypeWithoutNullability(
                    finalizedClr[i],
                    NullabilityFreeReason.TypeStructure
                )
            )
        }
        inferredClrArgs = finalizedClr
        inferredSymbolicArgs = symBuilder.MoveToImmutable()
        return true
    }

    private func UnifyStaticExtensionPattern(pattern Type, actual Type, bindings[]Type?) bool {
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
            return pattern.IsArray && actual.IsArray && pattern.GetArrayRank() == actual.GetArrayRank() &&
                pattern.IsSZArray == actual.IsSZArray &&
                pattern.GetElementType() is {} pe && actual.GetElementType() is {} ae &&
                UnifyStaticExtensionPattern(pe, ae, bindings)
        }
        if pattern.IsGenericType || actual.IsGenericType {
            if !pattern.IsGenericType || !actual.IsGenericType {
                return false
            }
            let pDef = if pattern.IsGenericTypeDefinition {
                pattern
            } else {
                pattern.GetGenericTypeDefinition()
            }
            let aDef = if actual.IsGenericTypeDefinition {
                actual
            } else {
                actual.GetGenericTypeDefinition()
            }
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

    private func UnifyStaticExtensionSymbolicPattern(pattern Type, actual TypeSymbol, bindings[]TypeSymbol?) {
        if pattern.IsGenericParameter && pattern.DeclaringMethod == nil {
            let pos = pattern.GenericParameterPosition
            if pos >= 0 && pos < bindings.Length && bindings[pos] == nil {
                bindings[pos] = actual
            }
            return
        }
        if pattern.IsGenericType && actual is ImportedTypeSymbol imported && !imported.TypeArguments.IsDefaultOrEmpty {
            let pArgs = pattern.GetGenericArguments()
            if pArgs.Length == imported.TypeArguments.Length {
                for var i = 0; i < pArgs.Length; i++ {
                    UnifyStaticExtensionSymbolicPattern(pArgs[i], imported.TypeArguments[i], bindings)
                }
            }
        }
    }

    private func TryCloseGenericMethodChecked(
        method MethodInfo,
        typeArguments[]Type,
        symbolicTypeArguments ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out closed MethodInfo?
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
        if !ClrOverloadResolution.SatisfiesGenericConstraints(method, typeArguments, symbolicTypeArguments) {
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
            autoDereference
        )
        return if statements.Count == 0 {
            call
        } else {
            BoundBlockExpression(syntax, statements.ToImmutable(), call)
        }
    }

    private func BuildExtensionPropertySetterBlock(
        property ImportedExtensionProperty,
        closedSetter MethodInfo,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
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
            preparedReceiver.Type,
            syntax: nil,
            autoDereference: false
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
        autoDereference bool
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
        let call BoundExpression = BoundImportedCallExpression(syntax, function, arguments, refKinds, symbolicTypeArgs)
        return if autoDereference {
            ConversionClassifier.AutoDereferenceRefReturn(call)
        } else {
            call
        }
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
            } else {
                receiver.Type
            }
            if !IsExactByRefReceiverStorageMatch(actualPointee, targetParamType) {
                Diagnostics.ReportCannotAssign(location, memberName)
                return false
            }
            // Accept an already-captured writable managed pointer (e.g. from BindIndexedWriteThroughChain).
            if receiver.Type is ByRefTypeSymbol && !RefCapabilities.IsReadOnlyReference(receiver) {
                prepared = receiver
                return true
            }
            if !IsLvalue(receiver) || RefCapabilities.IsReadOnlyValueReference(receiver) ||
                RefCapabilities.IsReadOnlyStorage(receiver) {
                Diagnostics.ReportCannotAssign(location, memberName)
                return false
            }
            let addr BoundExpression = if receiver is BoundAddressOfExpression {
                receiver
            } else {
                BoundAddressOfExpression(receiver.Syntax, receiver, unmanaged: false, isReadOnly: false)
            }
            // Capture non-variable address once to prevent double evaluation in compound writes.
            if captureForOrdering && !(receiver is BoundVariableExpression) && !(receiver is BoundAddressOfExpression) {
                let addrLocal = DeclareExtensionTemp("extRefRecv", addr.Type, addr, statements)
                prepared = BoundVariableExpression(nil, addrLocal)
            } else {
                prepared = addr
            }
            return true
        }
        if refKind == RefKind.In {
            if receiver.Type is ByRefTypeSymbol inByRef {
                if IsExactByRefReceiverStorageMatch(inByRef.PointeeType, targetParamType) {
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
            if receiver is BoundAddressOfExpression addrIn &&
                IsExactByRefReceiverStorageMatch(addrIn.Operand.Type, targetParamType) {
                prepared = addrIn
                return true
            }
            let sameType = IsExactByRefReceiverStorageMatch(receiver.Type, targetParamType)
            // Keep addressable lvalues referencing their live storage (capturing address once for complex lvalues);
            // spill a value temp only for rvalues or when a conversion is required (#6335).
            if sameType && IsLvalue(receiver) {
                let addr = BoundAddressOfExpression(receiver.Syntax, receiver, unmanaged: false, isReadOnly: true)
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
        // Capture mutable receivers before evaluating RHS so RHS reassignments cannot retarget the store (#6335).
        let isImmutableVariable = convertedReceiver is BoundVariableExpression{Variable: {IsReadOnly: true}}
        if captureForOrdering && !isImmutableVariable {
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
        otherRefKind = if params_.Length > 0 {
            RefCapabilities.GetParameterRefKind(params_[0])
        } else {
            RefKind.None
        }
        if otherRefKind == sharedRefKind {
            return sharedReceiver
        }
        if sharedRefKind == RefKind.Ref &&
            otherRefKind == RefKind.In &&
            sharedReceiver is BoundAddressOfExpression addr {
            return BoundAddressOfExpression(addr.Syntax, addr.Operand, unmanaged: false, isReadOnly: true)
        }
        if (sharedRefKind == RefKind.Ref || sharedRefKind == RefKind.In) &&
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
        statements ImmutableArray[BoundStatement].Builder,
        out refKinds ImmutableArray[RefKind]
    ) ImmutableArray[BoundExpression] {
        let parameters = closedAccessor.GetParameters()
        let mergedTypeArgs = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(closedAccessor, symbolicTypeArgs)
        let argsBuilder = ImmutableArray.CreateBuilder[BoundExpression](indexCount)
        let refKindsBuilder = ImmutableArray.CreateBuilder[RefKind](indexCount)
        for var k = 0; k < indexCount; k++ {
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
                if rk == RefKind.In && !(rawArg is BoundAddressOfExpression) {
                    let converted = conversions.BindConversion(argLoc, rawArg, paramType)
                    if IsLvalue(converted) {
                        argsBuilder.Add(
                            BoundAddressOfExpression(converted.Syntax, converted, unmanaged: false, isReadOnly: true)
                        )
                    } else {
                        let temp = DeclareExtensionTemp("extIdxIn", paramType, converted, statements)
                        argsBuilder.Add(
                            BoundAddressOfExpression(
                                nil,
                                BoundVariableExpression(nil, temp),
                                unmanaged: false,
                                isReadOnly: true
                            )
                        )
                    }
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
                    paramType
                )
                argsBuilder.Add(defExpr)
            }
        }
        refKinds = refKindsBuilder.MoveToImmutable()
        return argsBuilder.MoveToImmutable()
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

    private func BindExtensionAssignedValue(
        valueSyntax ExpressionSyntax?,
        boundValueOverride BoundExpression?,
        targetType TypeSymbol,
        location TextLocation
    ) BoundExpression {
        if boundValueOverride != nil {
            return conversions.BindConversion(location, boundValueOverride, targetType)
        }
        let syntax = Invariant.Required(
            valueSyntax,
            "extension property or indexer write requires a value syntax",
            expression: "valueSyntax"
        )
        return BindAssignmentRhs(syntax, targetType)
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
    classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver ?? TypeSymbol.FromClrTypeWithoutNullability(
        classSymbol.ClassType,
        NullabilityFreeReason.TypeStructure
    )

    private func IsExactByRefReceiverStorageMatch(actual TypeSymbol, target TypeSymbol) bool -> actual.Equals(target) ||
        (actual.ClrType != nil && target.ClrType != nil && ClrTypeUtilities.AreSame(actual.ClrType, target.ClrType))

    private func IsReceiverClrAssignableToParameter(
        receiverType TypeSymbol,
        receiverClrType Type,
        parameter ParameterInfo
    ) bool {
        let paramClrType = UnwrapByRefClrType(parameter.ParameterType)
        // Writable `ref` receivers require exact storage-type identity, never implicit widening (#6335).
        if RefCapabilities.GetParameterRefKind(parameter) == RefKind.Ref {
            return ClrTypeUtilities.AreSame(receiverClrType, paramClrType)
        }
        if ClrTypeUtilities.AreSame(receiverClrType, paramClrType) || ClrTypeUtilities.IsAssignableByName(
            paramClrType,
            receiverClrType
        ) {
            return true
        }
        var paramSymbol = ClrNullability.GetParameterTypeSymbol(parameter)
        if paramSymbol is ByRefTypeSymbol byRefParam {
            paramSymbol = byRefParam.PointeeType
        }
        return Conversion.ClassifyNonStructural(receiverType, paramSymbol).IsImplicit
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
        let receiverClr = receiverType.ClrType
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
            if rk != RefKind.Ref && rk != RefKind.In {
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

    /// Captures a writable `ref T`-returning extension getter once and performs an indirect compound write (#6335).
    private func BindRefReturningExtensionCompoundAssignment(
        outerSyntax SyntaxNode,
        refGetterCall BoundExpression,
        baseOpSyntaxKind SyntaxKind,
        rhsSyntax ExpressionSyntax,
        operatorToken SyntaxToken,
        returnsPreviousValue bool,
        statements ImmutableArray[BoundStatement].Builder
    ) BoundExpression {
        let pointeeType = if refGetterCall.Type is ByRefTypeSymbol byRef {
            byRef.PointeeType
        } else {
            TypeSymbol.Error
        }
        let refLocal = DeclareExtensionTemp("extRefTarget", refGetterCall.Type, refGetterCall, statements)
        let refRead = BoundVariableExpression(nil, refLocal)
        var derefRead BoundExpression = BoundDereferenceExpression(nil, refRead)
        let previousValue = CapturePostfixCompoundValue(
            returnsPreviousValue,
            outerSyntax,
            &derefRead,
            out var previousDeclaration
        )
        if previousDeclaration != nil {
            statements.Add(previousDeclaration)
        }
        let boundRhs = BindExpression(rhsSyntax)
        if boundRhs is BoundErrorExpression || boundRhs.Type == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(boundRhs)
            return BoundErrorExpression(outerSyntax)
        }
        if AsyncBoundTreeQueries.HasAwait(boundRhs) {
            Diagnostics.ReportManagedReference(
                rhsSyntax.Location,
                "a ref-returning assignment target cannot survive suspension; evaluate the value before selecting the target"
            )
            return BoundErrorExpression(outerSyntax)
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
        let indirect = BoundIndirectAssignmentExpression(outerSyntax, refRead, converted)
        if previousValue != nil {
            statements.Add(BoundExpressionStatement(outerSyntax, indirect))
            return BoundBlockExpression(outerSyntax, statements.ToImmutable(), previousValue)
        }
        return BoundBlockExpression(outerSyntax, statements.ToImmutable(), indirect)
    }

    /// Infers own method type arguments of a static extension method inside a generic extension block,
    /// honoring named-argument reordering and expanded `params` forms via ClrOverloadResolution (#6335).
    private func TryInferStaticExtensionMethodTypeArgs(
        impl MethodInfo,
        blockClrArgs[]Type,
        blockSymbolicArgs ImmutableArray[TypeSymbol?],
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        out combinedClr[]Type,
        out combinedSym ImmutableArray[TypeSymbol?]
    ) bool {
        combinedClr = Array.Empty[Type]()
        combinedSym = default(ImmutableArray[TypeSymbol?])
        let methodParams = impl.GetParameters()
        let hasNamedArgs = !argumentNames.IsDefault && argumentNames.Any((n string?) -> !string.IsNullOrEmpty(n))
        let hasParams = methodParams.Length > 0 && ClrOverloadResolution.IsParamsArrayParameter(methodParams[^1])
        // Try normal form first when argument count fits declared parameters.
        if arguments.Length <= methodParams.Length &&
            TryInferStaticExtensionForm(
            impl,
            blockClrArgs,
            blockSymbolicArgs,
            arguments,
            argumentNames,
            hasNamedArgs,
            isExpanded: false,
            out combinedClr,
            out combinedSym
        ) {
            return true
        }
        // Fall back to expanded `params` form when the trailing parameter is a params array.
        if hasParams &&
            TryInferStaticExtensionForm(
            impl,
            blockClrArgs,
            blockSymbolicArgs,
            arguments,
            argumentNames,
            hasNamedArgs,
            isExpanded: true,
            out combinedClr,
            out combinedSym
        ) {
            return true
        }
        return false
    }

    private func TryInferStaticExtensionForm(
        impl MethodInfo,
        blockClrArgs[]Type,
        blockSymbolicArgs ImmutableArray[TypeSymbol?],
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        hasNamedArgs bool,
        isExpanded bool,
        out combinedClr[]Type,
        out combinedSym ImmutableArray[TypeSymbol?]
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
        let clrResult = [totalArity]Type
        let symBuilder = ImmutableArray.CreateBuilder[TypeSymbol?](totalArity)
        for var i = 0; i < groupingArity; i++ {
            clrResult[i] = blockClrArgs[i]
            symBuilder.Add(blockSymbolicArgs[i])
        }
        for var i = groupingArity; i < totalArity; i++ {
            if inferred[i] is not{} sym {
                return false
            }
            symBuilder.Add(sym)
            var clr Type? = NullableLifting.GetEffectiveClrType(sym)
            if clr == nil && !MemberLookup.TryProjectErasedClrType(sym, out clr) {
                clr = $scope.References!!.GetCoreType("System.Object")
            }
            if clr == nil {
                return false
            }
            clrResult[i] = $scope.References!!.MapClrTypeToReferences(clr) ?? clr
        }
        let symArray = symBuilder.MoveToImmutable()
        if !ClrOverloadResolution.SatisfiesGenericConstraints(impl, clrResult, symArray) {
            return false
        }
        combinedClr = clrResult
        combinedSym = symArray
        return true
    }

    private func BuildStaticExtensionInferenceProbe(
        impl MethodInfo,
        methodParams[]ParameterInfo,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string],
        hasNamedArgs bool,
        isExpanded bool
    ) ImmutableArray[TypeSymbol?] {
        if !hasNamedArgs {
            let count = if isExpanded {
                Math.Max(arguments.Length, methodParams.Length - 1)
            } else {
                methodParams.Length
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol?](count)
            for var i = 0; i < count; i++ {
                builder.Add(
                    if i < arguments.Length {
                        arguments[i].Type
                    } else {
                        default(TypeSymbol?)
                    }
                )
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
                    slots[targetSlot] = arguments[i].Type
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
                expandedTail.Add(arguments[i].Type)
            } else if targetSlot >= 0 && targetSlot < paramsIndex {
                fixedSlots[targetSlot] = arguments[i].Type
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

    /// Ranks two static extension properties matching the same target type by receiver-pattern specificity (#6335).
    private func IsBetterStaticExtensionPropertyMatch(
        candidate ImportedExtensionProperty,
        other ImportedExtensionProperty
    ) bool {
        let candArity = if candidate.GroupingType.IsGenericTypeDefinition {
            candidate.GroupingType.GetGenericArguments().Length
        } else {
            0
        }
        let otherArity = if other.GroupingType.IsGenericTypeDefinition {
            other.GroupingType.GetGenericArguments().Length
        } else {
            0
        }
        if candArity == 0 && otherArity > 0 {
            return true
        }
        if candArity > 0 && otherArity == 0 {
            return false
        }
        let candParams = candidate.MarkerMethod.GetParameters()
        let otherParams = other.MarkerMethod.GetParameters()
        if candParams.Length != 1 || otherParams.Length != 1 {
            return false
        }
        return CompareStaticExtensionPatternSpecificity(
            UnwrapByRefClrType(candParams[0].ParameterType),
            UnwrapByRefClrType(otherParams[0].ParameterType)
        ) < 0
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
        return 0
    }

    /// Compares two mixed getter/write-only extension candidates using shared ClrOverloadResolution conversion
    /// and tie-break rules (#6335).
    private func IsBetterExtensionCandidate(
        candidateOpen MethodInfo,
        candidateParams ImmutableArray[Type],
        otherOpen MethodInfo,
        otherParams ImmutableArray[Type],
        actualTypes[]Type?
    ) bool {
        let count = Math.Min(candidateParams.Length, Math.Min(otherParams.Length, actualTypes.Length))
        var betterInAtLeastOne = false
        for var i = 0; i < count; i++ {
            let c = candidateParams[i]
            let o = otherParams[i]
            if ClrTypeUtilities.AreSame(c, o) {
                continue
            }
            let cmp = CompareExtensionParameterTarget(c, o, actualTypes[i])
            if cmp > 0 {
                return false
            }
            if cmp < 0 {
                betterInAtLeastOne = true
            }
        }
        if betterInAtLeastOne {
            return true
        }
        // Parameter targets tied: apply C# tie-breakers (non-generic over generic, concrete open param over generic param).
        let candGeneric = candidateOpen.IsGenericMethodDefinition
        let otherGeneric = otherOpen.IsGenericMethodDefinition
        if !candGeneric && otherGeneric {
            return true
        }
        if candGeneric && !otherGeneric {
            return false
        }
        let candOpenParams = candidateOpen.GetParameters()
        let otherOpenParams = otherOpen.GetParameters()
        var moreSpecificOpen = false
        for var i = 0; i < count && i < candOpenParams.Length && i < otherOpenParams.Length; i++ {
            let cOpen = UnwrapByRefClrType(candOpenParams[i].ParameterType)
            let oOpen = UnwrapByRefClrType(otherOpenParams[i].ParameterType)
            let cIsParam = cOpen.IsGenericParameter
            let oIsParam = oOpen.IsGenericParameter
            if cIsParam && !oIsParam {
                return false
            }
            if !cIsParam && oIsParam {
                moreSpecificOpen = true
            }
        }
        return moreSpecificOpen
    }

    private func CompareExtensionParameterTarget(candidate Type, other Type, actual Type?) int32 {
        if actual != nil {
            let cExact = ClrTypeUtilities.AreSame(candidate, actual)
            let oExact = ClrTypeUtilities.AreSame(other, actual)
            if cExact && !oExact {
                return -1
            }
            if oExact && !cExact {
                return 1
            }
            let numericCmp = ClrOverloadResolution.CompareNumericConversionTargets(candidate, other, actual)
            if numericCmp != 0 {
                return numericCmp
            }
        }
        return ClrOverloadResolution.CompareReferenceTargets(candidate, other)
    }
}
