// <copyright file="CSharpToGSharpTranslator.NumericOperators.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Translator

import Cs2Gs.CodeModel.Ast
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import Microsoft.CodeAnalysis.CSharp.Syntax
import Microsoft.CodeAnalysis.Operations
import System
import System.Collections.Generic
import System.Globalization
import System.Linq

partial class CSharpToGSharpTranslator {
    private partial class DeclarationVisitor {
        private func TryTranslateNullableEnumMethodGroup(
            member MemberAccessExpressionSyntax,
            out result GExpression?
        ) bool {
            result = nil
            let use = WalkUpParentheses(member)
            if member.Name.Identifier.ValueText != "ToString" ||
                use.Parent is InvocationExpressionSyntax invocation &&
                invocation.Expression == use ||
                this.context.GetSymbolInfo(member).Symbol is not IMethodSymbol method ||
                method.ContainingType.OriginalDefinition.SpecialType != SpecialType.System_Nullable_T ||
                method.ContainingType.TypeArguments[0].TypeKind != TypeKind.Enum ||
                method.Parameters.Length != 0 ||
                !this.TryGetConvertedDelegateInvoke(member, out _) ||
                this.IsWithinExpressionTreeLambda(member) ||
                this.IsWithinQuotedQueryClause(member) {
                return false
            }
            // C# boxes before binding the method group. A missing value throws on delegate creation.
            let boxed = ConversionExpression(
                NamedTypeReference("object"){IsNullable = true},
                this.TranslateExpression(member.Expression)
            )
            let enumType = this.context.Compilation.GetSpecialType(SpecialType.System_Enum)
            let receiver = ConversionExpression(
                this.typeMapper.Map(enumType, this.context, member.GetLocation()),
                EnsureNonNullAssertion(boxed),
                isCheckedReferenceCast: true
            )
            let convertedType = this.context.GetRawCSharpConvertedType(member, RawRoslynTypeReason.OverloadResolution)
            if convertedType == nil {
                return false
            }
            let target = this.typeMapper.Map(
                NullabilityImportAdapter.WithDeclaredNonNull(convertedType),
                this.context,
                member.GetLocation()
            )
            if target == nil {
                return false
            }
            result = ConversionExpression(
                target,
                MemberAccessExpression(ParenthesizedExpression(receiver), "ToString"),
                isCheckedReferenceCast: true
            )
            return true
        }

        private func TranslatePromotedBinary(
            source BinaryExpressionSyntax,
            left GExpression?,
            right GExpression?
        ) GExpression? {
            let op = source.OperatorToken.Text
            let shift = op == "<<" || op == ">>" || op == ">>>"
            if (!shift && !IsNumericPromotionOperator(op)) || IsComparisonOperator(op) {
                return nil
            }
            let leftType = this.context.GetRawCSharpExpressionType(source.Left, RawRoslynTypeReason.SyntaxDispatch)
            let rightType = this.context.GetRawCSharpExpressionType(source.Right, RawRoslynTypeReason.SyntaxDispatch)
            let leftKind = UnwrapNullable(leftType)?.SpecialType ?? SpecialType.None
            let rightKind = UnwrapNullable(rightType)?.SpecialType ?? SpecialType.None
            if (op == "+" || op == "-") &&
                (NarrowEnumUnderlying(leftType) != nil || NarrowEnumUnderlying(rightType) != nil) &&
                this.context.SemanticModel.GetOperation(source) is IBinaryOperation{OperatorMethod: nil} enumOperation {
                let result = this.context.GetRawCSharpOperationType(enumOperation, RawRoslynTypeReason.SyntaxDispatch)
                let computation = this.Int32OperatorType(enumOperation.IsLifted)
                let lhs = if NarrowEnumUnderlying(leftType) != nil {
                    cast[GExpression?](this.ConvertNumericWidth(left, leftType, computation, source.Left.GetLocation()))
                } else {
                    left
                }
                let rhs = if NarrowEnumUnderlying(rightType) != nil {
                    cast[GExpression?](
                        this.ConvertNumericWidth(right, rightType, computation, source.Right.GetLocation())
                    )
                } else {
                    right
                }
                return this.ConvertNumericUpdateResult(BinaryExpression(lhs, op, rhs), result, source)
            }
            // Named constants already retain their declared type in G# shifts.
            let preventShiftLiteralNarrowing = shift &&
                !IsNarrowInteger(leftKind) &&
                IsNarrowInteger(rightKind) &&
                rightKind != SpecialType.System_Char &&
                this.context.SemanticModel.GetConstantValue(source.Left).HasValue &&
                UnwrapTranslatedValue(left) is not(IdentifierExpression or MemberAccessExpression)
            if !IsNarrowInteger(leftKind) && (shift || !IsNarrowInteger(rightKind)) && !preventShiftLiteralNarrowing {
                return nil
            }
            if this.context.SemanticModel.GetOperation(source) is not IBinaryOperation{OperatorMethod: nil} operation {
                return nil
            }
            if preventShiftLiteralNarrowing {
                return BinaryExpression(
                    left,
                    op,
                    this.PromoteIntegralOperand(source.Right, right, rightType, operation.RightOperand)
                )
            }
            let result = this.context.GetRawCSharpOperationType(operation, RawRoslynTypeReason.SyntaxDispatch)
            // G# already promotes char, including a char shift count.
            if leftKind == SpecialType.System_Char || (!shift && rightKind == SpecialType.System_Char) {
                return BinaryExpression(left, op, right)
            }
            if UnwrapNullable(result)?.SpecialType != SpecialType.System_Int32 {
                return nil
            }
            if operation.ConstantValue.Value is int32 folded {
                return LiteralExpression.Int(folded.ToString(CultureInfo.InvariantCulture))
            }
            if !shift {
                if left is DefaultValueExpression &&
                    IsNullOrSuppressedNull(source.Left) ||
                    right is DefaultValueExpression &&
                    IsNullOrSuppressedNull(source.Right) {
                    return BinaryExpression(left, op, right)
                }
                // A nonconstant int operand already sets the G# operator width.
                if leftKind == SpecialType.System_Int32 &&
                    !this.context.SemanticModel.GetConstantValue(source.Left).HasValue ||
                    rightKind == SpecialType.System_Int32 &&
                    !this.context.SemanticModel.GetConstantValue(source.Right).HasValue {
                    return BinaryExpression(left, op, right)
                }
            }
            if !operation.IsChecked &&
                (op == "+" || op == "-" || op == "*" || op == "&" || op == "|" || op == "^" || op == "<<") {
                let nativeWidth = if IsNarrowInteger(leftKind) &&
                    (shift || leftKind == rightKind || this.AdaptsToNarrowOperand(source.Right, leftKind)) {
                    leftKind
                } else if !shift && IsNarrowInteger(rightKind) && this.AdaptsToNarrowOperand(source.Left, rightKind) {
                    rightKind
                } else {
                    SpecialType.None
                }
                if nativeWidth != SpecialType.None && this.HasUncheckedNarrowingCast(source, nativeWidth) {
                    // These operations preserve the low bits retained by the cast.
                    return BinaryExpression(left, op, right)
                }
            }
            if IsNarrowInteger(leftKind) &&
                (
                    shift ||
                        !IsNarrowInteger(rightKind) ||
                        !this.context.SemanticModel.GetConstantValue(source.Left).HasValue
                ) {
                return BinaryExpression(
                    this.PromoteIntegralOperand(source.Left, left, leftType, operation.LeftOperand),
                    op,
                    right
                )
            }
            return BinaryExpression(
                left,
                op,
                this.PromoteIntegralOperand(source.Right, right, rightType, operation.RightOperand)
            )
        }

        private func TranslatePromotedUnary(source PrefixUnaryExpressionSyntax) GExpression {
            let op = source.OperatorToken.Text
            let operand = this.TranslateExpression(source.Operand)
            if op != "+" && op != "-" && op != "~" {
                return UnaryExpression(op, operand)
            }
            if this.context.SemanticModel.GetOperation(source) is not IUnaryOperation{OperatorMethod: nil} operation {
                return UnaryExpression(op, operand)
            }
            let own = this.context.GetRawCSharpExpressionType(source.Operand, RawRoslynTypeReason.SyntaxDispatch)
            let kind = UnwrapNullable(own)?.SpecialType ?? SpecialType.None
            let enumKind = NarrowEnumUnderlying(own)?.SpecialType
            if op == "~" && enumKind is SpecialType.System_Byte or SpecialType.System_UInt16 {
                let computation = this.Int32OperatorType(operation.IsLifted)
                let wide = this.ConvertNumericWidth(operand, own, computation, source.GetLocation())
                let mask = LiteralExpression.Int(if enumKind == SpecialType.System_Byte { "255" } else { "65535" })
                return this.ConvertNumericUpdateResult(BinaryExpression(wide, "^", mask), own, source)
            }
            let converted = this.context.GetRawCSharpOperationType(
                operation.Operand,
                RawRoslynTypeReason.SyntaxDispatch
            )
            if kind != SpecialType.System_Char &&
                kind != UnwrapNullable(converted)?.SpecialType &&
                (IsNarrowInteger(kind) || kind == SpecialType.System_UInt32) {
                if operation.ConstantValue.Value is int32 folded {
                    return LiteralExpression.Int(folded.ToString(CultureInfo.InvariantCulture))
                }
                if operation.ConstantValue.Value is int64 foldedLong {
                    return LiteralExpression.Int(foldedLong.ToString(CultureInfo.InvariantCulture) + "L")
                }
                if IsNarrowInteger(kind) &&
                    !operation.IsChecked &&
                    (op != "-" || kind == SpecialType.System_Int16 || kind == SpecialType.System_SByte) &&
                    this.HasUncheckedNarrowingCast(source, kind) {
                    return UnaryExpression(op, operand)
                }
                return UnaryExpression(op, this.PromoteIntegralOperand(source.Operand, operand, own, operation.Operand))
            }
            return UnaryExpression(op, operand)
        }

        private func PromoteIntegralOperand(
            source ExpressionSyntax,
            value GExpression?,
            own ITypeSymbol?,
            converted IOperation
        ) GExpression {
            var target = this.context.GetRawCSharpOperationType(converted, RawRoslynTypeReason.SyntaxDispatch)
            if SymbolEqualityComparer.Default.Equals(own, UnwrapNullable(own)) {
                target = UnwrapNullable(target)
            }
            return this.CoerceOperandTo(value, target, source.GetLocation())
        }

        private func HasUncheckedNarrowingCast(source ExpressionSyntax, narrow SpecialType) bool {
            var outer = source
            while outer.Parent is ParenthesizedExpressionSyntax paren {
                outer = paren
            }
            if outer.Parent is not CastExpressionSyntax conversion ||
                this
                    .context
                    .SemanticModel
                    .GetOperation(conversion) is not IConversionOperation{IsChecked: false} operation {
                return false
            }
            return UnwrapNullable(
                this.context.GetRawCSharpOperationType(operation, RawRoslynTypeReason.SyntaxDispatch)
            )?.SpecialType == narrow
        }

        private func AdaptsToNarrowOperand(source ExpressionSyntax, target SpecialType) bool ->
        IsFoldableIntegerLiteral(source) && this.IntegralConstantFits(source, target)

        private func TypeLiftedNullOperand(
            source ExpressionSyntax,
            value GExpression?,
            operation IOperation
        ) GExpression? {
            if !IsNullOrSuppressedNull(source) {
                return value
            }
            let type = this.context.GetRawCSharpOperationType(operation, RawRoslynTypeReason.SyntaxDispatch)
            return DefaultValueExpression(this.typeMapper.Map(type, this.context, source.GetLocation()))
        }

        private func TranslatePromotedCompound(assignment AssignmentExpressionSyntax) BlockExpression? {
            if assignment.IsKind(SyntaxKind.SimpleAssignmentExpression) {
                return nil
            }
            if this
                .context
                .SemanticModel
                .GetOperation(assignment) is ICompoundAssignmentOperation{OperatorMethod: {} selected} userOperation {
                if this
                    .context
                    .SemanticModel
                    .GetConstantValue(assignment.Right)
                    .Value is not(int64 or uint32 or uint64) {
                    return nil
                }
                let value = this.TranslateExpression(assignment.Right)
                let rhs = this.PreserveWideOperatorOperand(assignment.Right, assignment.Left, value, selected, 1)
                if object.ReferenceEquals(rhs, value) {
                    return nil
                }
                if userOperation.IsLifted {
                    this.context.ReportUnsupported(
                        assignment,
                        "a lifted operator needs exact wide constant overload selection (issue #6986)."
                    )
                    return nil
                }
                let statements = List[GStatement]()
                let storage = this.SnapshotNumericUpdateTarget(
                    this.TranslateAssignmentTarget(assignment.Left)!!,
                    userOperation.Target,
                    statements,
                    rhsMaySuspend: false
                )
                let result = this.BuildExactWideOperatorCall(assignment, selected, storage, rhs)
                return BlockExpression(statements, AssignmentExpression(storage, result))
            }
            let target = this.context.GetRawCSharpExpressionType(assignment.Left, RawRoslynTypeReason.SyntaxDispatch)
            let kind = UnwrapNullable(target)?.SpecialType ?? SpecialType.None
            if this
                .context
                .SemanticModel
                .GetOperation(assignment) is not ICompoundAssignmentOperation{OperatorMethod: nil} operation {
                return nil
            }
            let narrowEnum = NarrowEnumUnderlying(target)
            let liftedEnum = if operation.IsLifted { EnumUnderlying(target) } else { nil }
            let enumType = narrowEnum ?? liftedEnum
            if liftedEnum != nil &&
                this.ReportWideEnumUpdate(assignment, target) ||
                (!IsNarrowInteger(kind) && enumType == nil) {
                return nil
            }
            let rhsMaySuspend = EagerExecutionNodes(assignment.Right).OfType[AwaitExpressionSyntax]().Any()
            if kind == SpecialType.System_Char &&
                !operation.IsLifted &&
                !rhsMaySuspend &&
                !this.HasImplicitCheckedContext(assignment) {
                return nil
            }
            let token = assignment.OperatorToken.Text
            let op = token.Substring(0, token.Length - 1)
            if enumType != nil && !operation.IsLifted && (op == "&" || op == "|" || op == "^") {
                // Bitwise operations on enum values cannot set bits outside their width.
                return nil
            }
            let rhsOwn = this.context.GetRawCSharpExpressionType(assignment.Right, RawRoslynTypeReason.SyntaxDispatch)
            let sameWidth = UnwrapNullable(rhsOwn)?.SpecialType == kind ||
                this.IntegralConstantFits(assignment.Right, kind)
            if !rhsMaySuspend &&
                enumType == nil &&
                !this.HasImplicitCheckedContext(assignment) &&
                (kind == SpecialType.System_Byte || kind == SpecialType.System_UInt16) &&
                (((op == ">>" || op == ">>>") && !operation.IsLifted) || ((op == "/" || op == "%") && sameWidth)) {
                // An unsigned narrow value has the same quotient, remainder, and right shift after zero extension.
                return nil
            }
            // Unchecked arithmetic stores only the same low bits in matching narrow storage.
            if !rhsMaySuspend &&
                !this.IsInCheckedContext(assignment) &&
                !operation.IsChecked &&
                kind != SpecialType.System_Char &&
                enumType == nil &&
                (
                    (op == "<<" && !operation.IsLifted) ||
                        ((op == "+" || op == "-" || op == "*" || op == "&" || op == "|" || op == "^") && sameWidth)
                ) {
                return nil
            }
            let rhsConverted = this.context.GetRawCSharpOperationType(
                operation.Value,
                RawRoslynTypeReason.SyntaxDispatch
            )
            let shift = op == "<<" || op == ">>" || op == ">>>"
            let computation = if shift || narrowEnum != nil {
                this.Int32OperatorType(operation.IsLifted)
            } else if liftedEnum != nil {
                this.NullableOperatorType(liftedEnum)
            } else {
                rhsConverted
            }
            if !TryGetNumericKind(computation, out _) {
                return nil
            }
            return this.LowerNumericUpdate(
                assignment,
                assignment.Left,
                operation.Target,
                target,
                computation,
                op,
                () -> this.TranslateWithLocalAssignmentSeam(
                    assignment.Right,
                    () -> {
                        let rhs = this.TypeLiftedNullOperand(
                            assignment.Right,
                            this.TranslateExpression(assignment.Right),
                            operation.Value
                        )!!
                        return if liftedEnum != nil &&
                            !SymbolEqualityComparer.Default.Equals(
                                UnwrapNullable(rhsOwn),
                                UnwrapNullable(computation)
                            ) {
                            this.ConvertNumericWidth(
                                rhs,
                                rhsOwn ?? rhsConverted,
                                computation,
                                assignment.Right.GetLocation()
                            )
                        } else {
                            rhs
                        }
                    }
                ),
                isPostfix: false,
                rhsMaySuspend: rhsMaySuspend
            )
        }

        private func TranslatePromotedIncDec(
            source ExpressionSyntax,
            operand ExpressionSyntax,
            operatorText string,
            isPostfix bool
        ) BlockExpression? {
            let target = this.context.GetRawCSharpExpressionType(operand, RawRoslynTypeReason.SyntaxDispatch)
            let kind = UnwrapNullable(target)?.SpecialType ?? SpecialType.None
            if this
                .context
                .SemanticModel
                .GetOperation(source) is not IIncrementOrDecrementOperation{OperatorMethod: nil} operation {
                return nil
            }
            if operation.IsLifted && this.ReportWideEnumUpdate(source, target) {
                return nil
            }
            let unstableGenericReceiver = this.UnstableMixedNumericReceiver(operation.Target) is {} instance &&
                !IsSimpleNumericMutationReceiver(instance)
            let narrow = IsNarrowInteger(kind) || NarrowEnumUnderlying(target) != nil
            let enumWidth = EnumUnderlying(target)
            let nativeInt = kind is SpecialType.System_IntPtr or SpecialType.System_UIntPtr
            if NarrowEnumUnderlying(target) == nil &&
                !(enumWidth != nil && operation.IsLifted) &&
                (
                    !(narrow && operation.IsChecked) &&
                        !(
                            unstableGenericReceiver &&
                                (enumWidth != nil || nativeInt || TryGetNumericKind(target, out _))
                        )
                ) {
                return nil
            }
            if kind == SpecialType.System_Char &&
                !operation.IsLifted &&
                !this.HasImplicitCheckedContext(source) &&
                !unstableGenericReceiver {
                return nil
            }
            let computation = if narrow {
                this.Int32OperatorType(operation.IsLifted)
            } else if enumWidth != nil && operation.IsLifted {
                this.NullableOperatorType(enumWidth)
            } else {
                enumWidth ?? target
            }
            return this.LowerNumericUpdate(
                source,
                operand,
                operation.Target,
                target,
                computation,
                if operatorText == "++" { "+" } else { "-" },
                () -> if narrow || UnwrapNullable(computation)?.SpecialType == SpecialType.System_Int32 {
                    LiteralExpression.Int("1")
                } else {
                    this.CoerceOperandTo(LiteralExpression.Int("1"), UnwrapNullable(computation), source.GetLocation())
                },
                isPostfix
            )
        }

        private func ReportWideEnumUpdate(expression ExpressionSyntax, target ITypeSymbol?) bool {
            if EnumUnderlying(target)?.SpecialType is not(
                SpecialType.System_UInt32 or SpecialType.System_Int64 or SpecialType.System_UInt64
            ) {
                return false
            }
            this.context.ReportUnsupported(
                expression,
                "This enum update can produce a value that does not fit G#'s signed int32 enum storage.",
                "CS2GS-WIDE-ENUM-UPDATE"
            )
            return true
        }

        private func IsSimpleNumericMutationReceiver(instance IOperation) bool -> switch instance {
            case ILocalReferenceOperation, IParameterReferenceOperation, IInstanceReferenceOperation: true
            case field is IFieldReferenceOperation: field.Instance is not{} owner ||
                IsSimpleNumericMutationReceiver(owner)
            case array is IArrayElementReferenceOperation: IsSimpleNumericMutationReceiver(array.ArrayReference) &&
                array.Indices.All((index IOperation) -> index.ConstantValue.HasValue || IsSimpleNumericIndex(index))
            default: false
        }

        private func IsSimpleNumericIndex(index IOperation) bool -> switch index {
            case ILocalReferenceOperation, IParameterReferenceOperation: true
            case conversion is IConversionOperation: conversion.IsImplicit &&
                !conversion.Conversion.IsUserDefined &&
                IsSimpleNumericIndex(conversion.Operand)
            default: false
        }

        private func UnstableMixedNumericReceiver(storage IOperation) IOperation? {
            if storage is IPropertyReferenceOperation property &&
                property.Instance is {} instance &&
                !this.IsStableNumericReceiver(instance) &&
                this.context.GetRawCSharpOperationType(instance, RawRoslynTypeReason.SyntaxDispatch) is
            ITypeParameterSymbol{IsReferenceType: false, IsValueType: false} {
                return instance
            }
            return nil
        }

        private func LowerNumericUpdate(
            source ExpressionSyntax,
            operand ExpressionSyntax,
            storage IOperation,
            storageType ITypeSymbol?,
            computation ITypeSymbol?,
            op string,
            rhs() -> GExpression,
            isPostfix bool,
            rhsMaySuspend bool = false
        ) BlockExpression {
            let statements = List[GStatement]()
            let translated = this.TranslateAssignmentTarget(operand)!!
            if storage is IPropertyReferenceOperation property &&
                !property.Property.ReturnsByRef &&
                this.UnstableMixedNumericReceiver(storage) is {} instance &&
                this.NumericReceiverHasWritableStorage(instance) &&
                this.context.GetRawCSharpOperationType(instance, RawRoslynTypeReason.SyntaxDispatch) is
            ITypeParameterSymbol parameter {
                return this.LowerMixedGenericNumericUpdate(
                    source,
                    translated,
                    instance,
                    parameter,
                    storageType,
                    computation,
                    op,
                    rhs,
                    isPostfix,
                    rhsMaySuspend
                )
            }
            let target = this.SnapshotNumericUpdateTarget(translated, storage, statements, rhsMaySuspend)
            let previous = if isPostfix { this.SpillOperand(target, statements, forceNonTrivial: true) } else { target }
            let wide = this.ConvertNumericWidth(previous, storageType, computation, operand.GetLocation())
            var value = this.ConvertNumericUpdateResult(BinaryExpression(wide, op, rhs()), storageType, source)
            if rhsMaySuspend {
                // Read before suspension and reconstruct the store after suspension.
                value = this.SpillOperand(value, statements, forceNonTrivial: true)
            }
            if isPostfix {
                statements.Add(AssignmentStatement(target, value))
                return BlockExpression(statements, previous)
            }
            return BlockExpression(statements, AssignmentExpression(target, value))
        }

        private func LowerMixedGenericNumericUpdate(
            source ExpressionSyntax,
            target GExpression,
            instance IOperation,
            parameter ITypeParameterSymbol,
            storageType ITypeSymbol?,
            computation ITypeSymbol?,
            op string,
            rhs() -> GExpression,
            isPostfix bool,
            rhsMaySuspend bool
        ) BlockExpression {
            let statements = List[GStatement]()
            let receiver = switch target {
                case member is MemberAccessExpression: member.Target
                case index is IndexExpression: index.Target
                default: default(GExpression?)
            }
            if receiver == nil {
                this.context.ReportUnsupported(source, "cannot preserve the storage of this generic update receiver.")
                return BlockExpression(statements, target)
            }
            let location = source.GetLocation()
            let mapped = this.typeMapper.Map(parameter, this.context, location)
            let isValue = this.SpillOperand(MemberAccessExpression(TypeOfExpression(mapped), "IsValueType"), statements)
            let slot = if rhsMaySuspend {
                this.SnapshotRecoverableNumericTarget(receiver, instance, statements)
            } else {
                this.CaptureNumericReference(receiver, statements)
            }
            // Save the class instance before the index or RHS edits its storage.
            let referenceName = this.NewSpillName()
            let probe = List[GStatement]()
            if rhsMaySuspend && target is IndexExpression {
                ProbeNumericReceiverStorage(slot, instance, probe)
            }
            statements.Add(
                LocalDeclarationStatement(
                    BindingKind.Var,
                    referenceName,
                    nil,
                    IfExpression(isValue, DefaultValueExpression(mapped), slot, thenStatements: probe)
                )
            )
            let reference = IdentifierExpression(referenceName)
            var valueTarget GExpression
            var referenceTarget GExpression
            if target is IndexExpression index {
                let indices = this.SnapshotNumericIndices(index, statements)
                valueTarget = IndexExpression(slot, indices)
                referenceTarget = IndexExpression(reference, indices)
            } else {
                let member = cast[MemberAccessExpression](target)
                valueTarget = MemberAccessExpression(slot, member.MemberName, member.IsArrow)
                referenceTarget = MemberAccessExpression(reference, member.MemberName, member.IsArrow)
            }
            let old = this.SpillOperand(IfExpression(isValue, valueTarget, referenceTarget), statements)
            let wide = this.ConvertNumericWidth(old, storageType, computation, location)
            let value = this.SpillOperand(
                this.ConvertNumericUpdateResult(BinaryExpression(wide, op, rhs()), storageType, source),
                statements
            )
            statements.Add(
                IfStatement(
                    isValue,
                    BlockStatement([]GStatement{AssignmentStatement(valueTarget, value, isVoid: true)}),
                    BlockStatement([]GStatement{AssignmentStatement(referenceTarget, value, isVoid: true)})
                )
            )
            return BlockExpression(statements, if isPostfix { old } else { value })
        }

        private func SnapshotNumericUpdateTarget(
            target GExpression,
            storage IOperation,
            statements List[GStatement],
            rhsMaySuspend bool
        ) GExpression {
            if rhsMaySuspend || this.IsStableNumericTarget(storage) {
                return this.SnapshotRecoverableNumericTarget(target, storage, statements)
            }
            if storage is IPropertyReferenceOperation property && !property.Property.ReturnsByRef {
                return this.SnapshotRecoverableNumericTarget(target, storage, statements, captureValueReceiver: true)
            }
            if target is IdentifierExpression &&
                !(storage is ILocalReferenceOperation local && local.Local.RefKind != RefKind.None) &&
                !(storage is IParameterReferenceOperation parameter && parameter.Parameter.RefKind != RefKind.None) {
                return target
            }
            return this.CaptureNumericReference(target, statements)
        }

        private func NumericReceiverHasWritableStorage(instance IOperation) bool {
            if !this.IsReadOnlyAddressableStorageOperation(instance) {
                return false
            }
            if this.context.GetRawCSharpOperationType(instance, RawRoslynTypeReason.SyntaxDispatch)
            is ITypeParameterSymbol{IsReferenceType: false} {
                return this.IsWritableConstrainedReceiver(instance, instance.Syntax.SpanStart)
            }
            return switch instance {
                case local is ILocalReferenceOperation:
                local.Local.RefKind != RefKind.In && local.Local.RefKind != RefKind.RefReadOnly
                case parameter is IParameterReferenceOperation:
                parameter.Parameter.RefKind != RefKind.In &&
                    parameter.Parameter.RefKind != RefKind.RefReadOnly &&
                    parameter.Parameter.RefKind != RefKind.RefReadOnlyParameter
                case field is IFieldReferenceOperation:
                !field.Field.IsReadOnly &&
                    (
                        !(field.Instance is {} parent) ||
                            this
                                .context
                                .GetRawCSharpOperationType(parent, RawRoslynTypeReason.SyntaxDispatch)
                                ?.IsReferenceType == true ||
                            this.NumericReceiverHasWritableStorage(parent)
                    )
                case property is IPropertyReferenceOperation: property.Property.ReturnsByRef
                case invocation is IInvocationOperation: invocation.TargetMethod.ReturnsByRef
                default: true
            }
        }

        private func IsStableNumericTarget(storage IOperation?) bool -> switch storage {
            case local is ILocalReferenceOperation:
            local.Local.RefKind == RefKind.None &&
                !this.IsClosureAssignedVariable(local.Local) &&
                !this.IsSymbolReassigned(local.Local, this.state.CurrentBodyScope)
            case parameter is IParameterReferenceOperation:
            parameter.Parameter.RefKind == RefKind.None &&
                !this.IsClosureAssignedVariable(parameter.Parameter) &&
                !parameter
                    .Parameter
                    .DeclaringSyntaxReferences
                    .Any(
                        (reference SyntaxReference) -> reference.GetSyntax().Parent?.Parent is TypeDeclarationSyntax
                    ) &&
                !this.IsSymbolReassigned(parameter.Parameter, this.state.CurrentBodyScope)
            case array is IArrayElementReferenceOperation:
            this.IsStableNumericReceiver(array.ArrayReference) &&
                array.Indices.All((index IOperation) -> index.ConstantValue.HasValue)
            case field is IFieldReferenceOperation:
            field.Instance == nil ||
                field.Instance is IInstanceReferenceOperation ||
                this.IsStableNumericReceiver(field.Instance) &&
                this
                    .context
                    .GetRawCSharpOperationType(field.Instance, RawRoslynTypeReason.SyntaxDispatch)
                    ?.IsValueType != true
            default: false
        }

        // A stable field location can still hold a different receiver after the right operand runs.
        private func IsStableNumericReceiver(receiver IOperation?) bool -> switch receiver {
            case field is IFieldReferenceOperation: field.Field.IsReadOnly && this.IsStableNumericTarget(field)
            case ILocalReferenceOperation, IParameterReferenceOperation: this.IsStableNumericTarget(receiver)
            default: false
        }

        private func SnapshotRecoverableNumericTarget(
            target GExpression,
            storage IOperation,
            statements List[GStatement],
            captureValueReceiver bool = false
        ) GExpression {
            if target is IndexExpression index {
                let instance = if storage is IArrayElementReferenceOperation array {
                    array.ArrayReference
                } else {
                    (storage as IPropertyReferenceOperation)?.Instance
                }
                let receiver = this.SnapshotRecoverableNumericReceiver(
                    index.Target,
                    instance,
                    statements,
                    captureValueReceiver
                )
                if !captureValueReceiver &&
                    storage is IPropertyReferenceOperation &&
                    instance != nil &&
                    this
                        .context
                        .GetRawCSharpOperationType(instance, RawRoslynTypeReason.SyntaxDispatch)
                        ?.IsReferenceType == false {
                    ProbeNumericReceiverStorage(receiver, instance, statements)
                }
                return IndexExpression(receiver, this.SnapshotNumericIndices(index, statements))
            }
            if target is MemberAccessExpression member {
                let instance = if storage is IFieldReferenceOperation field {
                    field.Instance
                } else {
                    (storage as IPropertyReferenceOperation)?.Instance
                }
                return MemberAccessExpression(
                    this.SnapshotRecoverableNumericReceiver(member.Target, instance, statements, captureValueReceiver),
                    member.MemberName,
                    member.IsArrow
                )
            }
            return target
        }

        private func SnapshotNumericIndices(index IndexExpression, statements List[GStatement]) List[GExpression] {
            let indices = List[GExpression]()
            for arg in index.Indices {
                indices.Add(
                    if arg is FromEndIndexExpression fromEnd {
                        FromEndIndexExpression(this.SpillOperand(fromEnd.Operand, statements, forceNonTrivial: true))
                    } else {
                        this.SpillOperand(arg, statements, forceNonTrivial: !(arg is LiteralExpression))
                    }
                )
            }
            return indices
        }

        private func SnapshotRecoverableNumericReceiver(
            receiver GExpression,
            instance IOperation?,
            statements List[GStatement],
            captureValueReceiver bool
        ) GExpression {
            if instance == nil || instance is IInstanceReferenceOperation {
                return receiver
            }
            let referenceOnly = this
                .context
                .GetRawCSharpOperationType(instance, RawRoslynTypeReason.SyntaxDispatch)
                ?.IsReferenceType == true
            let writable = this.NumericReceiverHasWritableStorage(instance)
            if receiver is IdentifierExpression &&
                this.IsStableNumericReceiver(instance) &&
                (referenceOnly || writable) {
                return receiver
            }
            if referenceOnly {
                return this.SpillOperand(receiver, statements, forceNonTrivial: true)
            }
            // Capture a temporary or defensive copy once, but do not copy writable struct storage.
            if !writable {
                let name = this.NewSpillName()
                statements.Add(LocalDeclarationStatement(BindingKind.Var, name, nil, receiver))
                return IdentifierExpression(name)
            }
            return if captureValueReceiver {
                this.CaptureNumericReference(receiver, statements)
            } else {
                this.SnapshotRecoverableNumericTarget(receiver, instance, statements)
            }
        }

        private func CaptureNumericReference(value GExpression, statements List[GStatement]) GExpression {
            let name = this.NewSpillName()
            statements.Add(LocalDeclarationStatement(BindingKind.Var, name, nil, value, isRefAlias: true))
            return IdentifierExpression(name)
        }

        private func ConvertNumericUpdateResult(
            value GExpression,
            result ITypeSymbol?,
            source ExpressionSyntax
        ) GExpression {
            var resultValue = value
            let location = source.GetLocation()
            var intermediate ITypeSymbol? = nil
            let underlying = NarrowEnumUnderlying(result)
            if underlying != nil {
                // Truncate to the CLR enum width before restoring the enum type.
                let storage = if SymbolEqualityComparer.Default.Equals(result, UnwrapNullable(result)) {
                    underlying
                } else {
                    this.NullableOperatorType(underlying)
                }
                resultValue = this.CoerceOperandTo(resultValue, storage, location)
                intermediate = storage
            } else if EnumUnderlying(result) is {} width {
                intermediate = if SymbolEqualityComparer.Default.Equals(result, UnwrapNullable(result)) {
                    width
                } else {
                    this.NullableOperatorType(width)
                }
            }
            resultValue = this.ConvertNumericWidth(resultValue, intermediate, result, location)
            return this.PreserveProjectChecked(resultValue, source)
        }

        private func TranslateEnumCast(
            source CastExpressionSyntax,
            value GExpression?,
            from ITypeSymbol?,
            to ITypeSymbol?
        ) GExpression? {
            let location = source.GetLocation()
            if EnumUnderlying(from) is {SpecialType: SpecialType.System_UInt32} unsignedWidth &&
                TryGetNumericKind(to, out var destinationKind) &&
                (
                    this.IsInCheckedContext(source) ||
                        destinationKind is (
                            SpecialType.System_Int64 or
                                SpecialType.System_UInt64 or
                                SpecialType.System_Single or
                                SpecialType.System_Double or
                                SpecialType.System_Decimal
                        )
                ) {
                if this.context.SemanticModel.GetConstantValue(source.Expression).Value is uint32 constantValue &&
                    constantValue <= uint32(int32.MaxValue) {
                    return nil
                }
                var storage = value
                var storageType = from
                // A non-nullable destination reads the value first. The lifted form is a block,
                // which an expression tree cannot contain.
                if SymbolEqualityComparer.Default.Equals(to, UnwrapNullable(to)) &&
                    !SymbolEqualityComparer.Default.Equals(from, UnwrapNullable(from)) {
                    storage = MemberAccessExpression(value, "Value")
                    storageType = UnwrapNullable(from)
                }
                let width = if SymbolEqualityComparer.Default.Equals(storageType, UnwrapNullable(storageType)) {
                    unsignedWidth
                } else {
                    this.NullableOperatorType(unsignedWidth)
                }
                // Reinterpret storage as uint32 before the C# numeric conversion, even in a checked context.
                let unsigned = CheckedExpression(
                    this.ConvertNumericWidth(storage, storageType, width, location),
                    isChecked: false
                )
                return if SymbolEqualityComparer.Default.Equals(width, to) {
                    unsigned
                } else {
                    this.PreserveProjectChecked(this.ConvertNumericWidth(unsigned, width, to, location), source)
                }
            }
            // Issue #7381: a `uint` enum is stored as int32. A checked conversion must test
            // the C# uint range first, and then keep the bits.
            if EnumUnderlying(to) is {SpecialType: SpecialType.System_UInt32} unsignedTarget &&
                (TryGetNumericKind(from, out _) || UnwrapNullable(from)?.TypeKind == TypeKind.Enum) &&
                CanLeaveInt32Range(from) &&
                EnumUnderlying(from)?.SpecialType != SpecialType.System_UInt32 &&
                !this.IsInt32RangeConstant(source.Expression) &&
                this.IsLexicallyChecked(source) &&
                this.context.SemanticModel.GetOperation(source) is IConversionOperation{OperatorMethod: nil} {
                // Only a nullable source needs a nullable intermediate. Its lifting is a
                // block, which an expression tree cannot contain.
                let width = if SymbolEqualityComparer.Default.Equals(from, UnwrapNullable(from)) ||
                    SymbolEqualityComparer.Default.Equals(to, UnwrapNullable(to)) {
                    unsignedTarget
                } else {
                    this.NullableOperatorType(unsignedTarget)
                }
                let ranged = CheckedExpression(this.ConvertNumericWidth(value, from, width, location), isChecked: true)
                return CheckedExpression(this.ConvertNumericWidth(ranged, width, to, location), isChecked: false)
            }
            let underlying = NarrowEnumUnderlying(to)
            if underlying == nil ||
                SymbolEqualityComparer.Default.Equals(from, to) ||
                (!TryGetNumericKind(from, out _) && UnwrapNullable(from)?.TypeKind != TypeKind.Enum) ||
                this.context.SemanticModel.GetOperation(source) is not IConversionOperation{OperatorMethod: nil} {
                return nil
            }
            let width = if SymbolEqualityComparer.Default.Equals(to, UnwrapNullable(to)) {
                underlying
            } else {
                this.NullableOperatorType(underlying)
            }
            let narrowed = if SymbolEqualityComparer.Default.Equals(from, width) {
                value
            } else {
                this.ConvertNumericWidth(value, from, width, location)
            }
            return this.ConvertNumericWidth(narrowed, width, to, location)
        }

        private func IsInt32RangeConstant(expression ExpressionSyntax) bool {
            let constant = this.context.SemanticModel.GetConstantValue(expression)
            if !constant.HasValue || constant.Value == nil {
                return false
            }
            let value = Convert.ToDouble(constant.Value, CultureInfo.InvariantCulture)
            return value >= 0.0 && value <= float64(int32.MaxValue)
        }

        private func ConvertNumericWidth(
            value GExpression?,
            source ITypeSymbol?,
            destination ITypeSymbol?,
            location Location
        ) GExpression {
            let scalarSource = UnwrapNullable(source)
            let scalarDestination = UnwrapNullable(destination)
            if scalarSource == nil || (EnumUnderlying(source) == nil && EnumUnderlying(destination) == nil) {
                return this.CoerceOperandTo(value, destination, location)
            }
            let liftedDestination = !SymbolEqualityComparer.Default.Equals(destination, scalarDestination)
            if SymbolEqualityComparer.Default.Equals(source, scalarSource) {
                let scalar = this.CoerceOperandTo(value, scalarDestination, location)
                return if liftedDestination { this.CoerceOperandTo(scalar, destination, location) } else { scalar }
            }
            if !liftedDestination {
                return this.CoerceOperandTo(MemberAccessExpression(value, "Value"), destination, location)
            }
            // G# has no direct nullable enum conversion. Convert its value only when present.
            let name = this.NewSpillName()
            let scalar = this.CoerceOperandTo(IdentifierExpression(name), scalarDestination, location)
            let nullable = this.typeMapper.Map(destination, this.context, location)
            return IfLetExpression(
                []IfLetBinding{IfLetBinding(name, value)},
                nil,
                ConversionExpression(nullable, scalar),
                DefaultValueExpression(nullable)
            )
        }

        private func Int32OperatorType(lifted bool) ITypeSymbol {
            let scalar = this.context.Compilation.GetSpecialType(SpecialType.System_Int32)
            return if lifted { this.NullableOperatorType(scalar) } else { cast[ITypeSymbol](scalar) }
        }

        private func NullableOperatorType(scalar ITypeSymbol) ITypeSymbol ->
        this.context.Compilation.GetSpecialType(SpecialType.System_Nullable_T).Construct(scalar)

        private func IsInCheckedContext(source ExpressionSyntax) bool ->
        AuthoredCheckedContext(source) ?? this.context.Compilation.Options.CheckOverflow

        // The C# overflow context. Unlike (cref:AuthoredCheckedContext), it reaches
        // into lambdas and local functions, as C# does (issue #7381).
        private func IsLexicallyChecked(source ExpressionSyntax) bool {
            for node in source.Ancestors() {
                switch node {
                    case expression is CheckedExpressionSyntax {
                        return expression.IsKind(SyntaxKind.CheckedExpression)
                    }
                    case statement is CheckedStatementSyntax {
                        return statement.IsKind(SyntaxKind.CheckedStatement)
                    }
                }
            }
            return this.context.Compilation.Options.CheckOverflow
        }

        private func HasImplicitCheckedContext(source ExpressionSyntax) bool ->
        this.context.Compilation.Options.CheckOverflow && AuthoredCheckedContext(source) == nil

        private func PreserveProjectChecked(value GExpression, source ExpressionSyntax) GExpression ->
        if this.HasImplicitCheckedContext(source) { CheckedExpression(value, isChecked: true) } else { value }

        private func PreserveProjectCheckedOperator(value GExpression?, source ExpressionSyntax) GExpression? {
            if value is CheckedExpression || !this.HasImplicitCheckedContext(source) {
                return value
            }
            return switch this.context.SemanticModel.GetOperation(source) {
                case IBinaryOperation{IsChecked: true, OperatorMethod: nil},
                IUnaryOperation{IsChecked: true, OperatorMethod: nil},
                IIncrementOrDecrementOperation{IsChecked: true, OperatorMethod: nil},
                ICompoundAssignmentOperation{IsChecked: true, OperatorMethod: nil},
                IConversionOperation{IsChecked: true, OperatorMethod: nil}:
                CheckedExpression(value, isChecked: true)
                default: value
            }
        }

        private func PreserveProjectCheckedStatement(
            source ExpressionSyntax,
            statement GStatement,
            expression() -> GExpression
        ) GStatement {
            if this.HasImplicitCheckedContext(source) && this.context.SemanticModel.GetOperation(source) is
            ICompoundAssignmentOperation{IsChecked: true, OperatorMethod: nil} or
                IIncrementOrDecrementOperation{IsChecked: true, OperatorMethod: nil} {
                return ExpressionStatement(CheckedExpression(expression(), isChecked: true), isVoid: true)
            }
            return statement
        }

        shared {
            private func EnumUnderlying(type ITypeSymbol?) ITypeSymbol? ->
            (UnwrapNullable(type) as INamedTypeSymbol)?.EnumUnderlyingType

            private func ProbeNumericReceiverStorage(
                receiver GExpression,
                instance IOperation,
                statements List[GStatement]
            ) {
                // Check the array or field address before evaluating the indexer arguments.
                if receiver is not IdentifierExpression &&
                    instance is IArrayElementReferenceOperation or
                    IFieldReferenceOperation {
                    statements.Add(LocalDeclarationStatement(BindingKind.Let, "_", nil, receiver))
                }
            }

            private func NumericUpdateExpression(update BlockExpression) GExpression? ->
            if update.Statements.Count == 0 { update.Value } else { update }

            private func NumericUpdateStatement(update BlockExpression, source ExpressionSyntax) GStatement {
                if update.Value is not AssignmentExpression stored {
                    if source.Parent is ForStatementSyntax {
                        return ExpressionStatement(ParenthesizedExpression(update), isVoid: true)
                    }
                    return BlockStatement(update.Statements)
                }
                let assignment = AssignmentStatement(stored.Target, stored.Value, isVoid: true)
                if update.Statements.Count == 0 {
                    return assignment
                }
                if source.Parent is ForStatementSyntax {
                    // Do not let the parser read an update block as the loop body.
                    return ExpressionStatement(ParenthesizedExpression(update), isVoid: true)
                }
                return BlockStatement(List[GStatement](update.Statements){assignment})
            }

            private func AuthoredCheckedContext(source ExpressionSyntax) bool? {
                for node in source.Ancestors() {
                    switch node {
                        case expression is CheckedExpressionSyntax {
                            return expression.IsKind(SyntaxKind.CheckedExpression)
                        }
                        case statement is CheckedStatementSyntax {
                            return statement.IsKind(SyntaxKind.CheckedStatement)
                        }
                        case AnonymousFunctionExpressionSyntax, LocalFunctionStatementSyntax {
                            return nil
                        }
                    }
                }
                return nil
            }

            // Whether a value of [`type`](paramref) can be outside `0..int.MaxValue`.
            private func CanLeaveInt32Range(type ITypeSymbol?) bool {
                let kind = EnumUnderlying(type)?.SpecialType ?? UnwrapNullable(type)?.SpecialType
                return kind is not(SpecialType.System_Byte or SpecialType.System_UInt16 or SpecialType.System_Char)
            }

            private func NarrowEnumUnderlying(type ITypeSymbol?) ITypeSymbol? ->
            if UnwrapNullable(type) is INamedTypeSymbol{TypeKind: TypeKind.Enum, EnumUnderlyingType: {} underlying}
            && IsNarrowInteger(underlying.SpecialType) {
                underlying
            } else {
                nil
            }

            private func IsNarrowInteger(kind SpecialType) bool -> kind == SpecialType.System_SByte ||
                kind == SpecialType.System_Byte ||
                kind == SpecialType.System_Int16 ||
                kind == SpecialType.System_UInt16 ||
                kind == SpecialType.System_Char
        }
    }
}
