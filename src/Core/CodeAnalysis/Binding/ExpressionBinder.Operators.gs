// <copyright file="ExpressionBinder.Operators.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Numerics
import System.Reflection
import System.Runtime.InteropServices
import System.Text
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Binding.Suspension
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.CodeAnalysis
import System.Diagnostics
import System.Threading

internal partial class ExpressionBinder {
    private func BindUnaryExpression(syntax UnaryExpressionSyntax) BoundExpression {
        // Phase 5.5 / ADR-0022: prefix `<-ch` is a channel-receive expression,
        // not a unary operator. Route to a dedicated binder so the operator
        // table doesn't need a per-element-type entry.
        if syntax.OperatorToken.Kind == SyntaxKind.LeftArrowToken {
            return BindChannelReceiveExpression(syntax)
        }
        // ADR-0039: `&expr` — address-of (managed by-ref pointer).
        if syntax.OperatorToken.Kind == SyntaxKind.AmpersandToken {
            return BindAddressOfExpression(syntax)
        }
        // ADR-0039: `*expr` — dereference a by-ref pointer.
        if syntax.OperatorToken.Kind == SyntaxKind.StarToken {
            return BindDereferenceExpression(syntax)
        }
        // Issue #3684 (family F14) / ECMA-334 §12.9.3: the lexer types a
        // decimal literal one past int.MaxValue as `uint32` (it does not fit
        // int32), so `-2147483648` — plain `int32.MinValue`, and how every C#
        // corpus spells it — bound as a negation of uint32 and was rejected
        // outright with GS0128 (`-` is not defined for uint32). C# resolves
        // this at the token level: a decimal literal whose value is exactly
        // 2^31 and which sits IMMEDIATELY under a unary minus is an `int32`.
        // The enum-member folder (DeclarationBinder.TryFoldEnumMemberValue,
        // issue #1912) already carried this rule; mirror it for the general
        // expression position so the two agree.
        if IsNegatedInt32MinValueLiteral(syntax.OperatorToken.Kind, syntax.Operand) {
            return BoundLiteralExpression(nil, int32.MinValue, TypeSymbol.Int32)
        }
        if IsNegatedInt64MinValueLiteral(syntax.OperatorToken.Kind, syntax.Operand) {
            return BoundLiteralExpression(nil, int64.MinValue, TypeSymbol.Int64)
        }
        var boundOperand = BindExpression(syntax.Operand)
        if boundOperand.Type == TypeSymbol.Error {
            ReportUnresolvedTargetlessValues(boundOperand)
            // An operand that is a failed member access keeps its receiver (#6127), as a binary one does.
            return BoundErrorExpression.WithFailedOperands(boundOperand)
        }
        // Issue #2616 / ECMA-334 §14.2.6.1: char participates in unary numeric
        // promotion as int32. Promote before operator lookup so the bound
        // operand, operator signature, evaluator value, and emitted stack type
        // all agree; recording a char operand with an int32 result would leave
        // the interpreter operating on a boxed Char.
        if TryGetPromotedCharUnaryType(syntax.OperatorToken.Kind, boundOperand.Type, out var promotedUnaryType) {
            boundOperand = conversions.BindConversion(
                syntax.Operand.Location,
                boundOperand,
                Invariant.Required(
                    promotedUnaryType,
                    "a promoted char operand has a target type",
                    expression: "promotedUnaryType"
                )
            )
        }
        ReportNullAssertionIfRedundant(syntax.OperatorToken, boundOperand)
        // ADR-0186 §6: a user-written `!!` over a `T!` operand IS §4's
        // coercion, spelled explicitly — "the explicit spelling of a
        // conversion the compiler would otherwise perform implicitly at the
        // same point". It therefore gets §4's attributable message too, so a
        // migrated corpus's existing `!!` does not silently produce a worse
        // diagnostic than the implicit coercion beside it would have.
        // `--platform-nil-checks=off` does NOT reach here: the switch governs
        // checks the compiler *inserts*, never one the author wrote — hence
        // `suppressible: false`.
        if syntax.OperatorToken.Kind == SyntaxKind.BangBangToken &&
            boundOperand.Type.ReferenceNullability == ReferenceNullabilityKind.Platform {
            return binderCtx.InsertPlatformCheck(
                boundOperand,
                syntax.OperatorToken.Location,
                "an explicit '!!'",
                suppressible: false
            )
        }
        let boundOperator BoundUnaryOperator? = BoundUnaryOperator.Bind(syntax.OperatorToken.Kind, boundOperand.Type)
        if boundOperator == nil {
            // Stream D: try user-defined `func (a T) operator <op>() R` on the
            // operand's user type. Issue #2377: the operator is a static,
            // SpecialName `op_*` method on the struct/class (StaticMethods),
            // NOT an instance method — the receiver-clause `a` is preserved
            // only as the operator's first formal parameter (Parameters[0],
            // Parameters.Length==1 for unary ops). Extension-function
            // fallback (non-owned receiver types) also covered.
            let userOpName string? = OperatorNames.TryGetUnaryName(syntax.OperatorToken.Kind)
            if userOpName != nil && boundOperand.Type != nil {
                var userOp FunctionSymbol? = nil
                if boundOperand.Type is StructSymbol operandStruct &&
                    TypeMemberModel.TryGetStaticMethodIncludingInherited(operandStruct, userOpName, out var structOp) {
                    userOp = structOp
                } else if $scope.TryLookupExtensionFunction(boundOperand.Type, userOpName, out var extOp) {
                    userOp = extOp
                }
                if userOp != nil && userOp.Parameters.Length == 1 {
                    let convertedOperand = conversions.BindConversion(
                        syntax.Operand.Location,
                        boundOperand,
                        userOp.Parameters[0].Type
                    )
                    return BoundCallExpression(nil, userOp, ImmutableArray.Create(convertedOperand))
                }
            }
            // Stream C: fall back to a public-static unary `op_*` method on
            // the operand's CLR type (`-time`, `~bits`, ...).
            var ambiguous = false
            if CallBindingHandleQueries.HasConcreteClrBacking(boundOperand.Type) &&
                ClrOperatorResolution.TryResolveUnary(
                    syntax.OperatorToken.Kind,
                    boundOperand.Type,
                    out var clrMethod,
                    out ambiguous,
                    $scope.References
                ) {
                return BoundClrUnaryOperatorExpression(
                    nil,
                    syntax.OperatorToken.Kind,
                    boundOperand,
                    clrMethod,
                    ClrNullability.GetReturnTypeSymbol(clrMethod)
                )
            } else if ambiguous {
                Diagnostics.ReportAmbiguousOverload(
                    syntax.OperatorToken.Location,
                    syntax.OperatorToken.Text,
                    candidateCount: 2
                )
                return BoundErrorExpression.WithFailedOperands(boundOperand)
            }
            Diagnostics.ReportUndefinedUnaryOperator(
                syntax.OperatorToken.Location,
                syntax.OperatorToken.Text,
                boundOperand.Type ?? TypeSymbol.Error
            )
            // The operand keeps its answers in the semantic model (#6187).
            return BoundErrorExpression.WithFailedOperands(boundOperand)
        }
        // Issue #2023: unary negation on an integral operand bound inside a
        // `checked` context traps on overflow (e.g. `checked(-int.MinValue)`),
        // mirroring #1881's checked Sum/Difference/Product. Mirroring
        // BoundBinaryExpression, the flag is threaded unconditionally from
        // the current checked/unchecked context; every operator kind other
        // than Negation (and Negation over float/double/decimal, which never
        // overflows) simply ignores it downstream.
        return BoundUnaryExpression(nil, boundOperator, boundOperand, binderCtx.IsCheckedContext)
    }

    /// Issue #3501 (!! reduction): reports GS0536 when a user-written
    /// `!!` asserts a value whose bound type — narrowing included, since
    /// reads come back with their narrowed type — is already non-nullable.
    /// The assertion is then a no-op the author (or cs2gs's polish pass,
    /// which strips exactly these spans) can drop. Shared by every syntax
    /// path that binds a user `!!`.
    /// @param operatorToken The `!!` operator token.
    /// @param operand The bound operand.
    private func ReportNullAssertionIfRedundant(operatorToken SyntaxToken, operand BoundExpression) {
        // Generated trees (`.g.gs`) are rewritten on every build — advisory
        // polish warnings there are pure noise nobody can act on, the same
        // reason the ADR-0169 analyzer driver skips generated code.
        if operatorToken.Location.FileName?.EndsWith(".g.gs", StringComparison.OrdinalIgnoreCase) == true {
            return
        }
        // ADR-0186 §6/§7: a `T!` operand is NEVER redundant. The value may
        // genuinely be nil — that is what oblivious means — and the assertion
        // is the explicit spelling of the `T! -> T` coercion ADR-0186 §4 would
        // otherwise insert implicitly at the same point, emitting the same
        // check. Flagging it would tell an author (and cs2gs's polish pass,
        // which strips exactly these spans) to delete a real runtime guard.
        if operatorToken.Kind == SyntaxKind.BangBangToken &&
            operand.Type != nil &&
            operand.Type != TypeSymbol.Error &&
            !operand.Type.IsStatedNullable &&
            operand.Type.ReferenceNullability != ReferenceNullabilityKind.Platform &&
            !(operand.Type is TypeParameterSymbol tpOperand && !Binder.SatisfiesNotNullConstraint(tpOperand)) {
            Diagnostics.ReportRedundantNullAssertion(operatorToken.Location)
        }
    }

    /// ADR-0039: Binds `&expr` — takes managed pointer to an lvalue.
    private func BindAddressOfExpression(syntax UnaryExpressionSyntax) BoundExpression {
        // ADR-0061: `&(cond ? a : b)` and `&cond ? a : b` (parser tail
        // form). Dispatch to the conditional ref-argument binder, which
        // produces a BoundConditionalAddressExpression of type `T&`.
        // The operand may be wrapped in parens by the parser; unwrap.
        var rawOperand = syntax.Operand
        while rawOperand is ParenthesizedExpressionSyntax pen {
            rawOperand = pen.Expression
        }
        let previousSuppressedIndices = binderCtx.SuppressedMovableFixedBufferIndexSyntaxes
        if binderCtx.InUnsafeContext {
            var suppressedIndices HashSet[IndexExpressionSyntax]? = nil
            CollectAddressedIndexSyntaxes(rawOperand, ref suppressedIndices)
            binderCtx.SuppressedMovableFixedBufferIndexSyntaxes = suppressedIndices
        }
        var operand BoundExpression
        try {
            if rawOperand is ConditionalRefArgumentExpressionSyntax condOperand {
                return conversions.BindConditionalRefArgument(
                    condOperand,
                    outerModifier: nil,
                    bindConditionalAddress: BindConditionalAddressCore
                )
            }
            // ADR-0062: a general conditional expression as the operand of `&`
            // binds to the conditional-address path (preserving ADR-0061 byref
            // safety) when both arms are lvalues of a common pointee type.
            if rawOperand is ConditionalExpressionSyntax generalCond {
                return BindConditionalAddressFromGeneral(generalCond, outerModifier: nil)
            }
            operand = BindExpression(syntax.Operand)
        } finally {
            binderCtx.SuppressedMovableFixedBufferIndexSyntaxes = previousSuppressedIndices
        }
        if operand is BoundErrorExpression {
            return operand
        }
        if operand is BoundClrMethodGroupExpression clrGroup {
            if clrGroup.Candidates.Length != 1 {
                Diagnostics.ReportFunctionPointerAddressOfMismatch(
                    syntax.OperatorToken.Location,
                    "taking the address requires an unsafe context and a single static, non-generic method"
                )
                return BoundErrorExpression.WithFailedOperands(clrGroup)
            }
            let method = clrGroup.Candidates[0]
            if !IsMethodAddressable(syntax, nil, method, clrGroup.Receiver != nil) {
                return BoundErrorExpression.WithFailedOperands(clrGroup)
            }
            let parameters = method.GetParameters()
            let parameterTypes = ImmutableArray.CreateBuilder[TypeSymbol](parameters.Length)
            let parameterKinds = ImmutableArray.CreateBuilder[RefKind](parameters.Length)
            let declaringType = method.DeclaringType
            let owner = clrGroup.DeclaringTypeSymbol ?? if declaringType != nil {
                ImportedTypeSymbol.GetWithoutNullability(declaringType, NullabilityFreeReason.TypeStructure)
            } else {
                default(ImportedTypeSymbol?)
            }
            if owner == nil {
                Diagnostics.ReportFunctionPointerAddressOfMismatch(
                    syntax.OperatorToken.Location,
                    "the imported method has no declaring type"
                )
                return BoundErrorExpression.WithFailedOperands(clrGroup)
            }
            for var i = 0; i < parameters.Length; i++ {
                parameterTypes.Add(MemberLookup.GetClrMethodParameterTypeSymbol(owner, method, i))
                parameterKinds.Add(RefCapabilities.GetFunctionPointerParameterRefKind(parameters[i]))
            }
            let returnType = MemberLookup.GetClrMethodReturnTypeSymbol(owner, method)
            let returnKind = RefCapabilities.GetReturnRefKind(method)
            var rawConventions object? = nil
            var isUnmanaged = false
            for attribute in method.GetCustomAttributesData() {
                if attribute.AttributeType.FullName != "System.Runtime.InteropServices.UnmanagedCallersOnlyAttribute" {
                    continue
                }
                isUnmanaged = true
                for named in attribute.NamedArguments {
                    if named.MemberName == "CallConvs" {
                        rawConventions = named.TypedValue.Value
                    }
                }
                break
            }
            if !KnownAttributes.TryReadUnmanagedCallConvs(
                rawConventions,
                out var conventions,
                out var conventionError
            ) {
                Diagnostics.ReportFunctionPointerAddressOfMismatch(
                    syntax.OperatorToken.Location,
                    conventionError ?? "invalid '@UnmanagedCallersOnly' calling conventions"
                )
                return BoundErrorExpression.WithFailedOperands(clrGroup)
            }
            if isUnmanaged {
                let detector = BlittableDetector()
                let disabled = method
                    .Module
                    .Assembly
                    .GetCustomAttributesData()
                    .Any(
                        (attribute CustomAttributeData) -> attribute.AttributeType.IsSameAs(
                            typeof(System.Runtime.CompilerServices.DisableRuntimeMarshallingAttribute)
                        )
                    )
                var invalid = if declaringType?.IsGenericType == true {
                    "the method and its containing type must not be generic"
                } else {
                    detector.GetUnmanagedCallbackPositionError(returnType, returnKind, true, nil, disabled)
                }
                for var i = 0; i < parameters.Length && invalid == nil; i++ {
                    invalid = detector.GetUnmanagedCallbackPositionError(
                        parameterTypes[i],
                        parameterKinds[i],
                        false,
                        parameters[i].Name,
                        disabled
                    )
                }
                if invalid != nil {
                    Diagnostics.ReportFunctionPointerAddressOfMismatch(syntax.OperatorToken.Location, invalid)
                    return BoundErrorExpression.WithFailedOperands(clrGroup)
                }
            }
            let fpType = if isUnmanaged {
                BindUnmanagedFunctionPointerType(syntax, conventions, parameterTypes.MoveToImmutable(), returnType)
            } else {
                FunctionPointerTypeSymbol.GetManaged(parameterTypes.MoveToImmutable(), returnType)
            }
            if fpType == nil {
                return BoundErrorExpression.WithFailedOperands(clrGroup)
            }
            let exactType = fpType.WithRefKinds(parameterKinds.MoveToImmutable(), returnKind)
            let resolved = BoundClrMethodGroupExpression(syntax, nil, method, exactType){
                DeclaringTypeSymbol = clrGroup.DeclaringTypeSymbol
            }
            // The wrapper keeps conversions from treating this pointer as a delegate method group.
            return BoundConversionExpression(syntax, exactType, resolved)
        }
        // ADR-0122 §9: `&StaticMethod` produces a function pointer with CIL `ldftn`.
        if operand is BoundMethodGroupExpression methodGroup {
            if methodGroup.Candidates.Length != 1 || methodGroup.Function == nil {
                Diagnostics.ReportFunctionPointerAddressOfMismatch(
                    syntax.OperatorToken.Location,
                    "the method is overloaded; '&Method' requires a single, unambiguous method"
                )
                return BoundErrorExpression.WithFailedOperands(methodGroup)
            }
            let target = methodGroup.Function
            if !IsMethodAddressable(syntax, target, nil, methodGroup.Receiver != nil) {
                return BoundErrorExpression.WithFailedOperands(methodGroup)
            }
            // Issue #2067: `&Foo.Private` (method-group-to-delegate /
            // function-pointer conversion) must enforce the declaring
            // struct's `protected`/`private` accessibility the same way
            // BindUserInstanceCall does for regular calls (issue #2058) —
            // this is a separate binder path (ldftn), so it needs its own gate.
            if target.StaticOwnerType is StructSymbol methodDeclaringType &&
                !AccessibilityChecker.IsAccessible(target.Accessibility, methodDeclaringType, getCurrentFunction()) {
                Diagnostics.ReportMemberInaccessible(
                    syntax.OperatorToken.Location,
                    target.Name,
                    methodDeclaringType.Name,
                    target.Accessibility
                )
            }
            let fpParamTypes = ImmutableArray.CreateBuilder[TypeSymbol](target.Parameters.Length)
            let fpParamKinds = ImmutableArray.CreateBuilder[RefKind](target.Parameters.Length)
            for p in target.Parameters {
                fpParamTypes.Add(if p.RefKind == RefKind.None { p.Type } else { ByRefTypeSymbol.Get(p.Type) })
                fpParamKinds.Add(p.RefKind)
            }
            let resultType = target.Type ?? TypeSymbol.Void
            let fpType = TryBindFunctionPointerTypeFromMethod(
                syntax,
                target,
                fpParamTypes.MoveToImmutable(),
                if target.ReturnRefKind == RefKind.None { resultType } else { ByRefTypeSymbol.Get(resultType) }
            )
            if fpType == nil {
                return BoundErrorExpression.WithFailedOperands(methodGroup)
            }
            return BoundFunctionPointerFromMethodExpression(
                syntax,
                target,
                fpType.WithRefKinds(fpParamKinds.MoveToImmutable(), target.ReturnRefKind)
            )
        }
        // GS9005: cannot take address of a constant binding. General block
        // expressions preserve the trailing lvalue's mutability contract.
        let ownReceiver = getCurrentFunction()?.ThisParameter
        if TryGetReadOnlyAddressTarget(operand, out var readOnlyVariable, ownReceiver) {
            // ADR-0060: address-of an `in` parameter would let callers write
            // through the pointer, defeating the read-only contract. Report
            // GS0237 instead of the generic "cannot take address of constant".
            if readOnlyVariable is ParameterSymbol inParam && RefCapabilities.IsReadOnlyParameterKind(inParam.RefKind) {
                Diagnostics.ReportCannotAssignToInParameter(syntax.OperatorToken.Location, inParam.Name)
            } else {
                Diagnostics.ReportCannotTakeAddressOfConstant(syntax.OperatorToken.Location, readOnlyVariable.Name)
            }
            return BoundErrorExpression.WithFailedOperands(operand)
        }
        // Lvalue check.
        if RefCapabilities.IsReadOnlyStorage(operand) ||
            RefCapabilities.IsCapturedValueTypeReceiverStorage(operand, ownReceiver) {
            Diagnostics.ReportCannotTakeAddressOfConstant(syntax.OperatorToken.Location, syntax.Operand.SpanText)
            return BoundErrorExpression.WithFailedOperands(operand)
        }
        if !IsLvalue(operand) {
            let exprText = syntax.Operand.SpanText
            Diagnostics.ReportCannotTakeAddressOfNonLvalue(syntax.OperatorToken.Location, exprText)
            return BoundErrorExpression.WithFailedOperands(operand)
        }
        return BoundAddressOfExpression(nil, operand, unmanaged: binderCtx.InUnsafeContext)
    }

    private func IsMethodAddressable(
        syntax UnaryExpressionSyntax,
        target FunctionSymbol?,
        method MethodInfo?,
        hasReceiver bool
    ) bool {
        var reason string? = nil
        if !binderCtx.InUnsafeContext {
            reason = "taking the address of a method requires an 'unsafe' context"
        } else if hasReceiver || target?.IsInstanceMethod == true || (method != nil && !method.IsStatic) {
            reason = "only a static or free function can be taken as a function pointer"
        } else if target?.IsGeneric == true || method?.ContainsGenericParameters == true {
            reason = "a generic method cannot be taken as a function pointer"
        } else if target?.HasTransformedPointerSignature == true {
            reason = "an async task-returning or suspending method cannot be taken as a function pointer"
        } else if target?.IsAbstract == true ||
            target?.IsNonPrivateInterfaceSlot == true ||
            method?.IsAbstract == true ||
            (method?.IsVirtual == true && method.DeclaringType?.IsInterface == true) {
            reason = "an abstract or virtual interface method cannot be taken as a function pointer"
        } else if method != nil && (method.CallingConvention & CallingConventions.VarArgs) != 0 {
            reason = "a variadic CLR method cannot be taken as a function pointer"
        } else if method != nil && !HasRepresentableMethodAddressModifiers(method) {
            reason = "the method signature contains unsupported modifiers"
        }
        if reason != nil {
            Diagnostics.ReportFunctionPointerAddressOfMismatch(syntax.OperatorToken.Location, reason)
            return false
        }
        return true
    }

    private func HasRepresentableMethodAddressModifiers(method MethodInfo) bool {
        let parameters = method.GetParameters()
        for parameter in parameters.Append(method.ReturnParameter) {
            let isReturn = parameter.Position < 0
            let kind = if isReturn {
                RefCapabilities.GetReturnRefKind(method)
            } else {
                RefCapabilities.GetFunctionPointerParameterRefKind(parameter)
            }
            for modifier in parameter.GetRequiredCustomModifiers() {
                let name = modifier.FullName
                let isReadOnlyModifier = name == "System.Runtime.InteropServices.InAttribute" ||
                    name == "System.Runtime.CompilerServices.IsReadOnlyAttribute"
                if !(isReadOnlyModifier && (kind == RefKind.In || (isReturn && kind == RefKind.RefReadOnly))) &&
                    !(name == "System.Runtime.InteropServices.OutAttribute" && kind == RefKind.Out) {
                    return false
                }
            }
            for modifier in parameter.GetOptionalCustomModifiers() {
                if modifier.FullName == "System.Runtime.CompilerServices.RequiresLocationAttribute" &&
                    (isReturn || kind != RefKind.RefReadOnly) {
                    return false
                }
            }
            for attribute in parameter.GetCustomAttributesData() {
                if attribute.AttributeType.FullName == "System.Runtime.CompilerServices.RequiresLocationAttribute" &&
                    (isReturn || kind != RefKind.RefReadOnly) {
                    return false
                }
            }
        }
        return true
    }

    private func TryBindFunctionPointerTypeFromMethod(
        syntax UnaryExpressionSyntax,
        target FunctionSymbol,
        parameterTypes ImmutableArray[TypeSymbol],
        returnType TypeSymbol
    ) FunctionPointerTypeSymbol? {
        let unmanagedAttr = KnownAttributes.FindUnmanagedCallersOnly(target.Attributes)
        if unmanagedAttr == nil {
            return FunctionPointerTypeSymbol.GetManaged(parameterTypes, returnType)
        }
        if !KnownAttributes.TryGetUnmanagedCallersOnlyCallConvs(
            unmanagedAttr,
            out var conventionNames,
            out var errorReason
        ) {
            Diagnostics.ReportFunctionPointerAddressOfMismatch(
                syntax.OperatorToken.Location,
                errorReason ?? "invalid '@UnmanagedCallersOnly' calling conventions"
            )
            return nil
        }
        return BindUnmanagedFunctionPointerType(syntax, conventionNames, parameterTypes, returnType)
    }

    private func BindUnmanagedFunctionPointerType(
        syntax UnaryExpressionSyntax,
        conventionNames ImmutableArray[string],
        parameterTypes ImmutableArray[TypeSymbol],
        returnType TypeSymbol
    ) FunctionPointerTypeSymbol? {
        if conventionNames.Length == 1 {
            let legacy CallingConvention? = switch conventionNames[0] {
                case "Cdecl": CallingConvention.Cdecl
                case "Stdcall": CallingConvention.StdCall
                case "Thiscall": CallingConvention.ThisCall
                case "Fastcall": CallingConvention.FastCall
                default: nil
            }
            if legacy is {} legacyConvention {
                return FunctionPointerTypeSymbol.Get(legacyConvention, parameterTypes, returnType)
            }
        }
        if conventionNames.IsEmpty {
            return FunctionPointerTypeSymbol.GetUnmanagedExtended(
                ImmutableArray[string].Empty,
                ImmutableArray[Type].Empty,
                parameterTypes,
                returnType
            )
        }
        let conventionClrTypes = ImmutableArray.CreateBuilder[Type](conventionNames.Length)
        for shortName in conventionNames {
            let metadataName = "System.Runtime.CompilerServices.CallConv" + shortName
            if !binderCtx.TryResolveType(metadataName, out var callConvType) {
                Diagnostics.ReportFunctionPointerAddressOfMismatch(
                    syntax.OperatorToken.Location,
                    "calling convention '${metadataName}' could not be resolved in the compilation's references"
                )
                return nil
            }
            conventionClrTypes.Add(callConvType)
        }
        return FunctionPointerTypeSymbol.GetUnmanagedExtended(
            conventionNames,
            conventionClrTypes.MoveToImmutable(),
            parameterTypes,
            returnType
        )
    }

    private func CollectAddressedIndexSyntaxes(
        expression ExpressionSyntax?,
        ref target HashSet[IndexExpressionSyntax]?
    ) {
        if expression == nil {
            return
        }
        switch expression {
            case parenthesized is ParenthesizedExpressionSyntax {
                CollectAddressedIndexSyntaxes(parenthesized.Expression, ref target)
            }
            case block is BlockExpressionSyntax {
                CollectAddressedIndexSyntaxes(block.Expression, ref target)
            }
            case checkedExpr is CheckedExpressionSyntax {
                CollectAddressedIndexSyntaxes(checkedExpr.Expression, ref target)
            }
            case conditional is ConditionalExpressionSyntax {
                CollectAddressedIndexSyntaxes(conditional.WhenTrue, ref target)
                CollectAddressedIndexSyntaxes(conditional.WhenFalse, ref target)
            }
            case condRef is ConditionalRefArgumentExpressionSyntax {
                CollectAddressedIndexSyntaxes(condRef.WhenTrue, ref target)
                CollectAddressedIndexSyntaxes(condRef.WhenFalse, ref target)
            }
            case refArg is RefArgumentExpressionSyntax {
                CollectAddressedIndexSyntaxes(refArg.Expression, ref target)
            }
            case ifExpr is IfExpressionSyntax {
                CollectAddressedIndexSyntaxes(ifExpr.ThenBlock, ref target)
                CollectAddressedIndexSyntaxes(ifExpr.ElseExpression, ref target)
            }
            case ifLetExpr is IfLetExpressionSyntax {
                CollectAddressedIndexSyntaxes(ifLetExpr.ThenBlock, ref target)
                CollectAddressedIndexSyntaxes(ifLetExpr.ElseExpression, ref target)
            }
            case switchExpr is SwitchExpressionSyntax {
                for arm in switchExpr.Arms {
                    CollectAddressedIndexSyntaxes(arm.Result, ref target)
                }
            }
            case accessor is AccessorExpressionSyntax {
                CollectAddressedIndexSyntaxes(accessor.RightPart, ref target)
            }
            case index is IndexExpressionSyntax {
                let set = target ?? HashSet[IndexExpressionSyntax](ReferenceEqualityComparer.Instance)
                let _ = set.Add(index)
                target = set
            }
        }
    }

    /// ADR-0039: Binds `*expr` — dereferences a managed pointer.
    private func BindDereferenceExpression(syntax UnaryExpressionSyntax) BoundExpression {
        // ADR-0122 §3 / issue #1033: `*void(expr)` is the cast to the
        // void-element pointer `*void` (the form cs2gs emits for a C#
        // `(void*)expr`, mirroring the `*uint8(p)` ≡ `(byte*)p` form). Because
        // `void` cannot bind as a value-producing conversion call, recognise
        // the syntactic shape `* void ( expr )` directly and reinterpret it as
        // a cast to `*void`. Handled before binding the operand so it is never
        // mistaken for a (rejected) dereference of a `*void` value.
        if binderCtx.InUnsafeContext &&
            syntax.Operand is CallExpressionSyntax voidCast &&
            voidCast.Identifier.Kind == SyntaxKind.IdentifierToken &&
            voidCast.Identifier.ValueText == "void" &&
            voidCast.TypeArgumentList == nil &&
            voidCast.NullableQuestionToken == nil &&
            voidCast.Arguments.Count == 1 {
            return BindExplicitCastOperand(voidCast.Arguments[0], PointerTypeSymbol.Get(TypeSymbol.Void))
        }
        // ADR-0122 §4 / issue #1034: `*Point(expr)` is the cast to a pointer to
        // a blittable user struct `*Point` — the struct analogue of the
        // primitive `*uint8(p)` cast and the `*void(p)` form. Because a struct
        // type name binds as a construction/conversion call rather than a
        // numeric conversion, recognise the syntactic shape `* IDENT ( expr )`
        // where IDENT names a blittable value struct in scope, and reinterpret
        // it as a cast to `*Struct`. Restricted to a pointer / native-int
        // argument so an ordinary struct construction `Point(x)` is unaffected.
        if PointerCastSyntax(syntax.Operand) is {} structCast &&
            lookupType(structCast.Identifier.ValueText) is {} castTarget &&
            BlittableDetector.IsManagedValueStructPointee(castTarget) {
            let castArg = BindExpression(structCast.Arguments[0])
            if castArg.Type is PointerTypeSymbol ||
                castArg.Type == TypeSymbol.NInt ||
                castArg.Type == TypeSymbol.NUInt ||
                castArg.Type == TypeSymbol.Int64 ||
                castArg.Type == TypeSymbol.UInt64 {
                binderCtx.RecordPointerEscapedArgument(castArg)
                return BoundConversionExpression(nil, PointerTypeSymbol.Get(castTarget), castArg)
            }
        }
        // Issue #6698: `*T({ stmts; tail })` is decided from the cast syntax and
        // its target, then binds as `{ stmts; *T(tail) }`, so the tail is
        // retargeted before cleanup lowering stores it in a result local.
        let blockPointee = PointerCastOfBlockPointee(syntax.Operand)
        let operand = if blockPointee is {} pointee {
            BindPointerCastOperand(cast[CallExpressionSyntax](syntax.Operand).Arguments[0], pointee)
        } else {
            BindExpression(syntax.Operand)
        }
        if operand is BoundErrorExpression {
            return operand
        }
        if ReportUnresolvedTargetlessValues(operand) {
            return BoundErrorExpression.WithFailedOperands(operand)
        }
        if blockPointee != nil && operand.Type is PointerTypeSymbol {
            return operand
        }
        // ADR-0122 / issue #1014: inside an unsafe context, `*<type>(expr)`
        // (e.g. `*uint8(p)`, the form cs2gs emits for a C# `(byte*)p` cast)
        // parses as a dereference of a conversion-call. Reinterpret it as a
        // *cast* to the unmanaged pointer type `*T`: reuse the inner operand of
        // the conversion (so we do NOT truncate, e.g. an `nint` to a byte) and
        // retarget it to `*T`. This never masks a real dereference — a value
        // produced by a numeric conversion is never a pointer.
        //
        // Issue #1925: the cast-recognition below must only fire for the
        // actual `* IDENT ( expr )` cast syntax, not for an arbitrary operand
        // that merely *binds* to a BoundConversionExpression. Pointer
        // arithmetic (`p + i`) lowers to a BoundConversionExpression back to
        // the pointer type (see LowerPointerOffset), so a genuine dereference
        // of a parenthesized pointer-arithmetic expression like `*(p + i)`
        // also binds its operand to a BoundConversionExpression whose Type is
        // the pointer type `*T` — without a syntax-shape guard this was
        // mistaken for a `*T(expr)` cast and rewrapped as `**T`.
        if PointerCastSyntax(syntax.Operand) != nil && RetargetPointerCast(operand) is {} pointerCast {
            return pointerCast
        }
        // ADR-0122 §3 / issue #1033: a true `*void` pointer carries no element
        // type and cannot be dereferenced directly; it must first be cast to a
        // typed pointer `*T` (e.g. `*int32(p)`).
        if TypeSymbol.IsVoidPointer(operand.Type) {
            Diagnostics.ReportVoidPointerOperationNotAllowed(syntax.OperatorToken.Location, "dereference")
            return BoundErrorExpression.WithFailedOperands(operand)
        }
        if ManagedReferenceTypes.TryGetElement(operand.Type, out _, out _) {
            let borrow = BorrowManagedReference(operand, syntax)
            return if borrow is BoundErrorExpression {
                borrow
            } else {
                cast[BoundExpression](BoundDereferenceExpression(syntax, borrow))
            }
        }
        if !TypeSymbol.TryGetPointeeType(operand.Type, out _) {
            Diagnostics.ReportUndefinedUnaryOperator(
                syntax.OperatorToken.Location,
                syntax.OperatorToken.Text,
                operand.Type
            )
            return BoundErrorExpression.WithFailedOperands(operand)
        }
        return BoundDereferenceExpression(nil, operand)
    }

    private func IsPointerCastPointee(pointee TypeSymbol) bool ->
    TypeSymbol.IsLegalPointeeType(pointee) || BlittableDetector.IsManagedValueStructPointee(pointee)

    /// The `T(expr)` operand of an unsafe `*T(expr)` pointer-cast spelling.
    /// A callable that shadows `T(expr)` construction shadows the cast, so `*T(expr)`
    /// dereferences its result; extension functions never do (ADR-0187).
    private func PointerCastSyntax(operand ExpressionSyntax) CallExpressionSyntax? {
        if !binderCtx.InUnsafeContext ||
            operand is not CallExpressionSyntax call ||
            call.Identifier.Kind != SyntaxKind.IdentifierToken ||
            call.TypeArgumentList != nil ||
            call.NullableQuestionToken != nil ||
            call.Arguments.Count != 1 ||
            overloads.CallableShadowsConstruction(call, nil) {
            return nil
        }
        return call
    }

    /// The pointee of an unsafe `*T({ ... })` cast, decided from its syntax and target.
    private func PointerCastOfBlockPointee(operand ExpressionSyntax) TypeSymbol? {
        if PointerCastSyntax(operand) is not{} call ||
            AssignmentTargetSyntaxFacts.UnwrapParentheses(call.Arguments[0]) is not BlockExpressionSyntax {
            return nil
        }
        let pointee = lookupType(call.Identifier.ValueText)
        return if pointee != nil && IsPointerCastPointee(pointee) { pointee } else { nil }
    }

    /// Binds the operand of a `*T(expr)` cast whose operand is a block:
    /// each block tail is bound as the plain `*T(tail)` cast would be.
    private func BindPointerCastOperand(syntax ExpressionSyntax, pointee TypeSymbol) BoundExpression {
        if AssignmentTargetSyntaxFacts.UnwrapParentheses(syntax) is BlockExpressionSyntax block {
            return BindBlockExpressionValue(
                block,
                bindTail: (tail ExpressionSyntax) -> BindPointerCastOperand(tail, pointee)
            )
        }
        let value = BindExplicitCastOperand(syntax, pointee)
        return RetargetPointerCast(value) ?? value
    }

    /// Retargets the conversion a `*T(expr)` cast bound to a cast to `*T`.
    private func RetargetPointerCast(operand BoundExpression) BoundExpression? {
        if operand is BoundConversionExpression conv && conv.Type is {} pointee && IsPointerCastPointee(pointee) {
            binderCtx.RecordPointerEscapedArgument(conv.Expression)
            return BoundConversionExpression(nil, PointerTypeSymbol.Get(pointee), conv.Expression)
        }
        return nil
    }

    /// ADR-0122 / issue #1014: lowers a pointer arithmetic or comparison
    /// operation given the base operator token kind (not tied to a
    /// (cref:BinaryExpressionSyntax)), so that both the binary form
    /// `p + i` and the compound-assignment form `p += i` (issue
    /// #2175) share the SAME pointer lowering. Returns `null`
    /// when the operator/operand shape is not a supported pointer operation.
    /// @param operatorKind The base binary operator token kind.
    /// @param operatorLocation The source location used for diagnostics.
    /// @param left The bound left operand.
    /// @param right The bound right operand.
    /// @returns The lowered bound expression, or `null`.
    private func TryBindPointerBinaryOperation(
        operatorKind SyntaxKind,
        operatorLocation TextLocation,
        left BoundExpression,
        right BoundExpression
    ) BoundExpression? {
        let leftPtr PointerTypeSymbol? = left.Type as PointerTypeSymbol
        let rightPtr PointerTypeSymbol? = right.Type as PointerTypeSymbol
        switch operatorKind {
            case SyntaxKind.PlusToken {
                // ADR-0122 §3 / issue #1033: a `*void` pointer has no element
                // size, so it cannot be advanced by arithmetic. Reject with
                // GS0403 (cast to a typed pointer `*T` first).
                if TypeSymbol.IsVoidPointer(left.Type) || TypeSymbol.IsVoidPointer(right.Type) {
                    Diagnostics.ReportVoidPointerOperationNotAllowed(operatorLocation, "perform arithmetic on")
                    return BoundErrorExpression(nil)
                }
                if leftPtr != nil && rightPtr == nil && IsPointerOffsetType(right.Type) {
                    return LowerPointerOffset(left, leftPtr, right, subtract: false)
                }
                if rightPtr != nil && leftPtr == nil && IsPointerOffsetType(left.Type) {
                    return LowerPointerOffset(right, rightPtr, left, subtract: false)
                }
                return nil
            }
            case SyntaxKind.MinusToken {
                // ADR-0122 §3 / issue #1033: pointer offset (`p - i`) and
                // pointer difference (`p - q`) both require a known element
                // size, so a `*void` operand is rejected (GS0403).
                if TypeSymbol.IsVoidPointer(left.Type) || TypeSymbol.IsVoidPointer(right.Type) {
                    Diagnostics.ReportVoidPointerOperationNotAllowed(operatorLocation, "perform arithmetic on")
                    return BoundErrorExpression(nil)
                }
                if leftPtr != nil && rightPtr == nil && IsPointerOffsetType(right.Type) {
                    return LowerPointerOffset(left, leftPtr, right, subtract: true)
                }
                // ADR-0122 / issue #1032: pointer difference `p - q` for two
                // operands of the SAME pointer type `*T` yields the scaled
                // element count as `nint`: ((nint)p - (nint)q) / sizeof(T).
                // Mismatched pointer types `*T - *U` fall through to the
                // normal error path (GS0129), matching C#.
                if leftPtr != nil && rightPtr != nil && leftPtr.PointeeType == rightPtr.PointeeType {
                    return LowerPointerDifference(left, right, leftPtr)
                }
                return nil
            }
            case SyntaxKind.EqualsEqualsToken,
            SyntaxKind.BangEqualsToken,
            SyntaxKind.LessToken,
            SyntaxKind.LessOrEqualsToken,
            SyntaxKind.GreaterToken,
            SyntaxKind.GreaterOrEqualsToken {
                return LowerPointerComparison(operatorKind, left, right)
            }
            default {
                return nil
            }
        }
    }

    private func LowerPointerOffset(
        pointer BoundExpression,
        pointerType PointerTypeSymbol,
        offset BoundExpression,
        subtract bool
    ) BoundExpression {
        let sizeExpr = PointeeSizeAsNint(pointerType.PointeeType, out var isOne)
        let offsetNint = if offset.Type == TypeSymbol.NInt {
            offset
        } else {
            cast[BoundExpression](BoundConversionExpression(nil, TypeSymbol.NInt, offset))
        }
        var scaled = offsetNint
        if !isOne {
            let mulOp = Invariant.Required(
                BoundBinaryOperator.Bind(SyntaxKind.StarToken, TypeSymbol.NInt, TypeSymbol.NInt),
                "native-int multiplication is a built-in operator",
                expression: "BoundBinaryOperator.Bind(SyntaxKind.StarToken, TypeSymbol.NInt, TypeSymbol.NInt)"
            )
            scaled = BoundBinaryExpression(nil, offsetNint, mulOp, sizeExpr)
        }
        let pointerNint = BoundConversionExpression(nil, TypeSymbol.NInt, pointer)
        let addKind = if subtract { SyntaxKind.MinusToken } else { SyntaxKind.PlusToken }
        let addOp = Invariant.Required(
            BoundBinaryOperator.Bind(addKind, TypeSymbol.NInt, TypeSymbol.NInt),
            "native-int addition is a built-in operator",
            expression: "BoundBinaryOperator.Bind(addKind, TypeSymbol.NInt, TypeSymbol.NInt)"
        )
        let resultNint = BoundBinaryExpression(nil, pointerNint, addOp, scaled)
        return BoundConversionExpression(nil, pointerType, resultNint)
    }

    /// ADR-0122 / issue #1032: lowers a pointer difference `p - q` (both
    /// operands the same unmanaged pointer type `*T`) to the scaled
    /// element count as (cref:TypeSymbol.NInt):
    /// `((nint)p - (nint)q) / sizeof(T)`. Both pointers are native-int
    /// sized, so the byte difference is a signed `nint` subtraction and
    /// the divide by the static pointee size is a signed integer division,
    /// matching the C# `T*` difference semantics.
    /// @param left The bound left pointer operand.
    /// @param right The bound right pointer operand.
    /// @param pointerType The common pointer type `*T`.
    /// @returns The lowered `nint` element-count expression.
    private func LowerPointerDifference(
        left BoundExpression,
        right BoundExpression,
        pointerType PointerTypeSymbol
    ) BoundExpression {
        let leftNint = BoundConversionExpression(nil, TypeSymbol.NInt, left)
        let rightNint = BoundConversionExpression(nil, TypeSymbol.NInt, right)
        let subOp = Invariant.Required(
            BoundBinaryOperator.Bind(SyntaxKind.MinusToken, TypeSymbol.NInt, TypeSymbol.NInt),
            "native-int subtraction is a built-in operator",
            expression: "BoundBinaryOperator.Bind(SyntaxKind.MinusToken, TypeSymbol.NInt, TypeSymbol.NInt)"
        )
        let byteDiff = BoundBinaryExpression(nil, leftNint, subOp, rightNint)
        let sizeExpr = PointeeSizeAsNint(pointerType.PointeeType, out var isOne)
        if isOne {
            return byteDiff
        }
        let divOp = Invariant.Required(
            BoundBinaryOperator.Bind(SyntaxKind.SlashToken, TypeSymbol.NInt, TypeSymbol.NInt),
            "native-int division is a built-in operator",
            expression: "BoundBinaryOperator.Bind(SyntaxKind.SlashToken, TypeSymbol.NInt, TypeSymbol.NInt)"
        )
        return BoundBinaryExpression(nil, byteDiff, divOp, sizeExpr)
    }

    private func LowerPointerComparison(
        operatorKind SyntaxKind,
        left BoundExpression,
        right BoundExpression
    ) BoundExpression? {
        if !CanLowerPointerComparisonOperand(left.Type) || !CanLowerPointerComparisonOperand(right.Type) {
            return nil
        }
        let pointerType = if left.Type == TypeSymbol.Null { right.Type } else { left.Type }
        let leftNint = ToNativeIntForPointerComparison(left, pointerType)
        let rightNint = ToNativeIntForPointerComparison(right, pointerType)
        let op BoundBinaryOperator? = BoundBinaryOperator.Bind(operatorKind, TypeSymbol.NInt, TypeSymbol.NInt)
        if op == nil {
            return nil
        }
        return BoundBinaryExpression(nil, leftNint, op, rightNint)
    }

    private func ToNativeIntForPointerComparison(operand BoundExpression, pointerType TypeSymbol) BoundExpression {
        if operand.Type == TypeSymbol.NInt {
            return operand
        }
        // `nil` becomes a null pointer (zero native int) before the comparison.
        if operand.Type == TypeSymbol.Null {
            let nullPointer = BoundConversionExpression(nil, pointerType, operand)
            return BoundConversionExpression(nil, TypeSymbol.NInt, nullPointer)
        }
        return BoundConversionExpression(nil, TypeSymbol.NInt, operand)
    }

    /// Issue #1018: binds a throw-expression `throw expr` in value position to a
    /// (cref:BoundThrowExpression) whose static type is the bottom
    /// ((cref:TypeSymbol.Never)) type. The thrown operand is validated to
    /// be a `System.Exception` (or derived), mirroring the throw-statement's
    /// existing rule ((cref:StatementBinder)).
    private func BindThrowExpression(syntax ThrowExpressionSyntax) BoundExpression {
        var expression = BindExpression(syntax.Expression)
        if expression is BoundErrorExpression || ReportUnresolvedTargetlessValues(expression) {
            return BoundErrorExpression(nil)
        }
        // ADR-0186 §4 names the operand of `throw`, so it is checked here as in the statement.
        expression = binderCtx.InsertPlatformCheck(expression, syntax.Expression.Location, "a 'throw' operand")
        let exceptionType TypeSymbol? = ResolveExceptionType()
        if exceptionType != nil && expression.Type != TypeSymbol.Error {
            if !StatementBinderHandleQueries.IsExceptionType(expression.Type, exceptionType, $scope.References) {
                Diagnostics.ReportCannotConvert(
                    syntax.Expression.Location,
                    expression.Type ?? TypeSymbol.Error,
                    exceptionType
                )
                return BoundErrorExpression.WithFailedOperands(expression)
            }
        }
        return BoundThrowExpression(nil, expression)
    }

    /// Issue #1018: resolves the `System.Exception` type symbol used to
    /// validate the operand of a throw-expression. Mirrors
    /// (cref:StatementBinder.ResolveExceptionType).
    private func ResolveExceptionType() TypeSymbol? {
        if $scope.TryResolveType("System.Exception", out var t) {
            return TypeSymbol.FromClrTypeWithoutNullability(t, NullabilityFreeReason.TypeLiteral)
        }
        return nil
    }

    private func BindConditionalExpression(
        syntax ConditionalExpressionSyntax
    ) BoundExpression -> BindConditionalExpression(syntax, targetType: nil)

    private func BindConditionalExpression(syntax ConditionalExpressionSyntax, targetType TypeSymbol?) BoundExpression {
        // Issue #1238: when this conditional is a bare call/constructor argument
        // whose target parameter type is not yet known, the argument-binding
        // loop set DeferTargetlessConditional so a no-common-type unification
        // failure (e.g. a `nil`/narrower arm that needs the parameter's nullable
        // type to widen) is deferred rather than reported here. Consume the flag
        // immediately so nested sub-expressions bind with normal semantics.
        let deferOnFailure = targetType == nil && binderCtx.DeferTargetlessConditional
        this.binderCtx.DeferTargetlessConditional = false
        return bindDeferrableConditional(
            syntax,
            deferOnFailure,
            () -> BindConditionalExpressionCore(syntax, targetType, deferOnFailure)
        )
    }

    /// Creates the error of a conditional expression that did not bind. The condition and the
    /// branches keep their answers in the semantic model (#6187).
    /// @param condition The bound condition.
    /// @param whenTrue The bound true branch.
    /// @param whenFalse The bound false branch.
    /// @returns The error expression.
    private func FailedConditional(
        condition BoundExpression,
        whenTrue BoundExpression,
        whenFalse BoundExpression
    ) BoundErrorExpression {
        let error = BoundErrorExpression.WithFailedOperands(condition, whenTrue)
        error.KeepOperands(whenFalse)
        return error
    }

    private func BindConditionalExpressionCore(
        syntax ConditionalExpressionSyntax,
        targetType TypeSymbol?,
        deferOnFailure bool
    ) BoundExpression {
        let diagMark = Diagnostics.Count
        let suppressionMark = Diagnostics.SuppressionCount
        let conditionEntryAliases = GetCurrentExpressionCallableAliases()
        let condition = BindExpression(syntax.Condition, TypeSymbol.Bool)
        applyShortCircuitOperandEffects(syntax.Condition, condition, conditionEntryAliases)
        ApplyConditionEffectsAndHeaderAliases(syntax.Condition, condition)
        let postConditionNarrowing = CaptureNarrowingBindSnapshot()
        let afterCondition = CaptureExpressionNarrowingFrames()
        // ADR-0100 / issue #795: a bare `default` branch takes its type
        // from the sibling branch. Bind whichever branch is typed first so
        // we have a concrete target type for the bare default. When both
        // branches are bare `default` the common type is unknown and the
        // expression is invalid.
        let trueIsBareDefault = syntax.WhenTrue is DefaultExpressionSyntax tDef && tDef.TypeClause == nil
        let falseIsBareDefault = syntax.WhenFalse is DefaultExpressionSyntax fDef && fDef.TypeClause == nil
        // Issue #4964: each branch is bound under the same smart-cast frames
        // the equivalent if-expression uses (`s != nil ? s.Length : 0`), so
        // the two conditional forms narrow identically.
        let (whenTrueNarrowing, whenFalseNarrowing, whenTrueAliases, whenFalseAliases) = ClassifyConditionalNarrowing(
            condition,
            conditionEntryAliases
        )
        // ADR-0166: each branch sees the pattern variables the condition
        // definitely assigns on that branch (`x is T t ? t.Name : "none"`).
        let (patternWhenTrue, patternWhenFalse) = PatternVariables.Classify(condition)
        var thenArmExitFrame Dictionary[AccessPath, TypeSymbol]? = nil
        var elseArmExitFrame Dictionary[AccessPath, TypeSymbol]? = nil
        var trueExitNarrowing StatementBinder.NarrowingBindSnapshot? = nil
        var falseExitNarrowing StatementBinder.NarrowingBindSnapshot? = nil
        let bindWhenTrue = func(branchTargetType TypeSymbol?) BoundExpression {
            RestoreNarrowingBindSnapshot(postConditionNarrowing)
            let bound = BindWithPatternVariables(
                patternWhenTrue,
                () -> {
                    let boundTrue = BindExpressionWithNarrowing(
                        syntax.WhenTrue,
                        whenTrueNarrowing,
                        out thenArmExitFrame,
                        branchTargetType,
                        aliases: whenTrueAliases
                    )
                    applyShortCircuitOperandEffects(syntax.WhenTrue, boundTrue, whenTrueAliases)
                    return boundTrue
                },
                syntax.WhenTrue,
                syntax
            )
            ApplySubExpressionNarrowingEffects(syntax.WhenTrue, bound)
            trueExitNarrowing = CaptureNarrowingBindSnapshot()
            return bound
        }
        let bindWhenFalse = func(branchTargetType TypeSymbol?) BoundExpression {
            RestoreNarrowingBindSnapshot(postConditionNarrowing)
            let bound = BindWithPatternVariables(
                patternWhenFalse,
                () -> {
                    let boundFalse = BindExpressionWithNarrowing(
                        syntax.WhenFalse,
                        whenFalseNarrowing,
                        out elseArmExitFrame,
                        branchTargetType,
                        aliases: whenFalseAliases
                    )
                    applyShortCircuitOperandEffects(syntax.WhenFalse, boundFalse, whenFalseAliases)
                    return boundFalse
                },
                syntax.WhenFalse,
                syntax
            )
            ApplySubExpressionNarrowingEffects(syntax.WhenFalse, bound)
            falseExitNarrowing = CaptureNarrowingBindSnapshot()
            return bound
        }
        var whenTrue BoundExpression
        var whenFalse BoundExpression
        var thenExit List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]? = nil
        var falseExit List[
            (Id int32, Frame NarrowingFrame?, Entries NarrowingFrameSnapshot?, Aliases HashSet[VariableSymbol])
        ]? = nil
        if targetType != nil {
            whenTrue = bindWhenTrue(targetType)
            TruncateBranchSiblingExpressions(afterCondition)
            thenExit = CaptureExpressionNarrowingFrames()
            RestoreExpressionNarrowingFrames(afterCondition)
            whenFalse = bindWhenFalse(targetType)
            TruncateBranchSiblingExpressions(afterCondition)
            falseExit = CaptureExpressionNarrowingFrames()
            JoinConditionalBranchExpressionNarrowingFrames(
                thenExit,
                falseExit,
                whenTrue.Type != TypeSymbol.Never,
                whenFalse.Type != TypeSymbol.Never
            )
        } else if trueIsBareDefault && falseIsBareDefault {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(
                    syntax,
                    []BoundExpression{
                        BoundDefaultExpression(syntax.WhenTrue, TypeSymbol.Error),
                        BoundDefaultExpression(syntax.WhenFalse, TypeSymbol.Error)
                    }
                )
            }
            Diagnostics.ReportBareDefaultNoTargetType(
                (cast[DefaultExpressionSyntax](syntax.WhenTrue)).DefaultKeyword.Location
            )
            // The condition keeps its answers in the semantic model (#6187).
            return BoundErrorExpression.WithFailedOperands(condition)
        } else if trueIsBareDefault {
            var chainedFalse = syntax.WhenFalse
            while chainedFalse is ParenthesizedExpressionSyntax parenthesizedFalse {
                chainedFalse = parenthesizedFalse.Expression
            }
            let prevDefer = binderCtx.DeferTargetlessConditional
            if deferOnFailure && IsTargetTypedBranchyArgumentSyntax(chainedFalse) {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                whenFalse = bindWhenFalse(nil)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDefer
            }
            if deferOnFailure && IsDeferredBranchyArgumentPlaceholder(whenFalse, out _) {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(
                    syntax,
                    []BoundExpression{BoundDefaultExpression(syntax.WhenTrue, TypeSymbol.Error), whenFalse}
                )
            }
            if whenFalse is BoundErrorExpression {
                // The condition and the bound branch keep their answers in the semantic model (#6187).
                return BoundErrorExpression.WithFailedOperands(condition, whenFalse)
            }
            TruncateBranchSiblingExpressions(afterCondition)
            falseExit = CaptureExpressionNarrowingFrames()
            RestoreExpressionNarrowingFrames(afterCondition)
            RestoreNarrowingBindSnapshot(postConditionNarrowing)
            whenTrue = BindWithPatternVariables(
                patternWhenTrue,
                () -> BoundDefaultExpression(syntax.WhenTrue, whenFalse.Type),
                syntax.WhenTrue,
                syntax
            )
            trueExitNarrowing = CaptureNarrowingBindSnapshot()
            TruncateBranchSiblingExpressions(afterCondition)
            thenExit = CaptureExpressionNarrowingFrames()
            JoinConditionalBranchExpressionNarrowingFrames(
                thenExit,
                falseExit,
                whenTrue.Type != TypeSymbol.Never,
                whenFalse.Type != TypeSymbol.Never
            )
        } else if falseIsBareDefault {
            var chainedTrue = syntax.WhenTrue
            while chainedTrue is ParenthesizedExpressionSyntax parenthesizedTrue {
                chainedTrue = parenthesizedTrue.Expression
            }
            let prevDefer = binderCtx.DeferTargetlessConditional
            if deferOnFailure && IsTargetTypedBranchyArgumentSyntax(chainedTrue) {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                whenTrue = bindWhenTrue(nil)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDefer
            }
            if deferOnFailure && IsDeferredBranchyArgumentPlaceholder(whenTrue, out _) {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(
                    syntax,
                    []BoundExpression{whenTrue, BoundDefaultExpression(syntax.WhenFalse, TypeSymbol.Error)}
                )
            }
            if whenTrue is BoundErrorExpression {
                // The condition and the bound branch keep their answers in the semantic model (#6187).
                return BoundErrorExpression.WithFailedOperands(condition, whenTrue)
            }
            TruncateBranchSiblingExpressions(afterCondition)
            thenExit = CaptureExpressionNarrowingFrames()
            RestoreExpressionNarrowingFrames(afterCondition)
            RestoreNarrowingBindSnapshot(postConditionNarrowing)
            whenFalse = BindWithPatternVariables(
                patternWhenFalse,
                () -> BoundDefaultExpression(syntax.WhenFalse, whenTrue.Type),
                syntax.WhenFalse,
                syntax
            )
            falseExitNarrowing = CaptureNarrowingBindSnapshot()
            TruncateBranchSiblingExpressions(afterCondition)
            falseExit = CaptureExpressionNarrowingFrames()
            JoinConditionalBranchExpressionNarrowingFrames(
                thenExit,
                falseExit,
                whenTrue.Type != TypeSymbol.Never,
                whenFalse.Type != TypeSymbol.Never
            )
        } else {
            var chainedTrue = syntax.WhenTrue
            while chainedTrue is ParenthesizedExpressionSyntax parenthesizedTrue {
                chainedTrue = parenthesizedTrue.Expression
            }
            let prevDeferForChainedTrue = binderCtx.DeferTargetlessConditional
            if deferOnFailure && IsTargetTypedBranchyArgumentSyntax(chainedTrue) {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                whenTrue = bindWhenTrue(nil)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDeferForChainedTrue
            }
            TruncateBranchSiblingExpressions(afterCondition)
            thenExit = CaptureExpressionNarrowingFrames()
            RestoreExpressionNarrowingFrames(afterCondition)
            var chainedFalse = syntax.WhenFalse
            while chainedFalse is ParenthesizedExpressionSyntax parenthesizedFalse {
                chainedFalse = parenthesizedFalse.Expression
            }
            let prevDeferForChainedTernary = binderCtx.DeferTargetlessConditional
            if deferOnFailure && IsTargetTypedBranchyArgumentSyntax(chainedFalse) {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                whenFalse = bindWhenFalse(nil)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDeferForChainedTernary
            }
            TruncateBranchSiblingExpressions(afterCondition)
            falseExit = CaptureExpressionNarrowingFrames()
            JoinConditionalBranchExpressionNarrowingFrames(
                thenExit,
                falseExit,
                whenTrue.Type != TypeSymbol.Never,
                whenFalse.Type != TypeSymbol.Never
            )
        }
        JoinBranchNarrowingSnapshots(
            whenTrue.Type,
            trueExitNarrowing ?? postConditionNarrowing,
            whenFalse.Type,
            falseExitNarrowing ?? postConditionNarrowing
        )
        if deferOnFailure &&
            condition is not BoundErrorExpression &&
            (
                IsDeferredBranchyArgumentPlaceholder(whenTrue, out _) ||
                    IsDeferredBranchyArgumentPlaceholder(whenFalse, out _)
            ) &&
            (whenTrue is not BoundErrorExpression || IsDeferredBranchyArgumentPlaceholder(whenTrue, out _)) &&
            (whenFalse is not BoundErrorExpression || IsDeferredBranchyArgumentPlaceholder(whenFalse, out _)) {
            Diagnostics.TruncateTo(diagMark)
            Diagnostics.RestoreSuppressionsTo(suppressionMark)
            return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
        }
        if condition is BoundErrorExpression || whenTrue is BoundErrorExpression || whenFalse is BoundErrorExpression {
            let _ = ReportUnresolvedTargetlessValues(whenTrue)
            let _ = ReportUnresolvedTargetlessValues(whenFalse)
            return FailedConditional(condition, whenTrue, whenFalse)
        }
        let thenCompletes = whenTrue.Type != TypeSymbol.Never
        let falseCompletes = whenFalse.Type != TypeSymbol.Never
        TryAdaptConditionalIntegerLiteralArm(&whenTrue, &whenFalse)
        if targetType == nil {
            whenTrue = UnwrapSynthesizedRefDelegateBranch(whenTrue)
            whenFalse = UnwrapSynthesizedRefDelegateBranch(whenFalse)
        }
        var resultType TypeSymbol? = ComputeConditionalResultType(whenTrue.Type, whenFalse.Type, targetType)
        if resultType == nil && targetType == nil && !deferOnFailure {
            if conversions.TryGetOpenNilLambda(whenTrue, whenFalse.Type, out _, out _) {
                resultType = whenFalse.Type
            } else if conversions.TryGetOpenNilLambda(whenFalse, whenTrue.Type, out _, out _) {
                resultType = whenTrue.Type
            }
        }
        if !binderCtx.ValidateSourceNullableResult(
            resultType,
            syntax.QuestionToken.Location,
            []TypeSymbol{whenTrue.Type, whenFalse.Type, targetType ?? TypeSymbol.Error}
        ) {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            return FailedConditional(condition, whenTrue, whenFalse)
        }
        if targetType == nil {
            resultType = MaterializeSynthesizedRefDelegateResultType(resultType, []BoundExpression{whenTrue, whenFalse})
        }
        if resultType == nil {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            ReportConditionalNoCommonResultTypeAtCut(syntax, whenTrue.Type?.Name ?? "?", whenFalse.Type?.Name ?? "?")
            return FailedConditional(condition, whenTrue, whenFalse)
        }
        RestoreExpressionNarrowingFrames(thenExit)
        let convertedTrue = ConvertConditionalBranchWithNarrowing(
            syntax.WhenTrue.Location,
            whenTrue,
            resultType,
            thenArmExitFrame,
            patternWhenTrue,
            syntax
        )
        thenExit = CaptureExpressionNarrowingFrames()
        RestoreExpressionNarrowingFrames(falseExit)
        let convertedFalse = ConvertConditionalBranchWithNarrowing(
            syntax.WhenFalse.Location,
            whenFalse,
            resultType,
            elseArmExitFrame,
            patternWhenFalse,
            syntax
        )
        let finalFalseExit = CaptureExpressionNarrowingFrames()
        JoinConditionalBranchExpressionNarrowingFrames(thenExit, finalFalseExit, thenCompletes, falseCompletes)
        if convertedTrue is BoundErrorExpression || convertedFalse is BoundErrorExpression {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            return FailedConditional(condition, whenTrue, whenFalse)
        }
        return BoundConditionalExpression(nil, condition, convertedTrue, convertedFalse, resultType)
    }

    /// Issue #669: binds an if-expression to a (cref:BoundConditionalExpression)
    /// (the same bound node used by the ternary operator). Multi-statement blocks
    /// are lowered to (cref:BoundBlockExpression) wrapping the final value.
    private func BindIfExpression(syntax IfExpressionSyntax) BoundExpression -> BindIfExpression(
        syntax,
        targetType: nil,
        canBeVoid: false
    )

    private func BindIfExpression(
        syntax IfExpressionSyntax,
        targetType TypeSymbol?,
        canBeVoid bool = false
    ) BoundExpression {
        // A tail if/else in a discarded lambda/statement position may have
        // void call or await arms; value-producing contexts keep the default.
        // Issue #1238: defer a no-common-type unification failure when this
        // if-expression is a bare argument awaiting its parameter target type
        // (see BindConditionalExpression for the full rationale). Consume the
        // flag immediately so nested sub-expressions bind normally.
        let deferOnFailure = targetType == nil && binderCtx.DeferTargetlessConditional
        this.binderCtx.DeferTargetlessConditional = false
        let diagMark = Diagnostics.Count
        // An if-expression in value position must have an else branch.
        // Issue #4966 §2 (ADR-0202): where the value is discarded (`canBeVoid`:
        // a void arrow body, a lambda body, an expression statement) there is
        // no value to produce, so an `if` without `else` is the void `if`,
        // exactly as the equivalent block body's if statement is.
        let elseSyntax = syntax.ElseExpression
        if elseSyntax == nil && !canBeVoid {
            ReportIfExpressionMissingElseAtCut(syntax, syntax.IfKeyword)
            return BoundErrorExpression(nil)
        }
        if syntax.Initializer is not StatementSyntax initializer {
            return bindDeferrableConditional(
                syntax,
                deferOnFailure,
                () -> BindIfExpressionBranches(syntax, targetType, canBeVoid, deferOnFailure, diagMark)
            )
        }
        // Issue #4962: `if init; cond { … } else { … }` scopes the initializer
        // exactly as BindIfStatement does for the statement form. It is
        // visible in the condition and in every branch, including an
        // `else if` chain, and not after the expression. It runs once, before
        // the condition:
        //   { init; cond ? then : else }
        return bindDeferrableConditional(
            syntax,
            deferOnFailure,
            () -> BindInBlockExpressionScope(
                () -> {
                    let (statements, value) = BindStatementsBeforeValue(
                        ImmutableArray.Create[StatementSyntax](initializer),
                        syntax,
                        () -> BindIfExpressionBranches(syntax, targetType, canBeVoid, deferOnFailure, diagMark)
                    )
                    if value is BoundErrorExpression error {
                        if !IsDeferredBranchyArgumentPlaceholder(error, out _) {
                            error.KeepStatements(statements)
                        }
                        return error
                    }
                    return BoundBlockExpression(nil, statements, value)
                }
            )
        )
    }

    /// Binds the condition and branches of an if-expression, after any
    /// initializer is in scope.
    /// @param syntax The if-expression.
    /// @param targetType The contextual target type, or `null`.
    /// @param canBeVoid Whether the branches may be void (a discarded tail).
    /// @param deferOnFailure Whether a no-common-type failure is deferred for overload resolution
    /// (issue #1238).
    /// @param diagMark The diagnostic count to truncate to when deferring.
    /// @returns The bound conditional, or an error expression.
    private func BindIfExpressionBranches(
        syntax IfExpressionSyntax,
        targetType TypeSymbol?,
        canBeVoid bool,
        deferOnFailure bool,
        diagMark int32
    ) BoundExpression {
        // Issue #4966 (ADR-0202): nil only for the void `if` of a discarded
        // position; BindIfExpression rejects it elsewhere (GS0276).
        let elseSyntax = syntax.ElseExpression
        let suppressionMark = Diagnostics.SuppressionCount
        let conditionEntryAliases = GetCurrentExpressionCallableAliases()
        let condition = BindExpression(syntax.Condition, TypeSymbol.Bool)
        applyShortCircuitOperandEffects(syntax.Condition, condition, conditionEntryAliases)
        ApplyConditionEffectsAndHeaderAliases(syntax.Condition, condition)
        let postConditionNarrowing = CaptureNarrowingBindSnapshot()
        let afterCondition = CaptureExpressionNarrowingFrames()
        let (whenTrueNarrowing, whenFalseNarrowing, whenTrueAliases, whenFalseAliases) = ClassifyConditionalNarrowing(
            condition,
            conditionEntryAliases
        )
        // ADR-0166: each arm also sees the pattern variables the condition
        // definitely assigns on that arm.
        let (patternWhenTrue, patternWhenFalse) = PatternVariables.Classify(condition)
        let bindWhenTrue() -> BoundExpression = () -> {
            let prevDefer = binderCtx.DeferTargetlessConditional
            if deferOnFailure && targetType == nil {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                return BindBlockExpressionValue(syntax.ThenBlock, canBeVoid, targetType)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDefer
            }
        }
        let bindWhenFalse() -> BoundExpression = () -> {
            return if elseSyntax == nil {
                cast[BoundExpression](BoundLiteralExpression(syntax, value: 0, TypeSymbol.Void))
            } else {
                BindIfExpressionElseBranch(elseSyntax, canBeVoid, targetType, deferOnFailure)
            }
        }
        var thenArmExitFrame Dictionary[AccessPath, TypeSymbol]? = nil
        var elseArmExitFrame Dictionary[AccessPath, TypeSymbol]? = nil
        let bindWhenTrueNarrowed() -> BoundExpression = () -> {
            return BindWithNarrowing(whenTrueNarrowing, bindWhenTrue, out thenArmExitFrame, whenTrueAliases)
        }
        let bindWhenFalseNarrowed() -> BoundExpression = () -> {
            return BindWithNarrowing(whenFalseNarrowing, bindWhenFalse, out elseArmExitFrame, whenFalseAliases)
        }
        var whenTrue = BindWithPatternVariables(patternWhenTrue, bindWhenTrueNarrowed, syntax.ThenBlock, syntax)
        ApplySubExpressionNarrowingEffects(syntax.ThenBlock, whenTrue)
        let trueExitNarrowing = CaptureNarrowingBindSnapshot()
        TruncateBranchSiblingExpressions(afterCondition)
        var thenExit = CaptureExpressionNarrowingFrames()
        RestoreExpressionNarrowingFrames(afterCondition)
        RestoreNarrowingBindSnapshot(postConditionNarrowing)
        var whenFalse = BindWithPatternVariables(patternWhenFalse, bindWhenFalseNarrowed, elseSyntax, syntax)
        if elseSyntax != nil {
            ApplySubExpressionNarrowingEffects(elseSyntax, whenFalse)
        }
        let falseExitNarrowing = CaptureNarrowingBindSnapshot()
        TruncateBranchSiblingExpressions(afterCondition)
        let falseExit = CaptureExpressionNarrowingFrames()
        let thenCompletes = whenTrue.Type != TypeSymbol.Never
        let falseCompletes = whenFalse.Type != TypeSymbol.Never
        JoinConditionalBranchExpressionNarrowingFrames(thenExit, falseExit, thenCompletes, falseCompletes)
        JoinBranchNarrowingSnapshots(whenTrue.Type, trueExitNarrowing, whenFalse.Type, falseExitNarrowing)
        if deferOnFailure &&
            condition is not BoundErrorExpression &&
            (
                IsDeferredBranchyArgumentPlaceholder(whenTrue, out _) ||
                    IsDeferredBranchyArgumentPlaceholder(whenFalse, out _)
            ) &&
            (whenTrue is not BoundErrorExpression || IsDeferredBranchyArgumentPlaceholder(whenTrue, out _)) &&
            (whenFalse is not BoundErrorExpression || IsDeferredBranchyArgumentPlaceholder(whenFalse, out _)) {
            Diagnostics.TruncateTo(diagMark)
            Diagnostics.RestoreSuppressionsTo(suppressionMark)
            return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
        }
        if condition is BoundErrorExpression || whenTrue is BoundErrorExpression || whenFalse is BoundErrorExpression {
            let _ = ReportUnresolvedTargetlessValues(whenTrue)
            let _ = ReportUnresolvedTargetlessValues(whenFalse)
            return FailedConditional(condition, whenTrue, whenFalse)
        }
        if elseSyntax == nil || IsVoidInDiscardedPosition(canBeVoid, []BoundExpression{whenTrue, whenFalse}) {
            // The void `if` (see above and IsVoidInDiscardedPosition): branch
            // values, if any, are discarded like an if statement's.
            return BoundConditionalExpression(
                nil,
                condition,
                DiscardValue(whenTrue),
                DiscardValue(whenFalse),
                TypeSymbol.Void
            )
        }
        TryAdaptConditionalIntegerLiteralArm(&whenTrue, &whenFalse)
        if targetType == nil {
            whenTrue = UnwrapSynthesizedRefDelegateBranch(whenTrue)
            whenFalse = UnwrapSynthesizedRefDelegateBranch(whenFalse)
        }
        var resultType TypeSymbol? = ComputeConditionalResultType(whenTrue.Type, whenFalse.Type, targetType)
        if !binderCtx.ValidateSourceNullableResult(
            resultType,
            syntax.IfKeyword.Location,
            []TypeSymbol{whenTrue.Type, whenFalse.Type, targetType ?? TypeSymbol.Error}
        ) {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            return FailedConditional(condition, whenTrue, whenFalse)
        }
        if targetType == nil {
            resultType = MaterializeSynthesizedRefDelegateResultType(resultType, []BoundExpression{whenTrue, whenFalse})
        }
        if resultType == nil {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            ReportConditionalNoCommonResultTypeAtCut(syntax, whenTrue.Type?.Name ?? "?", whenFalse.Type?.Name ?? "?")
            return FailedConditional(condition, whenTrue, whenFalse)
        }
        RestoreExpressionNarrowingFrames(thenExit)
        let convertedTrue = ConvertConditionalBranchWithNarrowing(
            BranchValueLocation(syntax.ThenBlock),
            whenTrue,
            resultType,
            thenArmExitFrame,
            patternWhenTrue,
            syntax
        )
        thenExit = CaptureExpressionNarrowingFrames()
        RestoreExpressionNarrowingFrames(falseExit)
        let convertedFalse = ConvertConditionalBranchWithNarrowing(
            BranchValueLocation(elseSyntax),
            whenFalse,
            resultType,
            elseArmExitFrame,
            patternWhenFalse,
            syntax
        )
        let finalFalseExit = CaptureExpressionNarrowingFrames()
        JoinConditionalBranchExpressionNarrowingFrames(thenExit, finalFalseExit, thenCompletes, falseCompletes)
        if convertedTrue is BoundErrorExpression || convertedFalse is BoundErrorExpression {
            if deferOnFailure {
                Diagnostics.TruncateTo(diagMark)
                Diagnostics.RestoreSuppressionsTo(suppressionMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{whenTrue, whenFalse})
            }
            return FailedConditional(condition, whenTrue, whenFalse)
        }
        return BoundConditionalExpression(nil, condition, convertedTrue, convertedFalse, resultType)
    }

    /// Issue #4966 (ADR-0202): the one rule for an if-, if-let- or
    /// switch-expression in a position whose value may be discarded
    /// ([`canBeVoid`](paramref): an expression statement, a void arrow body,
    /// a lambda body). When any branch is void there is no common value, so
    /// the construct is the void one — its statement form's meaning — and
    /// the other branches' values are discarded. (Without this, `if c {
    /// list.Remove(x) } else { list.Clear() }` in a void lambda reported
    /// GS0263 although the identical if statement compiles.) Branches that
    /// all produce values keep their common type, so a lambda whose body ends
    /// in such an if/else still returns it (ADR-0128).
    /// @param canBeVoid Whether the position may be void.
    /// @param branches The bound branch values.
    /// @returns `true` when the construct is the void one.
    private func IsVoidInDiscardedPosition(canBeVoid bool, branches IEnumerable[BoundExpression]) bool {
        if !canBeVoid {
            return false
        }
        for branch in branches {
            if branch.Type == TypeSymbol.Void {
                return true
            }
        }
        return false
    }

    private func MaterializeBareDefault(operand BoundExpression, targetType TypeSymbol) BoundExpression {
        switch operand {
            case BoundDefaultExpression{
                Type: var defaultType,
                Syntax: DefaultExpressionSyntax bareDefault
            } when defaultType ==
            TypeSymbol.Error && bareDefault.TypeClause == nil {
                return BoundDefaultExpression(bareDefault, targetType)
            }
            case block is BoundBlockExpression when block.Type == TypeSymbol.Error {
                let tail = MaterializeBareDefault(block.Expression, targetType)
                if !object.ReferenceEquals(tail, block.Expression) {
                    return BoundBlockExpression(block.Syntax, block.Statements, tail)
                }
                return operand
            }
            default {
                return operand
            }
        }
    }

    private func CanSupplyBareDefaultEqualityType(type TypeSymbol?) bool -> type != nil &&
        type != TypeSymbol.Error &&
        type != TypeSymbol.Null &&
        type != TypeSymbol.Void &&
        !TypeSymbol.ContainsNeverType(type)

    private func ReportUnresolvedTargetlessValues(
        value BoundExpression?,
        fallbackLocation TextLocation = default(TextLocation)
    ) bool -> ReportUnresolvedTargetlessValues(Diagnostics, value, fallbackLocation)

    /// Issue #4966 (ADR-0202): turns [`value`](paramref) into a void
    /// expression for a position whose value is discarded (the void `if`, a
    /// void switch-expression arm). A void or never-typed value is returned as
    /// is; any other value is evaluated as an expression statement.
    private func DiscardValue(value BoundExpression) BoundExpression {
        var value = value
        // A bare `default` takes its type from a target, and a discarded
        // position has none: report it rather than leave the untyped
        // placeholder to the emitter (GS0362, as for any targetless `default`),
        // also when it is the tail of a block or a branch inside the value.
        if ReportUnresolvedTargetlessValues(value) {
            return BoundErrorExpression(nil)
        }
        if value.Type == TypeSymbol.Void || value.Type == TypeSymbol.Never || value.Type == TypeSymbol.Error {
            return value
        }
        let discarded = conversions.MaterializeUntargetedValue(value.Syntax?.Location ?? default(TextLocation), value)
        if TypeSymbol.ContainsNeverType(discarded.Type) {
            if discarded.Syntax is {} syntax {
                Diagnostics.ReportExpressionMustHaveValue(syntax.Location)
            }
            return BoundErrorExpression(nil)
        }
        return BoundBlockExpression(
            nil,
            ImmutableArray.Create[BoundStatement](BoundExpressionStatement(nil, discarded)),
            BoundLiteralExpression(nil, value: 0, TypeSymbol.Void)
        )
    }

    /// Binds the else branch of an if-expression: either a nested if-expression
    /// (`else if` chain) or a block expression.
    private func BindIfExpressionElseBranch(
        elseSyntax ExpressionSyntax,
        canBeVoid bool = false,
        targetType TypeSymbol? = nil,
        deferOnFailure bool = false
    ) BoundExpression {
        if elseSyntax is IfExpressionSyntax nestedIf {
            let prevDefer = binderCtx.DeferTargetlessConditional
            if deferOnFailure && targetType == nil {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                return BindIfExpression(nestedIf, targetType, canBeVoid)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDefer
            }
        }
        // ADR-0151: `… else if let a = e { … } else { … }` chains a plain
        // if-expression into the binding form (and vice versa, via
        // BindIfLetElseBranch), so both else-branch binders accept both kinds.
        if elseSyntax is IfLetExpressionSyntax nestedIfLet {
            let prevDefer = binderCtx.DeferTargetlessConditional
            if deferOnFailure && targetType == nil {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                return BindIfLetExpression(nestedIfLet, targetType, canBeVoid)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDefer
            }
        }
        if elseSyntax is BlockExpressionSyntax block {
            let prevDefer = binderCtx.DeferTargetlessConditional
            if deferOnFailure && targetType == nil {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                return BindBlockExpressionValue(block, canBeVoid, targetType)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDefer
            }
        }
        // Should not happen from well-formed parse trees.
        return BoundErrorExpression(nil)
    }

    private func BindWithNarrowing(
        narrowing Dictionary[AccessPath, TypeSymbol]?,
        bind() -> BoundExpression,
        aliases HashSet[VariableSymbol]? = nil
    ) BoundExpression -> BindWithNarrowing(narrowing, bind, out _, aliases)

    private func BindWithNarrowing(
        narrowing Dictionary[AccessPath, TypeSymbol]?,
        bind() -> BoundExpression,
        out exitFrame Dictionary[AccessPath, TypeSymbol]?,
        aliases HashSet[VariableSymbol]? = nil
    ) BoundExpression {
        exitFrame = nil
        if (narrowing == nil || narrowing.Count == 0) && (aliases == nil || HasActiveExpressionNarrowings()) {
            if aliases != nil {
                SyncActiveExpressionCallableAliases(aliases)
                setCallableAliases(aliases)
            }
            return bind()
        }
        let pushed = PushExpressionNarrowingFrame(narrowing, aliases)
        try {
            return bind()
        } finally {
            if pushed != nil && pushed.Count > 0 {
                exitFrame = Dictionary[AccessPath, TypeSymbol](pushed.Entries)
            }
            PopExpressionNarrowingFrame()
        }
    }

    internal func UnwrapSynthesizedRefDelegateBranch(branch BoundExpression) BoundExpression ->
    DelegateRefKindUtilities.UnwrapSynthesizedRefDelegateBranch(branch, conversions)

    internal func MaterializeSynthesizedRefDelegateResultType(
        resultType TypeSymbol?,
        branches IEnumerable[BoundExpression],
        allowFirstArmFallback bool = false
    ) TypeSymbol? -> DelegateRefKindUtilities.MaterializeSynthesizedRefDelegateResultType(
        resultType,
        branches,
        $scope,
        allowFirstArmFallback
    )

    internal func BindExplicitCastOperand(syntax ExpressionSyntax, targetType TypeSymbol) BoundExpression ->
    BindExplicitCastOperand(syntax, targetType, binderCtx.IsCheckedContext, binderCtx.IsUncheckedContext)

    /// Binds the operand of `cast[T](…)` and applies the explicit conversion.
    /// The conversion belongs to the cast's own overflow context
    /// ([`castIsChecked`](paramref) / [`castIsUnchecked`](paramref)), which a
    /// `checked`/`unchecked` wrapper around the operand must not change: in
    /// `unchecked(cast[uint8](checked(x)))` the operand is checked and the
    /// narrowing conversion is not.
    /// @param syntax The operand syntax.
    /// @param targetType The cast's target type.
    /// @param castIsChecked Whether the cast site is an explicit `checked` context.
    /// @param castIsUnchecked Whether the cast site is an explicit `unchecked` context.
    /// @returns The converted operand.
    private func BindExplicitCastOperand(
        syntax ExpressionSyntax,
        targetType TypeSymbol,
        castIsChecked bool,
        castIsUnchecked bool
    ) BoundExpression {
        // A lambda operand of a delegate cast keeps the contextual lambda path,
        // which gives untyped lambda parameters the delegate's parameter types.
        if conversions.ContainsNestedLambdaSyntax(syntax) &&
            MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(targetType, out _) {
            return ConversionClassifier.MarkAuthored(
                conversions.BindConversion(syntax, targetType, allowExplicit: true)
            )
        }
        let operand = BindContextualCastOperand(syntax, targetType, castIsChecked, castIsUnchecked)
        using let scope_ = binderCtx.PushCheckedContextState(castIsChecked, castIsUnchecked)
        let converted = conversions.BindConversion(syntax.Location, operand, targetType, allowExplicit: true)
        return if object.ReferenceEquals(converted, operand) {
            converted
        } else {
            ConversionClassifier.MarkAuthored(converted)
        }
    }

    /// Issue #6721: binds the operand of an explicit cast so that a
    /// context-dependent operand receives the cast's target the same way a
    /// call argument receives its parameter type. Parentheses and
    /// `checked`/`unchecked` wrappers are looked through with their overflow
    /// context in force, so the operand binds in its own context while the
    /// cast's explicit conversion stays in the outer one. A pointer
    /// `stackalloc` binds in pointer form, and a branchy operand keeps its
    /// natural type when it has one and is only target-typed when its arms
    /// share no type.
    /// @param syntax The operand syntax.
    /// @param targetType The cast's target type.
    /// @param castIsChecked Whether the cast site is an explicit `checked` context.
    /// @param castIsUnchecked Whether the cast site is an explicit `unchecked` context.
    /// @returns The bound operand, before the cast's explicit conversion.
    private func BindContextualCastOperand(
        syntax ExpressionSyntax,
        targetType TypeSymbol,
        castIsChecked bool,
        castIsUnchecked bool
    ) BoundExpression {
        if syntax is ParenthesizedExpressionSyntax parenthesized {
            return BindContextualCastOperand(parenthesized.Expression, targetType, castIsChecked, castIsUnchecked)
        }
        if syntax is CheckedExpressionSyntax checkedExpr {
            using let scope_ = binderCtx.PushCheckedContext(checkedExpr.IsChecked)
            return BindContextualCastOperand(checkedExpr.Expression, targetType, castIsChecked, castIsUnchecked)
        }
        if syntax is BlockExpressionSyntax block {
            return BindBlockExpressionValue(
                block,
                bindTail: (tail ExpressionSyntax) -> BindExplicitCastOperand(
                    tail,
                    targetType,
                    castIsChecked,
                    castIsUnchecked
                )
            )
        }
        if syntax is StackAllocExpressionSyntax stackAlloc && targetType is PointerTypeSymbol {
            return BindStackAllocExpression(stackAlloc, targetType)
        }
        if IsTargetTypedBranchyArgumentSyntax(syntax) {
            let bound = BindArgumentDeferringBranchy(syntax)
            // The deferred operand rebinds here, inside its own overflow
            // context, rather than in the cast's.
            return if IsDeferredBranchyArgumentPlaceholder(bound, out _) {
                BindExpression(syntax, targetType)
            } else {
                bound
            }
        }
        // A bare `default` and an interpolated string take their form from the
        // target; neither conversion can overflow.
        if (syntax is DefaultExpressionSyntax defaultExpr && defaultExpr.TypeClause == nil) ||
            syntax is InterpolatedStringExpressionSyntax {
            return conversions.BindConversion(syntax, targetType, allowExplicit: true)
        }
        return BindExpression(syntax)
    }

    private func BindBlockExpressionParts(
        statements ImmutableArray[StatementSyntax],
        expression ExpressionSyntax,
        canBeVoid bool,
        targetType TypeSymbol? = nil,
        enclosingBlock SyntaxNode? = nil,
        bindTail((ExpressionSyntax) -> BoundExpression)? = nil
    )(Statements ImmutableArray[BoundStatement], Expression BoundExpression) {
        // Issue #6480: prefix statements (such as `let n = if b { 1 } else { 2 }`)
        // must not consume the outer targetless-conditional deferral flag before
        // the block's trailing expression binds.
        let deferTail = targetType == nil && binderCtx.DeferTargetlessConditional
        this.binderCtx.DeferTargetlessConditional = false
        let BindTrailingExpression = func() BoundExpression {
            let prevDefer = binderCtx.DeferTargetlessConditional
            this.binderCtx.DeferTargetlessConditional = deferTail
            try {
                if bindTail != nil {
                    return bindTail(expression)
                }
                if targetType != nil {
                    return BindExpression(expression, targetType)
                }
                return conversions.MaterializeRefKindLiteral(expression.Location, BindExpression(expression, canBeVoid))
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevDefer
            }
        }
        return BindStatementsBeforeValue(statements, expression, BindTrailingExpression, enclosingBlock)
    }

    /// Binds [`statements`](paramref) in order and then, with their
    /// declarations still in scope, the value produced by
    /// [`bindValue`](paramref). A block expression's tail and an
    /// if-expression's initializer (issue #4962) both use it, so the prefix
    /// statements of either bind exactly like the statements of a block.
    /// @param statements The prefix statements.
    /// @param valueSyntax The syntax the synthesized nodes for the value are attributed to.
    /// @param bindValue Binds the value after the prefix statements.
    /// @returns The bound prefix statements and the bound value.
    private func BindStatementsBeforeValue(
        statements ImmutableArray[StatementSyntax],
        valueSyntax ExpressionSyntax,
        bindValue() -> BoundExpression,
        enclosingBlock SyntaxNode? = nil
    )(Statements ImmutableArray[BoundStatement], Expression BoundExpression) {
        if !statements.Any(
            (statement StatementSyntax) -> statement is UsingStatementSyntax ||
                statement is AwaitUsingStatementSyntax ||
                statement is DeferStatementSyntax
        ) {
            var fastBoundExpression BoundExpression? = nil
            var sentinel BoundStatement? = nil
            var fastBoundStatements = bindStatementList(
                statements,
                () -> {
                    fastBoundExpression = bindValue()
                    sentinel = BoundExpressionStatement(nil, BoundLiteralExpression(nil, value: 0, TypeSymbol.Void))
                    return sentinel
                },
                valueSyntax,
                enclosingBlock
            )
            if sentinel != nil &&
                fastBoundStatements.Length > 0 &&
                object.ReferenceEquals(fastBoundStatements[^1], sentinel) {
                fastBoundStatements = fastBoundStatements.RemoveAt(fastBoundStatements.Length - 1)
            }
            return (
                fastBoundStatements,
                Invariant.Required(
                    fastBoundExpression,
                    "a block trailing expression was bound by the statement-list callback",
                    expression: "fastBoundExpression"
                )
            )
        }
        var boundExpression BoundExpression? = nil
        var result VariableSymbol? = nil
        let bindTrailingStatement() -> BoundStatement = () -> {
            var value = bindValue()
            // Cleanup replaces a tail with a result-local read. Diagnose an
            // unresolved value before that replacement hides its defaults.
            if value.Type == TypeSymbol.Error && ReportUnresolvedTargetlessValues(value) {
                if value is not BoundErrorExpression {
                    value = BoundErrorExpression.WithFailedOperands(value)
                }
            }
            if value.Type != TypeSymbol.Never &&
                TypeSymbol.ContainsNeverType(TypeSymbol.MaterializeNeverFunctionReturns(value.Type)) {
                if (valueSyntax ?? value.Syntax) is {} syntax {
                    Diagnostics.ReportExpressionMustHaveValue(syntax.Location)
                }
                value = if value is BoundErrorExpression {
                    value
                } else {
                    BoundErrorExpression.WithFailedOperands(value)
                }
            }
            boundExpression = value
            // Issue #4965 (ADR-0202): a `never` tail (every path exits) has no
            // value to keep across the cleanup region either.
            if value is BoundErrorExpression || value.Type == TypeSymbol.Void || value.Type == TypeSymbol.Never {
                return BoundExpressionStatement(valueSyntax, value)
            }
            let resultVariable = LocalVariableSymbol(
                "<blockResult${Interlocked.Increment(&binderCtx.SyntheticLocalCounter)}>",
                isReadOnly: true,
                value.Type ?? TypeSymbol.Error
            ){CallableParameterNameTree = StatementBinder.BuildCallableParameterNameTree(value)}
            result = resultVariable
            $scope.TryDeclareVariable(resultVariable)
            return BoundVariableDeclaration(valueSyntax, resultVariable, value)
        }
        let boundStatements = bindStatementList(statements, bindTrailingStatement, valueSyntax, enclosingBlock)
        let resultExpression = if result != nil {
            cast[BoundExpression](BoundVariableExpression(valueSyntax, result))
        } else {
            (
                if boundExpression is BoundErrorExpression {
                    boundExpression
                } else if boundExpression?.Type == TypeSymbol.Never {
                    // The unreachable value after the exiting tail (see
                    // BindValuelessBlockExpression).
                    cast[BoundExpression](BoundThrowExpression(nil, BoundLiteralExpression(nil, value: nil)))
                } else {
                    cast[BoundExpression](BoundLiteralExpression(valueSyntax, value: 0, TypeSymbol.Void))
                }
            )
        }
        return (boundStatements, resultExpression)
    }

    /// Binds a block-with-trailing-expression in value position. If the block
    /// has no trailing expression, reports a diagnostic. The result is either
    /// the bound trailing expression (when there are no prefix statements), or
    /// a (cref:BoundBlockExpression) wrapping the prefix statements and
    /// the trailing value.
    private func BindBlockExpressionValue(
        syntax BlockExpressionSyntax,
        canBeVoid bool = false,
        targetType TypeSymbol? = nil,
        preserveEmptyBlock bool = false,
        bindTail((ExpressionSyntax) -> BoundExpression)? = nil
    ) BoundExpression {
        let deferBlock = targetType == nil && binderCtx.DeferTargetlessConditional
        return bindDeferrableConditional(
            syntax,
            deferBlock,
            () -> BindInBlockExpressionScope(
                () -> {
                    return BindBlockExpressionValueCore(syntax, canBeVoid, targetType, preserveEmptyBlock, bindTail)
                }
            )
        )
    }

    private func BindBlockExpressionValueCore(
        syntax BlockExpressionSyntax,
        canBeVoid bool,
        targetType TypeSymbol?,
        preserveEmptyBlock bool,
        bindTail((ExpressionSyntax) -> BoundExpression)?
    ) BoundExpression {
        if syntax.Expression == nil {
            return BindValuelessBlockExpression(syntax, canBeVoid)
        }
        // Bind prefix statements and trailing expression through the shared statement-list hook so
        // span-entry lowering applies to the trailing expression even when the prefix list is empty.
        let (boundStatements, boundExpression) = BindBlockExpressionParts(
            syntax.Statements,
            Invariant.Required(
                syntax.Expression,
                "a block value has a trailing expression",
                expression: "syntax.Expression"
            ),
            canBeVoid,
            targetType,
            enclosingBlock: syntax,
            bindTail
        )
        if IsDeferredBranchyArgumentPlaceholder(boundExpression, out _) {
            return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{boundExpression})
        }
        if boundExpression is BoundErrorExpression error {
            error.KeepStatements(boundStatements)
            return error
        }
        if boundStatements.IsDefaultOrEmpty && !preserveEmptyBlock {
            return boundExpression
        }
        return BoundBlockExpression(syntax, boundStatements, boundExpression)
    }

    /// Issue #4965 / #4966 (ADR-0202): binds a block expression that has no
    /// trailing value. Two cases need no value, and they are the only ones:
    ///
    /// - The block's end is unreachable — it ends in `return`, `throw`,
    ///   `rethrow`, `break`, `continue` or `goto` (see
    ///   (cref:StatementBinder.BlockEndIsUnreachable)). Its type is then the
    ///   bottom type `never`, exactly like a throw expression's, so it unifies
    ///   with any sibling branch, arm or target type. Its never-produced value
    ///   is an unreachable `throw nil` trap after the exiting statement, which
    ///   every later stage already understands as a throw expression.
    /// - The block is in a position whose value is discarded
    ///   ([`canBeVoid`](paramref): an expression statement, a void arrow body,
    ///   a lambda body), where it is a void block, as the equivalent block
    ///   statement is.
    ///
    /// Anything else still reports GS0277.
    private func BindValuelessBlockExpression(syntax BlockExpressionSyntax, canBeVoid bool) BoundExpression {
        let statements = if syntax.Statements.IsDefaultOrEmpty {
            ImmutableArray[BoundStatement].Empty
        } else {
            bindStatementList(syntax.Statements, nil, nil, syntax)
        }
        if StatementBinder.BlockEndIsUnreachable(statements) {
            let unreachableValue = BoundThrowExpression(nil, BoundLiteralExpression(nil, value: nil))
            return BoundBlockExpression(syntax, statements, unreachableValue)
        }
        if canBeVoid {
            return BoundBlockExpression(syntax, statements, BoundLiteralExpression(syntax, value: 0, TypeSymbol.Void))
        }
        // ADR-0225 D3: a trailing expression can follow in a block expression that is open at the cut.
        let pushed = Diagnostics.PushPremiseIf(PrefixBindingContext.IsOpen(syntax), PrefixPremise.RestOfStatement)
        Diagnostics.ReportBlockExpressionMissingTrailingExpression(syntax.CloseBraceToken.Location)
        Diagnostics.PopPremiseIf(pushed)
        return BoundErrorExpression(nil)
    }

    // ADR-0225 D3 (#6424): an `else` branch can follow an if-expression or if-let expression that is
    // open at the cut, is the last construct before the cut, or ends right before a split `else` word.
    private func ReportIfExpressionMissingElseAtCut(syntax SyntaxNode, ifKeyword SyntaxToken) {
        let pushed = Diagnostics.PushPremiseIf(
            PrefixBindingContext.IsOpen(syntax) ||
                PrefixBindingContext.IsLastBeforeCut(syntax) ||
                PrefixBindingContext.IsFollowedByPartialKeywordAtCut(syntax, "else"),
            PrefixPremise.RestOfStatement
        )
        Diagnostics.ReportIfExpressionMissingElse(ifKeyword.Location)
        Diagnostics.PopPremiseIf(pushed)
    }

    // ADR-0225 D3 (#6424): an open else-block or trailing branch can still change its result type.
    private func ReportConditionalNoCommonResultTypeAtCut(syntax SyntaxNode, trueType string, falseType string) {
        let pushed = Diagnostics.PushPremiseIf(PrefixBindingContext.IsOpen(syntax), PrefixPremise.RestOfStatement)
        Diagnostics.ReportConditionalNoCommonResultType(syntax.Location, trueType, falseType)
        Diagnostics.PopPremiseIf(pushed)
    }

    private func BindInBlockExpressionScope(bind() -> BoundExpression) BoundExpression {
        $scope = BoundScope($scope)
        try {
            return bind()
        } finally {
            $scope = $scope.Pop()
        }
    }

    /// The lambda body that takes the result type of its target. See (cref:BindLambdaWithTargetTypedBody).
    private var targetTypedLambdaBody ExpressionSyntax? = nil

    /// ADR-0074 / issue #714: binds the body of an arrow lambda
    /// `(p T) -> body`. The body is either a single expression
    /// (returned as the lambda's value) or a brace-delimited block
    /// expression. Unlike (cref:BindBlockExpressionValue), a block
    /// body without a trailing expression is permitted — it produces a
    /// (cref:TypeSymbol.Void)-returning lambda.
    /// @param bodySyntax The lambda body syntax.
    /// @param targetType Optional contextual return type for a nested
    /// lambda used directly as the body or trailing block expression.
    /// @returns The bound body expression. (cref:TypeSymbol.Void) is
    /// allowed; a missing-trailing-expression block lowers to a
    /// (cref:BoundBlockExpression) whose trailing expression is a
    /// synthesized (cref:BoundLiteralExpression) placeholder of type
    /// (cref:TypeSymbol.Void).
    internal func BindLambdaBodyExpression(bodySyntax ExpressionSyntax, targetType TypeSymbol? = nil) BoundExpression {
        if bodySyntax is BlockExpressionSyntax block {
            let trailingTarget = if block.Expression != nil && IsNestedLambdaExpression(block.Expression) {
                targetType
            } else {
                default(TypeSymbol?)
            }
            return BindInBlockExpressionScope(
                () -> {
                    return BindLambdaBlockBodyExpression(block, trailingTarget)
                }
            )
        }
        return if targetType != nil &&
            (IsNestedLambdaExpression(bodySyntax) || object.ReferenceEquals(bodySyntax, targetTypedLambdaBody)) {
            BindExpression(bodySyntax, targetType)
        } else {
            BindExpression(bodySyntax, canBeVoid: true)
        }
    }

    /// Binds a lambda with a `switch` body so that each arm takes the result of the target.
    /// A `return` value does this already. Only the call that has chosen its target asks for it: an overload must not
    /// become applicable by it.
    private func BindLambdaWithTargetTypedBody(
        lambda LambdaExpressionSyntax,
        target FunctionTypeSymbol?
    ) BoundExpression {
        let previous = targetTypedLambdaBody
        targetTypedLambdaBody = lambda.Body
        try {
            return lambdas.BindLambdaExpression(lambda, target)
        } finally {
            targetTypedLambdaBody = previous
        }
    }

    private func BindLambdaBlockBodyExpression(block BlockExpressionSyntax, targetType TypeSymbol?) BoundExpression {
        // Lambda body block: a missing trailing expression means a void
        // lambda. Bind any prefix statements; if there is a trailing
        // expression, use it as the value; otherwise the value is void.
        if block.Expression == nil {
            let voidStatements = if block.Statements.IsDefaultOrEmpty {
                ImmutableArray[BoundStatement].Empty
            } else {
                bindStatementList(block.Statements, nil, nil, block)
            }
            if voidStatements.Length == 0 {
                return BoundLiteralExpression(block, value: 0, TypeSymbol.Void)
            }
            return BoundBlockExpression(block, voidStatements, BoundLiteralExpression(block, value: 0, TypeSymbol.Void))
        }
        let (boundStatements, trailing) = BindBlockExpressionParts(
            block.Statements,
            Invariant.Required(
                block.Expression,
                "a value-returning lambda block has a trailing expression",
                expression: "block.Expression"
            ),
            canBeVoid: true,
            targetType,
            enclosingBlock: block
        )
        if boundStatements.Length == 0 {
            return trailing
        }
        return BoundBlockExpression(block, boundStatements, trailing)
    }

    /// Issue #1232: value-producing if/conditional ergonomics. When exactly one
    /// branch is a compile-time constant integer literal and the OTHER branch is
    /// a (non-literal) integer-typed expression, adapt the literal to that
    /// integer type when its value is representable there — mirroring the
    /// constant-integer-literal adaptation that `BindBinaryExpression`
    /// performs for binary operands (#1144). This lets idiomatic forms such as
    /// `if cond { someUint32 } else { 0 }` (and the equivalent
    /// `cond ? someUint32 : 0`) unify on the wider arm's type without an
    /// explicit cast on the `0`, exactly as C# does. An out-of-range literal
    /// is left unchanged so the no-common-type path still reports GS0263.
    private func TryAdaptConditionalIntegerLiteralArm(ref whenTrue BoundExpression, ref whenFalse BoundExpression) {
        if whenTrue is BoundLiteralExpression trueLit &&
            IsIntegerLiteralValue(trueLit.Value) &&
            !(whenFalse is BoundLiteralExpression) &&
            IsIntegerType(whenFalse.Type) &&
            TryAdaptIntegerLiteral(trueLit.Value, whenFalse.Type, out var adaptedTrue) {
            whenTrue = BoundLiteralExpression.Adapt(whenTrue.Syntax, adaptedTrue, trueLit)
        } else if whenFalse is BoundLiteralExpression falseLit &&
            IsIntegerLiteralValue(falseLit.Value) &&
            !(whenTrue is BoundLiteralExpression) &&
            IsIntegerType(whenTrue.Type) &&
            TryAdaptIntegerLiteral(falseLit.Value, whenTrue.Type, out var adaptedFalse) {
            whenFalse = BoundLiteralExpression.Adapt(whenFalse.Syntax, adaptedFalse, falseLit)
        }
    }

    private func ConvertConditionalBranchWithNarrowing(
        location TextLocation,
        branch BoundExpression,
        target TypeSymbol?,
        branchExitFrame Dictionary[AccessPath, TypeSymbol]?,
        patternVariables ImmutableArray[LocalVariableSymbol] = default(ImmutableArray[LocalVariableSymbol]),
        regionOwner SyntaxNode? = nil
    ) BoundExpression {
        let convert = () -> {
            if branchExitFrame == nil || branchExitFrame.Count == 0 {
                return ConvertConditionalBranch(location, branch, target)
            }
            PushExpressionNarrowingFrame(branchExitFrame, GetCurrentExpressionCallableAliases())
            try {
                return ConvertConditionalBranch(location, branch, target)
            } finally {
                PopExpressionNarrowingFrame()
            }
        }
        return if patternVariables.IsDefaultOrEmpty {
            convert()
        } else {
            BindWithPatternVariables(patternVariables, convert, branch.Syntax, regionOwner)
        }
    }

    private func ConvertConditionalBranch(
        location TextLocation,
        branch BoundExpression,
        target TypeSymbol?
    ) BoundExpression {
        // Issue #1496: a bare `default` arm is bound to a placeholder
        // `BoundDefaultExpression(syntax, TypeSymbol.Error)` (see
        // BindDefaultExpression) that must acquire the concrete conditional
        // result type before emit. The `?:` path pre-types this from the
        // sibling arm, but the if-expression path (BindIfExpression) does not,
        // so the placeholder would otherwise reach the early-out below and
        // surface to the emitter as an `Error`-typed node — which emits a
        // bogus `ldnull` instead of a zero-initialized value of the merge
        // target (`initobj` for value types / type parameters / nullable open
        // generics). Materialise it against the computed merge target here so
        // BOTH `if` and `?:` (and any future caller) are covered. This runs
        // before the `branch.Type == TypeSymbol.Error` early-out, which is kept
        // for genuine error cascades where `target` is itself Error/Void.
        if branch is BoundDefaultExpression bareDefault &&
            bareDefault.Type == TypeSymbol.Error &&
            target != nil &&
            target != TypeSymbol.Error &&
            target != TypeSymbol.Void {
            return BoundDefaultExpression(bareDefault.Syntax, target)
        }
        if target == TypeSymbol.Error || branch.Type == TypeSymbol.Error {
            return branch
        }
        // Issue #1018: a throw-expression branch (bottom `never` type) is left
        // as-is — it produces no value to convert, and the emitter leaves the
        // merge point unreachable from this branch.
        if branch.Type == TypeSymbol.Never {
            return branch
        }
        let commonType = Invariant.Required(target, "a conditional branch has a result type", expression: "target")
        if object.ReferenceEquals(branch.Type, commonType) {
            return branch
        }
        let entryAliases = GetCurrentExpressionCallableAliases()
        let converted = conversions.BindConversion(location, branch, commonType)
        if !(converted is BoundErrorExpression) && !object.ReferenceEquals(converted, branch) {
            InvalidateExpressionNarrowingFrames(converted, entryAliases)
        }
        return converted
    }

    /// Issue #5613: gets the location of the value of a branch: the trailing value of a block, or the branch.
    /// @param branch The branch syntax.
    /// @returns The location of the branch value.
    private func BranchValueLocation(branch ExpressionSyntax) TextLocation -> if branch is BlockExpressionSyntax{
        Expression: {} value
    } {
        value.Location
    } else {
        branch.Location
    }

    private func BindChannelReceiveExpression(syntax UnaryExpressionSyntax) BoundExpression {
        // ADR-0174 D1/D3: `<-ch` lowers to ChannelOps.Receive<T>(ch, default) —
        // the element's zero value on a closed channel, delivered without an
        // exception. The operand may be any channel-shaped handle (D2's matrix);
        // a send-only `out chan[T]` cannot be received from (GS0550).
        var operand = BindExpression(syntax.Operand)
        if operand is BoundErrorExpression || ReportUnresolvedTargetlessValues(operand) {
            return BoundErrorExpression(nil)
        }
        // ADR-0186 §4: a receive requires a non-null channel, so a platform
        // operand is checked (and unwrapped) here, like any other receiver.
        operand = binderCtx.InsertPlatformCheck(operand, syntax.Operand.Location, "a channel receive operand")
        if !ChannelTypeSymbol.TryGetChannelShape(operand.Type, out var elementType, out var direction, out _) {
            Diagnostics.ReportReceiveOperandIsNotChannel(syntax.Operand.Location, operand.Type)
            return BoundErrorExpression(nil)
        }
        if direction == ChannelDirection.Out {
            Diagnostics.ReportReceiveFromSendOnlyChannel(syntax.OperatorToken.Location, operand.Type)
            return BoundErrorExpression(nil)
        }
        if !EnsureChannelRuntime(syntax.OperatorToken.Location) {
            return BoundErrorExpression(nil)
        }
        return binderCtx.ChannelRuntime.BindReceive(syntax, operand, elementType, direction, binderCtx.AmbientContext())
    }

    /// ADR-0174 D1: every channel operation lowers onto `Gsharp.Runtime.Channels`;
    /// when that assembly is not in the reference set the construct cannot be
    /// emitted, and the existing target-framework diagnostic names the missing type.
    /// @param location Where to anchor the diagnostic.
    /// @returns `true` when the runtime is available.
    internal func EnsureChannelRuntime(location TextLocation) bool {
        if binderCtx.ChannelRuntime.IsAvailable {
            return true
        }
        Diagnostics.ReportTargetFrameworkMemberUnavailable(location, ChannelRuntimeBinder.ChanTypeName)
        return false
    }

    private func BindBinaryExpression(syntax BinaryExpressionSyntax) BoundExpression -> BindBinaryExpression(
        syntax,
        coalesceTargetType: nil
    )

    private func BindBinaryExpression(syntax BinaryExpressionSyntax, coalesceTargetType TypeSymbol?) BoundExpression {
        // Issue #1480: when a `??` argument has no contextual target type and the
        // overload binder requested deferral (DeferTargetlessConditional), a
        // no-common-type failure is parked as a placeholder retaining the syntax
        // rather than reported, then re-bound once the parameter type is known.
        // Consume the flag immediately so nested sub-expressions bind normally.
        let deferTargetlessCoalesce = syntax.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken &&
            coalesceTargetType == nil &&
            binderCtx.DeferTargetlessConditional
        if syntax.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken {
            this.binderCtx.DeferTargetlessConditional = false
            return bindDeferrableConditional(
                syntax,
                deferTargetlessCoalesce,
                () -> BindBinaryExpressionCore(syntax, coalesceTargetType, deferTargetlessCoalesce)
            )
        }
        return BindBinaryExpressionCore(syntax, coalesceTargetType, deferTargetlessCoalesce: false)
    }

    private func BindBinaryExpressionCore(
        syntax BinaryExpressionSyntax,
        coalesceTargetType TypeSymbol?,
        deferTargetlessCoalesce bool
    ) BoundExpression {
        let coalesceDiagMark = Diagnostics.Count
        let coalesceSuppressionMark = Diagnostics.SuppressionCount
        let leftEntryAliases = GetCurrentExpressionCallableAliases()
        var unwrappedCoalesceLeft = syntax.Left
        while unwrappedCoalesceLeft is ParenthesizedExpressionSyntax parenthesizedLeft {
            unwrappedCoalesceLeft = parenthesizedLeft.Expression
        }
        var unwrappedCoalesceRight = syntax.Right
        while unwrappedCoalesceRight is ParenthesizedExpressionSyntax parenthesizedRight {
            unwrappedCoalesceRight = parenthesizedRight.Expression
        }
        let isCoalesce = syntax.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken
        let leftIsBranchy = isCoalesce && IsTargetTypedBranchyArgumentSyntax(unwrappedCoalesceLeft)
        let rightIsBranchy = isCoalesce && IsTargetTypedBranchyArgumentSyntax(unwrappedCoalesceRight)
        var boundLeft BoundExpression
        if isCoalesce && coalesceTargetType != nil && IsTargetDependentExpressionSyntax(syntax.Left) {
            let leftTarget = if coalesceTargetType.AdmitsNil {
                coalesceTargetType
            } else {
                cast[TypeSymbol](NullableTypeSymbol.Get(coalesceTargetType))
            }
            boundLeft = BindExpression(syntax.Left, leftTarget)
        } else {
            let prevLeftDefer = binderCtx.DeferTargetlessConditional
            let leftSnapshot = if leftIsBranchy && coalesceTargetType != nil {
                CaptureNarrowingBindSnapshot()
            } else {
                default(StatementBinder.NarrowingBindSnapshot?)
            }
            let leftExprFrames = if leftIsBranchy && coalesceTargetType != nil {
                CaptureExpressionNarrowingFrames()
            } else {
                default(
                    List[
                        (
                            Id int32,
                            Frame NarrowingFrame?,
                            Entries NarrowingFrameSnapshot?,
                            Aliases HashSet[VariableSymbol]
                        )
                    ]?
                )
            }
            let leftDiagMark = Diagnostics.Count
            let leftSuppressionMark = Diagnostics.SuppressionCount
            if leftIsBranchy && (deferTargetlessCoalesce || coalesceTargetType != nil) {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                boundLeft = BindExpression(syntax.Left)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevLeftDefer
            }
            if leftIsBranchy && coalesceTargetType != nil {
                let leftTarget = if coalesceTargetType.AdmitsNil {
                    coalesceTargetType
                } else {
                    cast[TypeSymbol](NullableTypeSymbol.Get(coalesceTargetType))
                }
                let shouldRebindLeft = (
                    IsDeferredBranchyArgumentPlaceholder(boundLeft, out _) &&
                        CanDeferredBranchyArgumentConvertTo(boundLeft, leftTarget, conversions)
                ) ||
                    (
                        boundLeft.Type != TypeSymbol.Error &&
                            boundLeft.Type.AdmitsNil &&
                            !conversions.ClassifyArgumentConversion(boundLeft, leftTarget).IsImplicit &&
                            !conversions.CanApplyUserDefinedImplicitArgumentConversion(boundLeft, leftTarget) &&
                            CanRebindUnifiedBranchyArgumentTo(boundLeft, leftTarget, conversions)
                    )
                if shouldRebindLeft {
                    Diagnostics.TruncateTo(leftDiagMark)
                    Diagnostics.RestoreSuppressionsTo(leftSuppressionMark)
                    RestoreExpressionNarrowingFrames(leftExprFrames)
                    if leftSnapshot is {} savedLeftSnapshot {
                        RestoreNarrowingBindSnapshot(savedLeftSnapshot)
                    }
                    boundLeft = BindExpression(syntax.Left, leftTarget)
                } else if IsDeferredBranchyArgumentPlaceholder(boundLeft, out _) {
                    Diagnostics.TruncateTo(leftDiagMark)
                    Diagnostics.RestoreSuppressionsTo(leftSuppressionMark)
                    RestoreExpressionNarrowingFrames(leftExprFrames)
                    if leftSnapshot is {} savedLeftSnapshot {
                        RestoreNarrowingBindSnapshot(savedLeftSnapshot)
                    }
                    boundLeft = BindExpression(syntax.Left)
                }
            }
        }
        // ADR-0069 / issue #700: `&&` short-circuits — the right operand is
        // only evaluated when the left operand was true. Thread any
        // narrowing implied by the left operand into the right-operand
        // binder so `x is T && f(x)` binds `f(x)` with `x` narrowed to `T`.
        //
        // ADR-0069 addendum / issue #712: `||` short-circuits too — the
        // right operand is only evaluated when the left operand was false.
        // Thread the left's else-frame (its negative narrowing) so
        // `!(x is T) || f(x)` binds `f(x)` with `x` narrowed to `T`.
        //
        // ADR-0166: the same short-circuit regions scope pattern variables —
        // `x is T t && t.Length > 0` binds `t.Length` with `t` in scope, and
        // `!(x is T t) || t.Length > 0` likewise through the negation.
        let preLeftEffectsNarrowing = CaptureNarrowingBindSnapshot()
        var boundRight BoundExpression
        var rightEntryAliases HashSet[VariableSymbol]? = nil
        if syntax.OperatorToken.Kind == SyntaxKind.AmpersandAmpersandToken {
            applyShortCircuitOperandEffects(syntax.Left, boundLeft, leftEntryAliases)
            let rightFrame = TryClassifyTypeTestNarrowingForAnd(
                boundLeft,
                leftEntryAliases,
                out var rightAliases,
                out var skippedAliases
            )
            SyncActiveExpressionCallableAliases(skippedAliases)
            setCallableAliases(skippedAliases)
            let beforeRight = CaptureExpressionNarrowingFrames()
            let (leftWhenTrue, _) = PatternVariables.Classify(boundLeft)
            ApplySubExpressionNarrowingEffects(syntax.Left, boundLeft)
            boundRight = BindWithPatternVariables(
                leftWhenTrue,
                () -> {
                    return BindExpressionWithNarrowing(syntax.Right, rightFrame, aliases: rightAliases)
                },
                syntax.Right,
                syntax
            )
            applyShortCircuitOperandEffects(syntax.Right, boundRight, rightAliases)
            MergeBranchExpressionNarrowingFrames(beforeRight)
            ReportDuplicatePatternVariables(PatternVariables.Classify(boundRight).WhenTrue, leftWhenTrue)
        } else if syntax.OperatorToken.Kind == SyntaxKind.PipePipeToken {
            applyShortCircuitOperandEffects(syntax.Left, boundLeft, leftEntryAliases)
            let rightFrame = TryClassifyTypeTestNarrowingForOr(
                boundLeft,
                leftEntryAliases,
                out var rightAliases,
                out var skippedAliases
            )
            SyncActiveExpressionCallableAliases(skippedAliases)
            setCallableAliases(skippedAliases)
            let beforeRight = CaptureExpressionNarrowingFrames()
            let (_, leftWhenFalse) = PatternVariables.Classify(boundLeft)
            ApplySubExpressionNarrowingEffects(syntax.Left, boundLeft)
            boundRight = BindWithPatternVariables(
                leftWhenFalse,
                () -> {
                    return BindExpressionWithNarrowing(syntax.Right, rightFrame, aliases: rightAliases)
                },
                syntax.Right,
                syntax
            )
            applyShortCircuitOperandEffects(syntax.Right, boundRight, rightAliases)
            MergeBranchExpressionNarrowingFrames(beforeRight)
            ReportDuplicatePatternVariables(PatternVariables.Classify(boundRight).WhenFalse, leftWhenFalse)
        } else if isCoalesce && coalesceTargetType != nil && IsTargetDependentExpressionSyntax(syntax.Right) {
            ApplySubExpressionNarrowingEffects(syntax.Left, boundLeft)
            let beforeRight = CaptureExpressionNarrowingFrames()
            let preRightSnapshot = CaptureNarrowingBindSnapshot()
            boundRight = BindExpression(syntax.Right, coalesceTargetType)
            ApplySubExpressionNarrowingEffects(syntax.Right, boundRight)
            MergeBranchExpressionNarrowingFrames(beforeRight)
            intersectNarrowingWithSnapshot?(preRightSnapshot)
        } else if isCoalesce {
            ApplySubExpressionNarrowingEffects(syntax.Left, boundLeft)
            let beforeRight = CaptureExpressionNarrowingFrames()
            let preRightSnapshot = CaptureNarrowingBindSnapshot()
            let rightDiagMark = Diagnostics.Count
            let rightSuppressionMark = Diagnostics.SuppressionCount
            let prevRightDefer = binderCtx.DeferTargetlessConditional
            if rightIsBranchy && (deferTargetlessCoalesce || coalesceTargetType != nil) {
                this.binderCtx.DeferTargetlessConditional = true
            }
            try {
                boundRight = BindExpression(syntax.Right)
            } finally {
                this.binderCtx.DeferTargetlessConditional = prevRightDefer
            }
            let nilLambdaTarget = coalesceTargetType ?? boundLeft.Type.StripTopLevelReferenceNullability()
            let rebindTarget = if conversions.TryGetOpenNilLambda(boundRight, nilLambdaTarget, out _, out _) {
                nilLambdaTarget
            } else if rightIsBranchy && coalesceTargetType != nil {
                let isDeferredRight = IsDeferredBranchyArgumentPlaceholder(boundRight, out _)
                let shouldRebindRight = isDeferredRight ||
                    (
                        boundRight.Type != TypeSymbol.Error &&
                            !conversions.ClassifyArgumentConversion(boundRight, coalesceTargetType).IsImplicit &&
                            !conversions.CanApplyUserDefinedImplicitArgumentConversion(
                                boundRight,
                                coalesceTargetType
                            ) &&
                            CanRebindUnifiedBranchyArgumentTo(boundRight, coalesceTargetType, conversions)
                    )
                if shouldRebindRight {
                    coalesceTargetType
                } else {
                    default(TypeSymbol?)
                }
            } else {
                default(TypeSymbol?)
            }
            if rebindTarget != nil {
                Diagnostics.TruncateTo(rightDiagMark)
                Diagnostics.RestoreSuppressionsTo(rightSuppressionMark)
                RestoreExpressionNarrowingFrames(beforeRight)
                RestoreNarrowingBindSnapshot(preRightSnapshot)
                boundRight = BindExpression(syntax.Right, rebindTarget)
            }
            ApplySubExpressionNarrowingEffects(syntax.Right, boundRight)
            MergeBranchExpressionNarrowingFrames(beforeRight)
            intersectNarrowingWithSnapshot?(preRightSnapshot)
        } else {
            ApplySubExpressionNarrowingEffects(syntax.Left, boundLeft)
            rightEntryAliases = getCallableAliases()
            boundRight = BindExpression(syntax.Right)
        }
        if syntax.OperatorToken.Kind == SyntaxKind.PlusToken &&
            boundLeft is BoundUtf8StringExpression leftUtf8 &&
            boundRight is BoundUtf8StringExpression rightUtf8 &&
            SyntaxFacts.IsUtf8LiteralRepresentation(syntax.Left) &&
            SyntaxFacts.IsUtf8LiteralRepresentation(syntax.Right) {
            if leftUtf8.Bytes.Length > int32.MaxValue - 1 - rightUtf8.Bytes.Length {
                Diagnostics.ReportInvalidUtf8StringLiteral(syntax.Location, "The combined backing data is too large.")
                return BoundErrorExpression(syntax)
            }
            return BoundUtf8StringExpression(
                syntax,
                leftUtf8.Bytes.AddRange(rightUtf8.Bytes),
                leftUtf8.Type,
                leftUtf8.CreateSpan,
                leftUtf8.Slice
            )
        }
        // Issue #6934: a bare `default` on the left of `??` takes the nullable form of the
        // expression's target, as in `let r int32 = (c ? default : 2) ?? 9`. An argument has no
        // target yet, so `?:` typed it from its sibling. When that leaves a value type that
        // cannot be nil, the whole `??` waits for the parameter instead of being rejected.
        if deferTargetlessCoalesce &&
            (
                IsDeferredBranchyArgumentPlaceholder(boundLeft, out _) ||
                    IsDeferredBranchyArgumentPlaceholder(boundRight, out _) ||
                    (IsTargetDependentExpressionSyntax(syntax.Left) && CannotBeNilCoalesceLeft(boundLeft.Type))
            ) &&
            (boundLeft is not BoundErrorExpression || IsDeferredBranchyArgumentPlaceholder(boundLeft, out _)) &&
            (boundRight is not BoundErrorExpression || IsDeferredBranchyArgumentPlaceholder(boundRight, out _)) {
            Diagnostics.TruncateTo(coalesceDiagMark)
            Diagnostics.RestoreSuppressionsTo(coalesceSuppressionMark)
            return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{boundLeft, boundRight})
        }
        let operation = BindBinaryOperation(
            syntax,
            syntax.OperatorToken.Kind,
            syntax.OperatorToken.Location,
            syntax.OperatorToken.Text,
            syntax.Location,
            boundLeft,
            boundRight,
            syntax.Left.Location,
            syntax.Right.Location,
            coalesceTargetType,
            deferTargetlessCoalesce,
            coalesceDiagMark,
            preLeftEffectsNarrowing
        )
        let isDeferredPlaceholder = deferTargetlessCoalesce && IsDeferredBranchyArgumentPlaceholder(operation, out _)
        if operation is BoundErrorExpression failedOperation && !isDeferredPlaceholder {
            // The operands keep their answers in the semantic model (#6187). A deferred `??` is bound
            // again with its target type.
            failedOperation.KeepOperands(boundLeft, boundRight)
        }
        if isDeferredPlaceholder {
            Diagnostics.RestoreSuppressionsTo(coalesceSuppressionMark)
        } else if operation is BoundBinaryExpression binOp &&
            binOp
                .Op
                .Kind is not(
                    BoundBinaryOperatorKind.LogicalAnd or
                        BoundBinaryOperatorKind.LogicalOr or
                        BoundBinaryOperatorKind.NullCoalesce
                ) {
            recordAppliedBinaryLeft?(binOp, rightEntryAliases)
        }
        return operation
    }

    /// Binds a binary operator on two bound operands: native, built-in, user-defined, CLR, and reference-equality
    /// operators, in that order. Issue #5688: a `==` or `!=` relational pattern binds its test here, so the
    /// pattern and the binary expression make the same operator decision.
    /// @param syntax The syntax of the operation, used for the bound nodes.
    /// @param operatorKind The operator token kind.
    /// @param operatorLocation The operator location, used for diagnostics.
    /// @param operatorText The operator text, used for diagnostics.
    /// @param location The location of the complete operation.
    /// @param left The bound left operand.
    /// @param right The bound right operand.
    /// @param leftLocation The left operand location.
    /// @param rightLocation The right operand location.
    /// @param coalesceTargetType The contextual target type of a `??` operation, or `nil`.
    /// @param deferTargetlessCoalesce Whether a `??` without a common type is deferred instead of reported.
    /// @param coalesceDiagMark The diagnostic count before the `??` operands were bound.
    /// @returns The bound operation, or a (cref:BoundErrorExpression) after a diagnostic.
    internal func BindBinaryOperation(
        syntax SyntaxNode,
        operatorKind SyntaxKind,
        operatorLocation TextLocation,
        operatorText string,
        location TextLocation,
        left BoundExpression,
        right BoundExpression,
        leftLocation TextLocation,
        rightLocation TextLocation,
        coalesceTargetType TypeSymbol? = nil,
        deferTargetlessCoalesce bool = false,
        coalesceDiagMark int32 = 0,
        preLeftEffectsNarrowing StatementBinder.NarrowingBindSnapshot? = nil
    ) BoundExpression {
        var boundLeft = left
        var boundRight = right
        // Issue #5019: logical `&&` and `||` require `bool` on both sides, so a bare `default`
        // operand takes `TypeSymbol.Bool`. Equality operators (`==` and `!=`) target-type a bare
        // `default` operand from the other operand when that operand has a concrete type. Any
        // remaining unresolved bare `default` operand reports GS0362 instead of reaching emit as
        // an error-typed node with zero diagnostics (GS9998).
        if (operatorKind is SyntaxKind.AmpersandAmpersandToken or SyntaxKind.PipePipeToken) {
            boundLeft = MaterializeBareDefault(boundLeft, TypeSymbol.Bool)
            boundRight = MaterializeBareDefault(boundRight, TypeSymbol.Bool)
        } else if (operatorKind is SyntaxKind.EqualsEqualsToken or SyntaxKind.BangEqualsToken) {
            if CanSupplyBareDefaultEqualityType(boundRight.Type) {
                boundLeft = MaterializeBareDefault(boundLeft, boundRight.Type)
            } else if CanSupplyBareDefaultEqualityType(boundLeft.Type) {
                boundRight = MaterializeBareDefault(boundRight, boundLeft.Type)
            }
        }
        if boundLeft.Type == TypeSymbol.Error || boundRight.Type == TypeSymbol.Error {
            if TryBindDelegateCombinationOperator(
                operatorKind,
                &boundLeft,
                &boundRight,
                leftLocation,
                rightLocation,
                out var delegateOperator
            ) {
                return BoundBinaryExpression(
                    nil,
                    boundLeft,
                    Invariant.Required(
                        delegateOperator,
                        "a successful delegate bind produces an operator",
                        expression: "delegateOperator"
                    ),
                    boundRight
                )
            }
            if deferTargetlessCoalesce {
                Diagnostics.TruncateTo(coalesceDiagMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{boundLeft, boundRight})
            }
            let _ = ReportUnresolvedTargetlessValues(boundLeft)
            let _ = ReportUnresolvedTargetlessValues(boundRight)
            return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
        }
        let nativeEqualityLeftType = if boundLeft.Type.TryGetStatedNullableUnderlying(out var nullableNativeLeft) {
            nullableNativeLeft
        } else {
            boundLeft.Type
        }
        let nativeEqualityRightType = if boundRight.Type.TryGetStatedNullableUnderlying(out var nullableNativeRight) {
            nullableNativeRight
        } else {
            boundRight.Type
        }
        let nativeLeftClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            nativeEqualityLeftType,
            $scope.References,
            allowSymbolicErasure: true
        )
        let nativeRightClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            nativeEqualityRightType,
            $scope.References,
            allowSymbolicErasure: true
        )
        if (
            ManagedReferenceTypes.TryGetElement(nativeEqualityLeftType, out _, out _) &&
                !ManagedReferenceTypes.IsCompatible(nativeLeftClr)
        ) ||
            (
                ManagedReferenceTypes.TryGetElement(nativeEqualityRightType, out _, out _) &&
                    !ManagedReferenceTypes.IsCompatible(nativeRightClr)
            ) {
            Diagnostics.ReportManagedReference(
                location,
                "reference the matching Gsharp.Runtime.Values runtime; the managed-reference ABI is incompatible"
            )
            return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
        }
        if (operatorKind is SyntaxKind.EqualsEqualsToken or SyntaxKind.BangEqualsToken) &&
            ManagedReferenceTypes.TryGetElement(nativeEqualityLeftType, out _, out var leftReadOnlyManaged) &&
            ManagedReferenceTypes.TryGetElement(nativeEqualityRightType, out _, out var rightReadOnlyManaged) {
            if leftReadOnlyManaged != rightReadOnlyManaged ||
                ManagedReferenceTypes.HaveIncompatibleElements(nativeEqualityLeftType, nativeEqualityRightType) {
                Diagnostics.ReportManagedReference(
                    operatorLocation,
                    "location equality requires identical referent permissions and type; use SameLocation to compare permissions"
                )
                return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
            }
            let name = if operatorKind == SyntaxKind.EqualsEqualsToken { "op_Equality" } else { "op_Inequality" }
            let method = Invariant.Required(
                Invariant
                    .Required(nativeLeftClr, "managed handles have a CLR type", expression: "nativeLeftClr")
                    .GetMethod(name),
                "the runtime declares location equality",
                expression: "Invariant.Required(nativeLeftClr, \"managed handles have a CLR type\").GetMethod(name)"
            )
            return BoundClrBinaryOperatorExpression(
                syntax,
                operatorKind,
                boundLeft,
                boundRight,
                method,
                TypeSymbol.Bool
            )
        }
        if (operatorKind is SyntaxKind.EqualsEqualsToken or SyntaxKind.BangEqualsToken) &&
            NativeSliceTypes.TryGetElement(nativeEqualityLeftType, out _, out var leftReadOnly) &&
            NativeSliceTypes.TryGetElement(nativeEqualityRightType, out _, out var rightReadOnly) {
            if leftReadOnly != rightReadOnly ||
                NativeSliceTypes.HaveIncompatibleElements(nativeEqualityLeftType, nativeEqualityRightType) {
                Diagnostics.ReportUndefinedBinaryOperator(
                    operatorLocation,
                    operatorText,
                    boundLeft.Type,
                    boundRight.Type
                )
                return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
            }
            let methodName = if operatorKind == SyntaxKind.EqualsEqualsToken { "op_Equality" } else { "op_Inequality" }
            let clrType = Invariant.Required(
                nativeLeftClr,
                "the enclosing TryGetElement success establishes the native CLR type",
                expression: "nativeLeftClr"
            )
            let method = Invariant.Required(
                clrType.GetMethod(methodName, BindingFlags.Public | BindingFlags.Static),
                "TryGetElement selects the SDK Slice/ReadOnlySlice definition, whose ABI declares both equality operators",
                expression: "clrType.GetMethod(methodName, BindingFlags.Public | BindingFlags.Static)"
            )
            TryLiftNullableClrOperatorOperands(
                operatorKind,
                &boundLeft,
                &boundRight,
                leftLocation,
                rightLocation,
                nativeEqualityLeftType,
                nativeEqualityLeftType,
                TypeSymbol.Bool,
                hasByRefSignature: false,
                out _
            )
            return BoundClrBinaryOperatorExpression(
                syntax,
                operatorKind,
                boundLeft,
                boundRight,
                method,
                TypeSymbol.Bool
            )
        }
        // ADR-0122 / issue #1014: pointer arithmetic (`p + i`, `i + p`, `p - i`)
        // and pointer comparison (`==`, `!=`, `<`, …) inside an unsafe context.
        // Lowered to native-int (`nint`) arithmetic/comparison plus pointer
        // reinterpret conversions — no dedicated bound node is required.
        if (boundLeft.Type is PointerTypeSymbol or FunctionPointerTypeSymbol) ||
            (boundRight.Type is PointerTypeSymbol or FunctionPointerTypeSymbol) {
            let pointerResult BoundExpression? = TryBindPointerBinaryOperation(
                operatorKind,
                operatorLocation,
                boundLeft,
                boundRight
            )
            if pointerResult != nil {
                return pointerResult
            }
        }
        if (operatorKind == SyntaxKind.EqualsEqualsToken || operatorKind == SyntaxKind.BangEqualsToken) &&
            (
                (boundRight.Type == TypeSymbol.Null && IsExplicitlyNonNullImportedResult(boundLeft)) ||
                    (boundLeft.Type == TypeSymbol.Null && IsExplicitlyNonNullImportedResult(boundRight))
            ) {
            Diagnostics.ReportUndefinedBinaryOperator(operatorLocation, operatorText, boundLeft.Type, boundRight.Type)
            return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
        }
        // Issue #3501 / ADR-0171: tuple `==` / `!=` desugars to element-wise
        // comparison. Tuples never match the built-in table or a user
        // `operator` (the structural tuple type cannot declare one), so this
        // arm short-circuits the whole chain. One tuple against a non-tuple
        // deliberately falls through (→ GS0129).
        if ((operatorKind is SyntaxKind.EqualsEqualsToken or SyntaxKind.BangEqualsToken)) &&
            boundLeft.Type is TupleTypeSymbol &&
            boundRight.Type is TupleTypeSymbol {
            return BindTupleEquality(syntax, operatorKind, operatorLocation, operatorText, boundLeft, boundRight)
        }
        if operatorKind == SyntaxKind.QuestionQuestionToken {
            if boundLeft is BoundUnaryExpression{IsNarrowingUnwrap: true} narrowedLeft {
                boundLeft = narrowedLeft.Operand
            }
            if CannotBeNilCoalesceLeft(boundLeft.Type) ||
                (boundLeft.Type == TypeSymbol.Null && Binder.IsNonNullableValueTypeForConstraint(boundRight.Type)) {
                Diagnostics.ReportUndefinedBinaryOperator(
                    operatorLocation,
                    operatorText,
                    boundLeft.Type,
                    boundRight.Type
                )
                return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
            }
            if boundRight.Type == TypeSymbol.Null &&
                !binderCtx.ValidateSourceNullableResult(
                    boundLeft.Type,
                    operatorLocation,
                    []TypeSymbol{boundLeft.Type, boundRight.Type}
                ) {
                return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
            }
        }
        var boundOperator BoundBinaryOperator? = BindBinaryOperatorWithNumericAdaptation(
            operatorKind,
            &boundLeft,
            &boundRight,
            leftLocation,
            rightLocation
        )
        if boundOperator != nil &&
            boundOperator.Kind == BoundBinaryOperatorKind.NullCoalesce &&
            coalesceTargetType != nil {
            if boundLeft.Type == TypeSymbol.Null &&
                ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(
                    boundRight,
                    coalesceTargetType
                ) {
                boundOperator = BoundBinaryOperator.MakeNullCoalesce(
                    boundLeft.Type,
                    boundRight.Type,
                    coalesceTargetType
                )
            } else if boundRight.Type == TypeSymbol.Null &&
                ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(
                    boundLeft,
                    coalesceTargetType
                ) {
                let leftTarget = if coalesceTargetType.IsStatedNullable {
                    coalesceTargetType
                } else {
                    cast[TypeSymbol](NullableTypeSymbol.Get(coalesceTargetType))
                }
                boundLeft = conversions.BindConversion(leftLocation, boundLeft, leftTarget)
                boundOperator = BoundBinaryOperator.MakeNullCoalesce(boundLeft.Type, boundRight.Type, leftTarget)
            }
        }
        if boundOperator == nil && operatorKind == SyntaxKind.QuestionQuestionToken {
            let leftUnderlying TypeSymbol = boundLeft.Type.UnwrapAnyNullability()
            let rightUnderlying TypeSymbol = boundRight.Type.UnwrapAnyNullability()
            if leftUnderlying != TypeSymbol.Null &&
                ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(
                    boundRight,
                    leftUnderlying
                ) {
                let common = TypeSymbol.CoalesceReferenceNullability(leftUnderlying, boundRight.Type)
                boundOperator = BoundBinaryOperator.MakeNullCoalesce(boundLeft.Type, boundRight.Type, common)
            } else if rightUnderlying != TypeSymbol.Null &&
                ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(
                    boundLeft,
                    rightUnderlying
                ) {
                let leftTarget = if boundLeft.Type.IsStatedNullable {
                    cast[TypeSymbol](NullableTypeSymbol.Get(rightUnderlying))
                } else {
                    rightUnderlying
                }
                boundLeft = conversions.BindConversion(leftLocation, boundLeft, leftTarget)
                let common = TypeSymbol.CoalesceReferenceNullability(rightUnderlying, boundRight.Type)
                boundOperator = BoundBinaryOperator.MakeNullCoalesce(boundLeft.Type, boundRight.Type, common)
            }
        }
        // Issue #1480: target-typed null-coalescing. When `a ?? b` has no natural
        // common operand type (so the standard bind produced no operator) but the
        // consuming context supplies a target type both operands implicitly
        // convert to (e.g. sibling classes `A`/`B` each implementing `IShape`,
        // coalesced where an `IShape` is expected), synthesize a NullCoalesce
        // operator whose result is the target type. The operand conversions to
        // the target are inserted by the NullCoalesce tail below; the emitter's
        // interface-merge cast (#1480) realigns each branch's stack type.
        if boundOperator == nil &&
            operatorKind == SyntaxKind.QuestionQuestionToken &&
            TryBindTargetTypedNullCoalesce(boundLeft, boundRight, coalesceTargetType, out var targetTypedCoalesce) {
            boundOperator = targetTypedCoalesce
        }
        if boundOperator == nil {
            // Streams D + C: user-defined `operator` methods then CLR `op_*`
            // methods, shared with the compound-assignment path (issue #1554).
            let fallback BoundExpression? = TryBindBinaryWithUserAndClrFallback(
                operatorKind,
                &boundLeft,
                &boundRight,
                leftLocation,
                rightLocation,
                out var ambiguous
            )
            if fallback != nil {
                if !object.ReferenceEquals(boundLeft, left) && preLeftEffectsNarrowing is {} savedBeforeLeft {
                    RestoreNarrowingBindSnapshot(savedBeforeLeft)
                    if syntax is BinaryExpressionSyntax binarySyntax {
                        ApplySubExpressionNarrowingEffects(binarySyntax.Left, boundLeft)
                        boundRight = Diagnostics.ReplaceDiagnosticsIn(
                            binarySyntax.Right.Location,
                            () -> BindExpression(binarySyntax.Right)
                        )
                        var rebuiltLeft = left
                        let rebuiltFallback = TryBindBinaryWithUserAndClrFallback(
                            operatorKind,
                            &rebuiltLeft,
                            &boundRight,
                            leftLocation,
                            rightLocation,
                            out ambiguous
                        )
                        ApplySubExpressionNarrowingEffects(binarySyntax.Right, boundRight)
                        if rebuiltFallback != nil {
                            return rebuiltFallback
                        }
                        return BindBinaryOperation(
                            syntax,
                            operatorKind,
                            operatorLocation,
                            operatorText,
                            location,
                            left,
                            boundRight,
                            leftLocation,
                            rightLocation,
                            coalesceTargetType,
                            preLeftEffectsNarrowing: nil
                        )
                    } else if syntax is RelationalPatternSyntax relSyntax {
                        ApplySubExpressionNarrowingEffects(relSyntax, boundLeft)
                        boundRight = Diagnostics.ReplaceDiagnosticsIn(
                            relSyntax.Expression.Location,
                            () -> BindExpression(relSyntax.Expression)
                        )
                        var rebuiltLeft = left
                        let rebuiltFallback = TryBindBinaryWithUserAndClrFallback(
                            operatorKind,
                            &rebuiltLeft,
                            &boundRight,
                            leftLocation,
                            rightLocation,
                            out ambiguous
                        )
                        ApplySubExpressionNarrowingEffects(relSyntax.Expression, boundRight)
                        if rebuiltFallback != nil {
                            return rebuiltFallback
                        }
                        return BindBinaryOperation(
                            syntax,
                            operatorKind,
                            operatorLocation,
                            operatorText,
                            location,
                            left,
                            boundRight,
                            leftLocation,
                            rightLocation,
                            coalesceTargetType,
                            preLeftEffectsNarrowing: nil
                        )
                    }
                }
                return fallback
            }
            if ambiguous {
                Diagnostics.ReportAmbiguousOverload(operatorLocation, operatorText, candidateCount: 2)
                return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
            }
            // Issue #1480: a `??` whose operands share no natural common type and
            // has no contextual target is deferred (rather than reported as
            // GS0129) when it is a bare call/constructor argument awaiting its
            // parameter type — the argument-binding loop set
            // DeferTargetlessConditional. The retained syntax is re-bound with
            // the parameter type as its target by FinalizeBranchyArgument.
            if deferTargetlessCoalesce {
                Diagnostics.TruncateTo(coalesceDiagMark)
                return BoundErrorExpression.ForDeferredBranchy(syntax, []BoundExpression{boundLeft, boundRight})
            }
            // Issue #2188: reference equality (`==` / `!=`) between two reference
            // types the built-in table's homogeneous arms did not cover — e.g. a
            // nullable reference (`object?`, `string?`, `T?`), a base/interface
            // reference, or a reference-constrained type parameter (`[T class …]`)
            // against another reference. Both operands compare by reference
            // identity, exactly as `object == object` does. This is tried LAST —
            // after built-in, user-defined, and CLR `op_*` resolution — so a
            // user-declared `operator ==` on a reference type always takes
            // precedence. Value-type operands (whose `T?` erases to
            // `Nullable<T>`) are excluded, so an unconstrained or
            // `struct`-constrained `T?` still reports GS0129.
            if (operatorKind == SyntaxKind.EqualsEqualsToken || operatorKind == SyntaxKind.BangEqualsToken) &&
                BoundBinaryOperator.IsReferenceEqualityOperand(boundLeft.Type) &&
                BoundBinaryOperator.IsReferenceEqualityOperand(boundRight.Type) {
                let referenceOperator = BoundBinaryOperator.MakeReferenceEquality(
                    operatorKind,
                    boundLeft.Type,
                    boundRight.Type
                )
                return BoundBinaryExpression(nil, boundLeft, referenceOperator, boundRight, binderCtx.IsCheckedContext)
            }
            if boundLeft is not BoundErrorExpression && boundRight is not BoundErrorExpression {
                Diagnostics.ReportUndefinedBinaryOperator(
                    operatorLocation,
                    operatorText,
                    boundLeft.Type,
                    boundRight.Type
                )
            }
            return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
        }
        // Issue #1239 / C# §12.15: when `??` computes a best common type that
        // differs from the right operand's type (a reference upcast / interface
        // implementation or a numeric widening), insert the implicit conversion
        // on the right operand so both branches of the coalesce leave a value of
        // the operator's result type. The left operand's non-null value is
        // converted to the result type by the emitter / evaluator when the
        // result widened the left's underlying numeric type (e.g.
        // `int32? ?? int64` → `int64`); reference upcasts need no IL conversion
        // because they are representation-preserving.
        if boundOperator.Kind == BoundBinaryOperatorKind.NullCoalesce &&
            ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(
                boundLeft,
                boundOperator.Type
            ) {
            let leftTarget = if boundLeft.Type.IsStatedNullable && !boundOperator.Type.IsStatedNullable {
                cast[TypeSymbol](NullableTypeSymbol.Get(boundOperator.Type))
            } else {
                boundOperator.Type
            }
            boundLeft = conversions.BindConversion(leftLocation, boundLeft, leftTarget)
        }
        if boundOperator.Kind == BoundBinaryOperatorKind.NullCoalesce &&
            (boundRight is BoundMethodGroupExpression || boundRight is BoundClrMethodGroupExpression) {
            // Issue #4065: even when the natural method-group type is already
            // identical to the coalesce result, the left delegate operand is
            // the contextual target that makes the right group a value.
            boundRight = conversions.BindConversion(rightLocation, boundRight, boundOperator.Type)
        } else if boundOperator.Kind == BoundBinaryOperatorKind.NullCoalesce &&
            boundRight.Type != boundOperator.Type &&
            boundRight.Type != TypeSymbol.Never {
            boundRight = conversions.BindConversion(rightLocation, boundRight, boundOperator.Type)
        }
        if boundOperator.Kind == BoundBinaryOperatorKind.NullCoalesce {
            if boundLeft is BoundErrorExpression || boundRight is BoundErrorExpression {
                return BoundErrorExpression.WithFailedOperands(boundLeft, boundRight)
            }
            if boundLeft.Type == TypeSymbol.Null && boundOperator.Type.IsValueTypeNullable {
                boundLeft = conversions.BindConversion(leftLocation, boundLeft, boundOperator.Type)
            } else if NeedsBoundCoalesceLeftConversion(boundLeft.Type, boundOperator.Type) {
                return BindCoalesceWithConvertedLeft(boundLeft, boundRight, boundOperator.Type, leftLocation)
            }
        }
        // Issue #3317 / ADR-0159: with sound empty-instance zero values, a nil
        // comparison whose non-nil operand's STATIC type is a bare (non-`?`)
        // magic collection type — `map[K, V]`, `[]T`, `[N]T`, or `chan T`
        // (which GS0520 forces to be explicitly initialized) — is statically
        // constant: `== nil` is always false, `!= nil` always true. Warn
        // (GS0523) so dead checks (typically Go porting artifacts) surface;
        // `?`-typed slots and interop values surfaced as `T?` are the
        // comparison's real use case and never match the bare-type test.
        // v1 scope decisions (documented in docs/diagnostics.md):
        //   * static-type-based only, keyed on the DECLARED type — an operand
        //     smart-cast from `T?` to `T` (a narrowed read) does not warn, so
        //     the redundant-re-check nuance is left as a future refinement;
        //   * `sequence[T]` is excluded — its nil comparison predates ADR-0159
        //     (#796) and bare sequence values commonly cross interop
        //     boundaries;
        //   * the ADR-0159 explicit `= default` honesty clause can
        //     reintroduce nil into a bare slot (issue #3319 closed the
        //     other former corner — a bare struct-typed local's own
        //     magic-collection fields); warning severity (suppressible via
        //     /nowarn:GS0523) is the accepted trade for that corner.
        if (boundOperator.Kind is BoundBinaryOperatorKind.Equals or BoundBinaryOperatorKind.NotEquals) {
            let nilCompareOperand BoundExpression? = if boundRight.Type == TypeSymbol.Null &&
                boundLeft.Type != TypeSymbol.Null {
                boundLeft
            } else {
                (
                    if boundLeft.Type == TypeSymbol.Null && boundRight.Type != TypeSymbol.Null {
                        boundRight
                    } else {
                        default(BoundExpression?)
                    }
                )
            }
            if nilCompareOperand != nil && IsBareMagicCollectionNilCompareOperand(nilCompareOperand) {
                Diagnostics.ReportNilComparisonAlwaysConstant(
                    location,
                    nilCompareOperand.Type,
                    if boundOperator.Kind == BoundBinaryOperatorKind.Equals { "false" } else { "true" }
                )
            }
        }
        // Issue #3217: canonicalize a `nil` literal on the LEFT of `==` / `!=`
        // (`nil != x`) to the nil-on-right form (`x != nil`). The operator
        // table's null-compare arm binds both orders symmetrically, but the
        // entire downstream nil-comparison machinery — the lifted-slot
        // planner's Form 2 (`Nullable<T> op nil`), EmitLiftedNullableBinary,
        // and the user-enum / type-parameter nil arms — matches only the
        // nil-on-right shape, so a Null-typed LEFT operand fell through to
        // the emitter's generic `ceq` tail and produced unverifiable IL
        // (InvalidProgramException at runtime). Swapping is semantics-
        // preserving: equality is symmetric and the `nil` literal is a pure
        // constant, so the reordering of operand evaluation is unobservable.
        if (
            boundOperator.Kind == BoundBinaryOperatorKind.Equals ||
                boundOperator.Kind == BoundBinaryOperatorKind.NotEquals
        ) &&
            boundLeft.Type == TypeSymbol.Null &&
            boundRight.Type != TypeSymbol.Null {
            let mirrored BoundBinaryOperator? = BoundBinaryOperator.Bind(operatorKind, boundRight.Type, boundLeft.Type)
            if mirrored != nil {
                boundLeft, boundRight = boundRight, boundLeft
                boundOperator = mirrored
            }
        }
        // Issue #1881: Sum/Difference/Product bound inside a `checked`
        // context trap on overflow; every other operator kind ignores the
        // flag (comparisons, bitwise ops, etc. never overflow-check).
        return BoundBinaryExpression(nil, boundLeft, boundOperator, boundRight, binderCtx.IsCheckedContext)
    }

    private func CannotBeNilCoalesceLeft(type TypeSymbol) bool -> type is TupleTypeSymbol ||
        Binder.IsNonNullableValueTypeForConstraint(type)

    private func NeedsBoundCoalesceLeftConversion(left TypeSymbol, result TypeSymbol) bool {
        if left == TypeSymbol.Null ||
            left == TypeSymbol.Error ||
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(left, result) {
            return false
        }
        let present = left.UnwrapAnyNullability()
        let resultCore = result.UnwrapAnyNullability()
        if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(present, resultCore) {
            return false
        }
        if present is not TypeParameterSymbol && Conversion.ProvesNominalReference(present, resultCore) {
            return false
        }
        // The Nullable<T> IL path already handles boxing and primitive numeric widening.
        return !(
            NullableLifting.IsValueTypeNullable(left) &&
                (
                    BindingAuxHandleQueries.IsBoxingBase(result) ||
                        (IsNumericPrimitiveType(present) && IsNumericPrimitiveType(resultCore))
                )
        )
    }

    private func BindCoalesceWithConvertedLeft(
        left BoundExpression,
        right BoundExpression,
        result TypeSymbol,
        location TextLocation
    ) BoundExpression {
        let test = BoundBinaryOperator.Bind(SyntaxKind.BangEqualsToken, left.Type, TypeSymbol.Null)
        if test == nil {
            Diagnostics.ReportUndefinedBinaryOperator(location, "??", left.Type, right.Type)
            return BoundErrorExpression.WithFailedOperands(left, right)
        }
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        let saved = DeclareRangeTemp("coalesce", left.Type, left, statements)
        let read = BoundVariableExpression(nil, saved)
        let condition = BoundBinaryExpression(nil, read, test, BoundLiteralExpression(nil, nil, TypeSymbol.Null))
        let unwrap = BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, left.Type)
        let present = if unwrap != nil { cast[BoundExpression](BoundUnaryExpression(nil, unwrap, read)) } else { read }
        // Conversion belongs to the present branch, even when it returns nil.
        let converted = conversions.BindConversion(location, present, result, trackNarrowing: false)
        if converted is BoundErrorExpression {
            return BoundErrorExpression.WithFailedOperands(left, right)
        }
        let branch = BoundConditionalExpression(nil, condition, converted, right, result)
        return BoundBlockExpression(nil, statements.ToImmutable(), branch)
    }

    /// Issue #2388: when a Stream C/D binary operator resolves against a
    /// value-type operand that is (or should be) wrapped in a nullable
    /// `Nullable<T>` — either operand is already
    /// (cref:NullableTypeSymbol), or the OTHER operand is — lifts both
    /// operands up to a matching `Nullable<T>` (mixed-mode: the
    /// bare non-nullable side is wrapped) and computes the operator's lifted
    /// result type. Returns `false` when no lifting applies
    /// (plain non-nullable call site, unchanged behavior).
    /// @param opKind The operator token.
    /// @param left The bound left operand; replaced with its `Nullable<T>`-converted form when lifting
    /// applies.
    /// @param right The bound right operand; replaced with its `Nullable<T>`-converted form when lifting
    /// applies.
    /// @param leftLocation The left operand's source location (for the wrapping conversion).
    /// @param rightLocation The right operand's source location (for the wrapping conversion).
    /// @param leftParameterType The resolved operator's left parameter type.
    /// @param rightParameterType The resolved operator's right parameter type.
    /// @param naturalResultType The operator's own (non-lifted) result type.
    /// @param hasByRefSignature Whether any parameter or the return is passed by reference.
    /// @param liftedResultType The lifted result type: `bool` for comparisons,
    /// `Nullable<naturalResultType>` otherwise.
    /// @returns `true` when lifting applies and
    /// [`left`](paramref)/[`right`](paramref)/[`liftedResultType`](paramref) were updated.
    private func TryLiftNullableClrOperatorOperands(
        opKind SyntaxKind,
        ref left BoundExpression,
        ref right BoundExpression,
        leftLocation TextLocation,
        rightLocation TextLocation,
        leftParameterType TypeSymbol,
        rightParameterType TypeSymbol,
        naturalResultType TypeSymbol,
        hasByRefSignature bool,
        out liftedResultType TypeSymbol?
    ) bool {
        liftedResultType = nil
        // Issue #2399: use the canonical effective-storage predicate rather
        // than treating every Nullable<StructSymbol> as System.Nullable<T>.
        // StructSymbol also represents classes, whose `T?` is only a nullable
        // reference annotation; routing one through the lifted value-type
        // spill/HasValue pipeline produces invalid metadata/IL. The canonical
        // predicate includes CLR value types, same-compilation value structs,
        // and struct-constrained type parameters while excluding classes.
        let leftIsNullableValueType = left.Type.IsValueTypeNullable
        let rightIsNullableValueType = right.Type.IsValueTypeNullable
        if !leftIsNullableValueType && !rightIsNullableValueType {
            return false
        }
        // CLR lifting is defined only for by-value, non-nullable value-type
        // parameters. Comparisons must return bool; other operators must
        // return a by-value, non-nullable value type so their result can lift.
        if hasByRefSignature ||
            !IsNonNullableValueTypeOperatorSlot(leftParameterType) ||
            !IsNonNullableValueTypeOperatorSlot(rightParameterType) ||
            (
                if IsClrOperatorLiftedToBool(opKind) {
                    naturalResultType != TypeSymbol.Bool
                } else {
                    !IsNonNullableValueTypeOperatorSlot(naturalResultType)
                }
            ) {
            return false
        }
        // Issue #3518: lift to the resolved signature, not each operand's
        // original type; overload resolution may have selected numeric widening.
        let leftLiftedType = NullableTypeSymbol.Get(leftParameterType)
        let rightLiftedType = NullableTypeSymbol.Get(rightParameterType)
        left = conversions.BindConversion(leftLocation, left, leftLiftedType)
        right = conversions.BindConversion(rightLocation, right, rightLiftedType)
        liftedResultType = if IsClrOperatorLiftedToBool(opKind) {
            cast[TypeSymbol](TypeSymbol.Bool)
        } else {
            cast[TypeSymbol](NullableTypeSymbol.Get(naturalResultType))
        }
        return true
    }

    /// Issue #2834 / ADR-0035: resolves a user-defined compound-assignment
    /// operator (`func (b Bag) operator +=(n int32)` or the equivalent
    /// in-body `public func operator +=(n int32)`) for
    /// `target op= value` and produces the direct instance call
    /// `target.op_XxxAssignment(value)`.
    /// @remarks Unlike a binary operator, a compound-assignment operator is an
    /// INSTANCE, `void`-returning method that mutates the
    /// receiver in place — the same shape C# 14 uses, so the two languages
    /// consume each other's declarations. It is therefore never rewritten to
    /// `target = target op value`; the resolved call IS the assignment.
    ///
    /// Resolution is attempted BEFORE the built-in / binary-operator path so a
    /// type that declares both `operator +` and `operator +=` gets
    /// the in-place form for `+=`, matching C#. When the type declares no
    /// compound operator this returns `null` and the caller
    /// falls back to the ordinary `lhs = lhs op rhs` rewrite.
    /// @param compoundOperatorKind The compound-assignment token kind (`+=`, …).
    /// @param target The bound left-hand operand (the mutated receiver).
    /// @param value The bound right-hand operand.
    /// @param valueLocation The source location of the right-hand operand.
    /// @param isIncrementDecrement `true` for `++`/`--`, which a property target writes back through its setter.
    /// @returns The bound in-place operator call, or `null` when none applies.
    private func TryBindUserCompoundAssignmentOperator(
        compoundOperatorKind SyntaxKind,
        target BoundExpression,
        value BoundExpression?,
        valueLocation TextLocation,
        isIncrementDecrement bool = false
    ) BoundExpression? {
        let operatorName string? = OperatorNames.TryGetCompoundAssignmentName(compoundOperatorKind)
        if operatorName == nil || target?.Type == nil || value == nil {
            return nil
        }
        // A `T?` receiver never gets the in-place operator: mutating through a
        // possibly-nil reference is exactly what `!!` exists to make explicit.
        if target.Type is not StructSymbol targetStruct {
            return nil
        }
        if !TypeMemberModel.TryGetMethodIncludingInherited(targetStruct, operatorName, out var op) ||
            op == nil ||
            op.IsStatic {
            return nil
        }
        // Issue #7364: a by-value property of a struct type is not storage. Without
        // this, the operator changes a copy and the assignment is lost. As in C#,
        // the caller then uses the binary operator and the setter, or reports.
        if !targetStruct.IsClass && !isIncrementDecrement && IsByValuePropertyValue(target) {
            return nil
        }
        // A receiver-clause declaration (`func (b Bag) operator +=(n int32)`)
        // carries its receiver in Parameters[0]; the in-body form does not.
        let parameterOffset = if op.ExplicitReceiverParameter == nil { 0 } else { 1 }
        if op.Parameters.Length != parameterOffset + 1 {
            return nil
        }
        let parameterType = targetStruct.SubstituteMemberType(op.Parameters[parameterOffset].Type) ??
            op.Parameters[parameterOffset].Type
        if !Conversion.Classify(value.Type, parameterType).Exists {
            return nil
        }
        let convertedValue = conversions.BindConversion(valueLocation, value, parameterType)
        return BoundUserInstanceCallExpression(nil, target, op, ImmutableArray.Create(convertedValue), TypeSymbol.Void)
    }

    /// Tells whether [`target`](paramref) is the value that a property getter returns, and not storage.
    private func IsByValuePropertyValue(target BoundExpression) bool -> switch target {
        case narrowed is BoundUnaryExpression{IsNarrowingUnwrap: true}: IsByValuePropertyValue(narrowed.Operand)
        case property is BoundPropertyAccessExpression: property.Property.ReturnRefKind == RefKind.None
        case BoundClrPropertyAccessExpression{Member: PropertyInfo member}: !member.PropertyType.IsByRef
        case BoundVariableExpression{Variable: ImplicitPropertyVariableSymbol implicit}:
        implicit.Property.ReturnRefKind == RefKind.None
        case BoundVariableExpression{Variable: ImplicitStaticPropertyVariableSymbol shared}:
        shared.Property.ReturnRefKind == RefKind.None
        default: false
    }

    /// Issue #1554: shared fallback that resolves a binary operator via the
    /// user-defined operator path (Stream D) and then the CLR `op_*` path
    /// (Stream C), in that order, for both the plain binary expression
    /// (`lhs op rhs`) and the compound-assignment (`lhs op= rhs`)
    /// paths. It is invoked only after the built-in numeric operator has failed
    /// to bind, so that a compound assignment falls back to exactly the same
    /// user/BCL operator resolution that the equivalent binary expression uses.
    /// @param opKind The base binary operator token kind.
    /// @param left The bound left operand (adapted by the built-in attempt).
    /// @param right The bound right operand (adapted by the built-in attempt).
    /// @param leftLocation The source location of the left operand.
    /// @param rightLocation The source location of the right operand.
    /// @param ambiguous Set to `true` when CLR operator resolution found multiple equally-applicable
    /// candidates.
    /// @returns The bound user/CLR operator call, or `null` when neither resolves.
    private func TryBindBinaryWithUserAndClrFallback(
        opKind SyntaxKind,
        ref left BoundExpression,
        ref right BoundExpression,
        leftLocation TextLocation,
        rightLocation TextLocation,
        out ambiguous bool
    ) BoundExpression? {
        ambiguous = false
        // Stream D: try user-defined `func (a T) operator <op>(b U) R` on
        // either operand's user type. Issue #2377: the operator is a static,
        // SpecialName `op_*` method on the struct/class (StaticMethods),
        // NOT an instance method — the receiver clause is preserved only as
        // the operator's first formal parameter (Parameters[0], so binary ops
        // have Parameters.Length == 2 regardless of which operand declared
        // the operator).
        //
        // Issue #2388: the lookup unwraps a `Nullable<T>` operand to `T` so a
        // custom-equality struct's operator is found even when compared as
        // `T? == T?` — without the unwrap, `left.Type is StructSymbol` never
        // matches a `NullableTypeSymbol` and the comparison fell straight
        // through to an "operator undefined" diagnostic (GS0129).
        let userOpName string? = OperatorNames.TryGetBinaryName(opKind)
        if userOpName != nil {
            let leftStructType StructSymbol? = if left.Type.TryGetStatedNullableUnderlying(
                out var leftNullableForStruct
            ) {
                leftNullableForStruct as StructSymbol
            } else {
                left.Type as StructSymbol
            }
            let rightStructType StructSymbol? = if right.Type.TryGetStatedNullableUnderlying(
                out var rightNullableForStruct
            ) {
                rightNullableForStruct as StructSymbol
            } else {
                right.Type as StructSymbol
            }
            var userOp FunctionSymbol? = nil
            var userOpOwner StructSymbol? = nil
            if leftStructType != nil &&
                TypeMemberModel.TryGetStaticMethodIncludingInherited(
                    leftStructType,
                    userOpName,
                    out var leftOp,
                    out var leftOwner
                ) {
                userOp = leftOp
                userOpOwner = leftOwner
            } else if rightStructType != nil &&
                TypeMemberModel.TryGetStaticMethodIncludingInherited(
                    rightStructType,
                    userOpName,
                    out var rightOp,
                    out var rightOwner
                ) {
                userOp = rightOp
                userOpOwner = rightOwner
            } else if left.Type != nil && $scope.TryLookupExtensionFunction(left.Type, userOpName, out var leftExt) {
                userOp = leftExt
            } else if right.Type != nil && $scope.TryLookupExtensionFunction(right.Type, userOpName, out var rightExt) {
                userOp = rightExt
            }
            if userOp != nil && userOp.Parameters.Length == 2 {
                // Issue #2400: StaticMethods on a constructed generic struct
                // intentionally expose the definition's FunctionSymbol. Close
                // its parameter/result types in the declaring construction so
                // overload applicability and the bound call use Box[int32],
                // not the open Box[T] signature.
                let leftParameterType = userOpOwner?.SubstituteMemberType(userOp.Parameters[0].Type) ??
                    userOp.Parameters[0].Type
                let rightParameterType = userOpOwner?.SubstituteMemberType(userOp.Parameters[1].Type) ??
                    userOp.Parameters[1].Type
                let resultType = userOpOwner?.SubstituteMemberType(userOp.Type) ?? userOp.Type
                let hasByRefSignature = userOp.Parameters.Any((p ParameterSymbol) -> p.RefKind != RefKind.None) ||
                    userOp.ReturnRefKind != RefKind.None
                if CanApplyLiftedUserOperator(left.Type, leftParameterType) &&
                    CanApplyLiftedUserOperator(right.Type, rightParameterType) &&
                    TryLiftNullableClrOperatorOperands(
                        opKind,
                        &left,
                        &right,
                        leftLocation,
                        rightLocation,
                        leftParameterType,
                        rightParameterType,
                        resultType,
                        hasByRefSignature,
                        out var liftedResultType
                    ) {
                    return BoundClrBinaryOperatorExpression(
                        nil,
                        opKind,
                        left,
                        right,
                        userOp,
                        userOpOwner,
                        Invariant.Required(
                            liftedResultType,
                            "a lifted operator has a result type",
                            expression: "liftedResultType"
                        )
                    )
                }
                if hasByRefSignature {
                    return nil
                }
                let convertedLeft = conversions.BindConversion(leftLocation, left, leftParameterType)
                let convertedRight = conversions.BindConversion(rightLocation, right, rightParameterType)
                left = convertedLeft
                right = convertedRight
                return BoundCallExpression(
                    nil,
                    userOp,
                    ImmutableArray.Create(convertedLeft, convertedRight),
                    resultType
                ){
                    StaticGenericOwnerType = if userOpOwner != nil &&
                        (
                            !userOpOwner.TypeArguments.IsDefaultOrEmpty ||
                                !(userOpOwner.Definition ?? userOpOwner).TypeParameters.IsDefaultOrEmpty
                        ) {
                        userOpOwner
                    } else {
                        default(StructSymbol?)
                    }
                }
            }
        }
        // Stream C: fall back to a public-static `op_*` method on either
        // operand's CLR type (TimeSpan + TimeSpan, BigInteger * int, ...).
        if (
            CallBindingHandleQueries.HasConcreteClrBacking(left.Type) ||
                CallBindingHandleQueries.HasConcreteClrBacking(right.Type)
        ) &&
            ClrOperatorResolution.TryResolveBinary(
                opKind,
                left.Type,
                right.Type,
                out var clrMethod,
                out ambiguous,
                $scope.References
            ) {
            let clrParameters = clrMethod.GetParameters()
            let leftParameterType = ClrNullability.GetParameterTypeSymbol(clrParameters[0])
            let rightParameterType = ClrNullability.GetParameterTypeSymbol(clrParameters[1])
            let hasByRefSignature = clrParameters.Any((p ParameterInfo) -> p.ParameterType.IsByRef) ||
                clrMethod.ReturnType.IsByRef
            // Issue #2388: `ClrOperatorResolution` matches on
            // `TypeSymbol.ClrType`, which for a `NullableTypeSymbol` wrapping
            // a value type is already the UNDERLYING CLR type (see
            // `NullableTypeSymbol`'s constructor) — so this lookup "succeeds"
            // for `DateTime? == DateTime?` too, resolving
            // `DateTime.op_Equality(DateTime, DateTime)` even though the
            // bound operands remain `Nullable<DateTime>`-typed. Emitting
            // `EmitExpression(left); EmitExpression(right); call` then left a
            // `Nullable<T>` on the stack where the callee expects a bare `T`
            // — exactly the ilverify `StackUnexpected` this issue reports.
            // Detect that shape here and lift both operands (mixed-mode: wrap
            // a bare non-nullable side) so the emitter's lifted-binary slot
            // machinery (`LiftedBinarySlots` / `EmitLiftedNullableClrBinary`)
            // spills, HasValue-branches, and unwraps before calling the
            // resolved method — mirroring exactly how the built-in operator
            // table already lifts `int32? + int32?` et al.
            if TryLiftNullableClrOperatorOperands(
                opKind,
                &left,
                &right,
                leftLocation,
                rightLocation,
                leftParameterType,
                rightParameterType,
                ClrNullability.GetReturnTypeSymbol(clrMethod),
                hasByRefSignature,
                out var liftedClrResultType
            ) {
                return BoundClrBinaryOperatorExpression(
                    nil,
                    opKind,
                    left,
                    right,
                    clrMethod,
                    Invariant.Required(
                        liftedClrResultType,
                        "a lifted CLR operator has a result type",
                        expression: "liftedClrResultType"
                    )
                )
            }
            if hasByRefSignature {
                return nil
            }
            // Issue #3518: resolution considers every implicit conversion, so
            // materialize each one before emitting the resolved method call.
            // Keep CLR-compatible nil/reference-nullability shapes unchanged;
            // their language conversions intentionally are not implicit.
            var convertedLeft = left
            var convertedRight = right
            if !TryApplyClrOperatorOperandConversion(left, leftParameterType, leftLocation, out convertedLeft) ||
                !TryApplyClrOperatorOperandConversion(right, rightParameterType, rightLocation, out convertedRight) {
                return nil
            }
            left = convertedLeft
            right = convertedRight
            return BoundClrBinaryOperatorExpression(
                nil,
                opKind,
                left,
                right,
                clrMethod,
                ClrNullability.GetReturnTypeSymbol(clrMethod)
            )
        }
        return nil
    }

    private func TryApplyClrOperatorOperandConversion(
        operand BoundExpression,
        parameterType TypeSymbol,
        location TextLocation,
        out converted BoundExpression
    ) bool {
        converted = operand
        if parameterType is ByRefTypeSymbol {
            return false
        }
        if Conversion.Classify(operand.Type, parameterType).IsImplicit {
            converted = conversions.BindConversion(location, operand, parameterType)
            return !(converted is BoundErrorExpression)
        }
        let sourceIsValueNullable = operand.Type.IsValueTypeNullable
        let targetIsValueNullable = parameterType.IsValueTypeNullable
        if (!sourceIsValueNullable || targetIsValueNullable) &&
            ConversionClassifier.HasUserDefinedImplicitConversionForTypes(operand.Type, parameterType) {
            converted = conversions.BindConversion(location, operand, parameterType)
            return !(converted is BoundErrorExpression)
        }
        return (operand.Type == TypeSymbol.Null && Conversion.IsReferenceLikeTarget(parameterType)) ||
            TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(operand.Type, parameterType)
    }

    /// Issue #1480: attempts to bind a target-typed null-coalescing operator.
    /// Succeeds when a non-null contextual [`target`](paramref) is supplied
    /// and BOTH operands implicitly convert to it — the left operand's non-null
    /// underlying type and the right operand's type. This covers the C# §12.15
    /// target-typed case where the two operands share no natural common type but
    /// the result is consumed at a type both convert to (e.g. sibling classes
    /// each implementing a common interface). A `never` (throw) right
    /// operand is left to the normal `x ?? throw` path.
    /// @param boundLeft The bound left operand.
    /// @param boundRight The bound right operand.
    /// @param target The contextual target type, or `null`.
    /// @param op The synthesized NullCoalesce operator on success.
    /// @returns `true` when a target-typed operator was built.
    private func TryBindTargetTypedNullCoalesce(
        boundLeft BoundExpression,
        boundRight BoundExpression,
        target TypeSymbol?,
        out op BoundBinaryOperator?
    ) bool {
        op = nil
        if target == nil ||
            target == TypeSymbol.Error ||
            target == TypeSymbol.Void ||
            boundLeft.Type == TypeSymbol.Error ||
            boundRight.Type == TypeSymbol.Error ||
            boundRight.Type == TypeSymbol.Never {
            return false
        }
        let leftUnderlying TypeSymbol = boundLeft.Type.UnwrapAnyNullability()
        if leftUnderlying == TypeSymbol.Null {
            return false
        }
        let leftOk = BoundBinaryOperator.HasImplicitCoalesceConversion(leftUnderlying, target, boundLeft) ||
            ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(boundLeft, target)
        let rightOk = BoundBinaryOperator.HasImplicitCoalesceConversion(boundRight.Type, target, boundRight) ||
            ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(boundRight, target)
        if leftOk && rightOk {
            op = BoundBinaryOperator.MakeNullCoalesce(boundLeft.Type, boundRight.Type, target)
            return true
        }
        return false
    }

    /// Issue #1246: shared operand adaptation for binding a binary operator.
    /// Attempts an exact per-type bind first, then — when that fails — applies
    /// the same adaptations `BindBinaryExpression` performs, including
    /// delegate target typing (#3792), constant-integer-literal adaptation
    /// (#1144), directional implicit integer widening (#1150), the value-type
    /// and heterogeneous nullable mixed-mode lifts, and lifted (nullable)
    /// numeric widening (#1236).
    /// Any inserted conversions mutate [`boundLeft`](paramref) /
    /// [`boundRight`](paramref) in place. This is factored out so compound
    /// assignment (`a op= b`) widens its right operand exactly like the
    /// equivalent binary expression `a op b`. Returns the bound operator,
    /// or `null` when no numeric adaptation makes the operator
    /// bind (the caller then reports GS0129 or tries user/CLR operator
    /// fallbacks).
    private func BindBinaryOperatorWithNumericAdaptation(
        operatorKind SyntaxKind,
        ref boundLeft BoundExpression,
        ref boundRight BoundExpression,
        leftLocation TextLocation,
        rightLocation TextLocation
    ) BoundBinaryOperator? {
        var boundOperator BoundBinaryOperator? = BoundBinaryOperator.Bind(
            operatorKind,
            boundLeft.Type,
            boundRight.Type,
            boundLeft,
            boundRight
        )
        if boundOperator == nil &&
            TryBindDelegateCombinationOperator(
                operatorKind,
                &boundLeft,
                &boundRight,
                leftLocation,
                rightLocation,
                out var delegateOperator
            ) {
            return delegateOperator
        }
        // Issue #3463: C# defines string concatenation with char operands in
        // either order. Keep char-to-string adaptation local to `+` rather
        // than introducing a general implicit char -> string conversion.
        //
        // Issue #4324 / ADR-0186 §6: the string side may be `string!` as well
        // as `string`/`string?`. Testing only the `?` wrapper made
        // `obliviousString + 'c'` (and `s += 'c'` on a `string!` local)
        // report GS0129 while `obliviousString + "x"` bound — the char arm
        // was the one concatenation path that never learned about `T!`.
        if boundOperator == nil && operatorKind == SyntaxKind.PlusToken {
            if GetReferenceNullabilityUnderlying(boundLeft.Type) == TypeSymbol.String &&
                boundRight.Type == TypeSymbol.Char {
                boundRight = ConvertStringConcatCharOperand(boundRight, rightLocation)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            } else if boundLeft.Type == TypeSymbol.Char &&
                GetReferenceNullabilityUnderlying(boundRight.Type) == TypeSymbol.String {
                boundLeft = ConvertStringConcatCharOperand(boundLeft, leftLocation)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            }
        }
        if (
            operatorKind == SyntaxKind.ShiftLeftToken ||
                operatorKind == SyntaxKind.ShiftRightToken ||
                operatorKind == SyntaxKind.UnsignedShiftRightToken
        ) &&
            (
                GetNullableUnderlying(boundLeft.Type) == TypeSymbol.Char ||
                    GetNullableUnderlying(boundRight.Type) == TypeSymbol.Char
            ) {
            if GetNullableUnderlying(boundLeft.Type) == TypeSymbol.Char {
                let promotedLeftType = if boundLeft.Type.IsStatedNullable {
                    cast[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.Int32))
                } else {
                    TypeSymbol.Int32
                }
                boundLeft = conversions.BindConversion(leftLocation, boundLeft, promotedLeftType)
            }
            if GetNullableUnderlying(boundRight.Type) == TypeSymbol.Char {
                let promotedRightType = if boundRight.Type.IsStatedNullable {
                    cast[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.Int32))
                } else {
                    TypeSymbol.Int32
                }
                boundRight = conversions.BindConversion(rightLocation, boundRight, promotedRightType)
            }
            boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
        }
        // Issue #2616 / ECMA-334 §14.2.6.2: char is promoted by the standard
        // binary numeric-promotion rules, not closed under char arithmetic.
        // Insert real numeric conversions before binding so all downstream
        // consumers observe the promoted operand types.
        if (boundOperator == nil || IsPromotedCharOperator(operatorKind)) &&
            TryGetPromotedCharBinaryType(operatorKind, boundLeft.Type, boundRight.Type, out var promotedBinaryType) {
            let promotedOperator BoundBinaryOperator? = BoundBinaryOperator.Bind(
                operatorKind,
                Invariant.Required(
                    promotedBinaryType,
                    "a promoted char operator has a type",
                    expression: "promotedBinaryType"
                ),
                Invariant.Required(
                    promotedBinaryType,
                    "a promoted char operator has a type",
                    expression: "promotedBinaryType"
                )
            )
            if promotedOperator != nil {
                let promotedType = Invariant.Required(
                    promotedBinaryType,
                    "a promoted char operator has a type",
                    expression: "promotedBinaryType"
                )
                boundLeft = conversions.BindConversion(leftLocation, boundLeft, promotedType)
                boundRight = conversions.BindConversion(rightLocation, boundRight, promotedType)
                boundOperator = promotedOperator
            }
        }
        // Issue #1923: boxed-constant equality (`answer == 42` where `answer`
        // is typed `object`). The operator table only registers the
        // homogeneous `object == object -> bool` arm, so a non-`object`
        // operand (e.g. an `int32` constant on the other side) previously
        // fell through to GS0129 "operator not defined for 'object' and
        // 'int32'" even though C# boxes the value-type operand and compares
        // by reference identity. When exactly one side is `object` and the
        // OTHER side has an implicit (boxing) conversion to `object`, box it
        // and rebind the homogeneous `object == object` operator.
        if boundOperator == nil &&
            (operatorKind == SyntaxKind.EqualsEqualsToken || operatorKind == SyntaxKind.BangEqualsToken) {
            if boundLeft.Type == TypeSymbol.Object &&
                boundRight.Type != TypeSymbol.Object &&
                Conversion.Classify(boundRight.Type, TypeSymbol.Object).IsImplicit {
                boundRight = conversions.BindConversion(rightLocation, boundRight, TypeSymbol.Object)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            } else if boundRight.Type == TypeSymbol.Object &&
                boundLeft.Type != TypeSymbol.Object &&
                Conversion.Classify(boundLeft.Type, TypeSymbol.Object).IsImplicit {
                boundLeft = conversions.BindConversion(leftLocation, boundLeft, TypeSymbol.Object)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            }
        }
        // Issue #2226: C# §12.12 enum equality against the literal `0`. Per
        // C# §10.2.4, the INTEGER LITERAL `0` (or any constant expression
        // whose compile-time value is zero, e.g. a folded unary `-0`) is the
        // one integer value that implicitly converts to ANY enum type
        // without a cast — servicing the common flags idiom
        // `(mode & X) != 0`, where the `&` of two same-typed flags produces
        // an enum-typed result that must then compare against `0`. Any OTHER
        // integer constant/expression against an enum is still rejected
        // (GS0129), matching C#: this does not extend to `enum == 1` or
        // `enum == someIntVariable`.
        if boundOperator == nil &&
            (operatorKind == SyntaxKind.EqualsEqualsToken || operatorKind == SyntaxKind.BangEqualsToken) {
            if EnumOperatorTable.IsEnumType(boundLeft.Type) &&
                !EnumOperatorTable.IsEnumType(boundRight.Type) &&
                TryGetConstantIntegerValue(boundRight, out var rightZero) &&
                rightZero.IsZero &&
                TryAdaptIntegerLiteral(
                    rightZero,
                    EnumOperatorTable.GetUnderlyingType(boundLeft.Type),
                    out var rightZeroValue
                ) {
                boundRight = BoundLiteralExpression.Adapt(boundRight.Syntax, rightZeroValue, boundLeft.Type, boundRight)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            } else if EnumOperatorTable.IsEnumType(boundRight.Type) &&
                !EnumOperatorTable.IsEnumType(boundLeft.Type) &&
                TryGetConstantIntegerValue(boundLeft, out var leftZero) &&
                leftZero.IsZero &&
                TryAdaptIntegerLiteral(
                    leftZero,
                    EnumOperatorTable.GetUnderlyingType(boundRight.Type),
                    out var leftZeroValue
                ) {
                boundLeft = BoundLiteralExpression.Adapt(boundLeft.Syntax, leftZeroValue, boundRight.Type, boundLeft)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            }
        }
        // Issues #1144 / #5415: adapt an integer literal to the other operand's
        // integer type when its value is representable (ADR-0129).
        // The other operand can also be a literal. Out-of-range values remain unadapted.
        // Integer-valued enum members must retain their enum static types.
        if boundOperator == nil && IsIntegerType(boundLeft.Type) && IsIntegerType(boundRight.Type) {
            if boundLeft is BoundLiteralExpression leftLit &&
                IsIntegerLiteralValue(leftLit.Value) &&
                TryAdaptIntegerLiteral(leftLit.Value, boundRight.Type, out var adaptedLeftValue) {
                boundLeft = BoundLiteralExpression.Adapt(boundLeft.Syntax, adaptedLeftValue, leftLit)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            } else if boundRight is BoundLiteralExpression rightLit &&
                IsIntegerLiteralValue(rightLit.Value) &&
                TryAdaptIntegerLiteral(rightLit.Value, boundLeft.Type, out var adaptedRightValue) {
                boundRight = BoundLiteralExpression.Adapt(boundRight.Syntax, adaptedRightValue, rightLit)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            }
        }
        // Issue #4350: ordinary numeric widening is not integer-only. C# permits
        // `double += 1`, `float + int`, and the `++` desugaring over a floating
        // target. Widen the operand whose numeric type implicitly converts to
        // the other, then bind the homogeneous operator.
        if boundOperator == nil &&
            IsNumericPrimitiveType(boundLeft.Type) &&
            IsNumericPrimitiveType(boundRight.Type) &&
            (IsFloatingOrDecimalType(boundLeft.Type) || IsFloatingOrDecimalType(boundRight.Type)) &&
            boundLeft.Type != boundRight.Type {
            if Conversion.Classify(boundRight.Type, boundLeft.Type).IsImplicit {
                boundRight = conversions.BindConversion(rightLocation, boundRight, boundLeft.Type)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            } else if Conversion.Classify(boundLeft.Type, boundRight.Type).IsImplicit {
                boundLeft = conversions.BindConversion(leftLocation, boundLeft, boundRight.Type)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            }
        }
        // Issue #1232: shift-count widening. C# allows the shift COUNT (the RHS
        // of `<<` / `>>` / `<<=` / `>>=`) to be any integer that implicitly
        // converts to `int` (sbyte/byte/short/ushort/char), promoting it to
        // int32; the left operand alone determines the result type. G#'s shift
        // operators take an `int32` count, so a narrower-order count previously
        // produced GS0129. When the count's integer type implicitly widens to
        // int32, widen it and re-bind rather than erroring. Counts that do NOT
        // implicitly convert to int32 (uint32/int64/uint64/nint/nuint) still
        // error — matching C#, which also rejects those count types. This must
        // run BEFORE the generic directional widening below, which would
        // otherwise widen the count to the LEFT operand's type and leave the
        // shift unbound.
        if boundOperator == nil &&
            (
                operatorKind == SyntaxKind.ShiftLeftToken ||
                    operatorKind == SyntaxKind.ShiftRightToken ||
                    operatorKind == SyntaxKind.UnsignedShiftRightToken
            ) &&
            IsIntegerType(boundLeft.Type) &&
            (IsIntegerType(boundRight.Type) || boundRight.Type == TypeSymbol.Char) &&
            boundRight.Type != TypeSymbol.Int32 &&
            Conversion.Classify(boundRight.Type, TypeSymbol.Int32).IsImplicit {
            boundRight = conversions.BindConversion(rightLocation, boundRight, TypeSymbol.Int32)
            boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
        }
        // Issue #1150: directional implicit integer widening between two TYPED
        // integer operands. When the initial per-type operator bind failed and
        // NEITHER operand is a constant integer literal, but exactly one
        // operand's integer type implicitly, losslessly widens to the OTHER
        // operand's integer type, widen the narrower operand and re-bind. When
        // NEITHER operand widens to the other the operator stays unbound.
        if boundOperator == nil &&
            !(boundLeft is BoundLiteralExpression) &&
            !(boundRight is BoundLiteralExpression) &&
            IsIntegerType(boundLeft.Type) &&
            IsIntegerType(boundRight.Type) &&
            boundLeft.Type != boundRight.Type {
            if Conversion.Classify(boundLeft.Type, boundRight.Type).IsImplicit {
                boundLeft = conversions.BindConversion(leftLocation, boundLeft, boundRight.Type)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            } else if Conversion.Classify(boundRight.Type, boundLeft.Type).IsImplicit {
                boundRight = conversions.BindConversion(rightLocation, boundRight, boundLeft.Type)
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
            }
        }
        // PR N-4 / §6.1 / C# §7.3.7: mixed-mode lift. When one operand is a
        // value-type Nullable<T> and the other is its underlying T, lift T to T?
        // and re-bind the homogeneous lifted operator.
        if boundOperator == nil {
            if boundLeft.Type.TryGetValueNullableUnderlying(out var leftValueUnderlying) &&
                boundRight.Type == leftValueUnderlying {
                let lifted BoundBinaryOperator? = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundLeft.Type)
                if lifted != nil {
                    boundRight = if boundRight is BoundUnaryExpression{IsNarrowingUnwrap: true} rightUnwrap &&
                        rightUnwrap.Operand.Type == boundLeft.Type {
                        rightUnwrap.Operand
                    } else {
                        conversions.BindConversion(rightLocation, boundRight, boundLeft.Type)
                    }
                    boundOperator = lifted
                }
            } else if boundRight.Type.TryGetValueNullableUnderlying(out var rightValueUnderlying) &&
                boundLeft.Type == rightValueUnderlying {
                let lifted BoundBinaryOperator? = BoundBinaryOperator.Bind(
                    operatorKind,
                    boundRight.Type,
                    boundRight.Type
                )
                if lifted != nil {
                    boundLeft = if boundLeft is BoundUnaryExpression{IsNarrowingUnwrap: true} leftUnwrap &&
                        leftUnwrap.Operand.Type == boundRight.Type {
                        leftUnwrap.Operand
                    } else {
                        conversions.BindConversion(leftLocation, boundLeft, boundRight.Type)
                    }
                    boundOperator = lifted
                }
            }
        }
        // 6.6 / §6.1: mixed-mode lift for heterogeneous nullable operands.
        if boundOperator == nil {
            if boundLeft.Type.IsStatedNullable &&
                !boundRight.Type.IsStatedNullable &&
                MemberLookupHandleQueries.IsImportedValueType(boundRight.Type) {
                let rightLifted = NullableTypeSymbol.Get(boundRight.Type)
                let lifted BoundBinaryOperator? = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, rightLifted)
                if lifted != nil {
                    boundRight = conversions.BindConversion(rightLocation, boundRight, rightLifted)
                    boundOperator = lifted
                }
            } else if boundRight.Type.IsStatedNullable &&
                !boundLeft.Type.IsStatedNullable &&
                MemberLookupHandleQueries.IsImportedValueType(boundLeft.Type) {
                let leftLifted = NullableTypeSymbol.Get(boundLeft.Type)
                let lifted BoundBinaryOperator? = BoundBinaryOperator.Bind(operatorKind, leftLifted, boundRight.Type)
                if lifted != nil {
                    boundLeft = conversions.BindConversion(leftLocation, boundLeft, leftLifted)
                    boundOperator = lifted
                }
            }
        }
        // Issue #1236: lifted (nullable) numeric widening + constant-integer-
        // literal adaptation on the UNDERLYING numeric types when at least one
        // operand is a value-type Nullable<T>.
        if boundOperator == nil && (boundLeft.Type.IsStatedNullable || boundRight.Type.IsStatedNullable) {
            let leftUnderlying TypeSymbol = if boundLeft.Type.TryGetStatedNullableUnderlying(out var leftNum) {
                leftNum
            } else {
                boundLeft.Type
            }
            let rightUnderlying TypeSymbol = if boundRight.Type.TryGetStatedNullableUnderlying(out var rightNum) {
                rightNum
            } else {
                boundRight.Type
            }
            var commonUnderlying TypeSymbol? = nil
            if leftUnderlying != nil && rightUnderlying != nil {
                if boundLeft is BoundLiteralExpression leftNumLit &&
                    IsIntegerLiteralValue(leftNumLit.Value) &&
                    !(boundRight is BoundLiteralExpression) &&
                    IsIntegerType(rightUnderlying) &&
                    TryAdaptIntegerLiteral(leftNumLit.Value, rightUnderlying, out var adaptedLeftNum) {
                    boundLeft = BoundLiteralExpression.Adapt(boundLeft.Syntax, adaptedLeftNum, leftNumLit)
                    commonUnderlying = rightUnderlying
                } else if boundRight is BoundLiteralExpression rightNumLit &&
                    IsIntegerLiteralValue(rightNumLit.Value) &&
                    !(boundLeft is BoundLiteralExpression) &&
                    IsIntegerType(leftUnderlying) &&
                    TryAdaptIntegerLiteral(rightNumLit.Value, leftUnderlying, out var adaptedRightNum) {
                    boundRight = BoundLiteralExpression.Adapt(boundRight.Syntax, adaptedRightNum, rightNumLit)
                    commonUnderlying = leftUnderlying
                } else if IsIntegerType(leftUnderlying) &&
                    IsIntegerType(rightUnderlying) &&
                    leftUnderlying != rightUnderlying &&
                    !(boundLeft is BoundLiteralExpression) &&
                    !(boundRight is BoundLiteralExpression) {
                    if Conversion.Classify(leftUnderlying, rightUnderlying).IsImplicit {
                        commonUnderlying = rightUnderlying
                    } else if Conversion.Classify(rightUnderlying, leftUnderlying).IsImplicit {
                        commonUnderlying = leftUnderlying
                    }
                } else if IsNumericPrimitiveType(leftUnderlying) &&
                    IsNumericPrimitiveType(rightUnderlying) &&
                    (IsFloatingOrDecimalType(leftUnderlying) || IsFloatingOrDecimalType(rightUnderlying)) &&
                    leftUnderlying != rightUnderlying {
                    if Conversion.Classify(rightUnderlying, leftUnderlying).IsImplicit {
                        commonUnderlying = leftUnderlying
                    } else if Conversion.Classify(leftUnderlying, rightUnderlying).IsImplicit {
                        commonUnderlying = rightUnderlying
                    }
                }
            }
            if commonUnderlying != nil {
                // Adapted constants can bind directly, especially `T? ?? constant`.
                // Try that shape before lifting a non-null fallback to `T?` (#5395).
                boundOperator = BoundBinaryOperator.Bind(operatorKind, boundLeft.Type, boundRight.Type)
                if boundOperator != nil {
                    return boundOperator
                }
                let commonNullable = NullableTypeSymbol.Get(commonUnderlying)
                let lifted BoundBinaryOperator? = BoundBinaryOperator.Bind(operatorKind, commonNullable, commonNullable)
                if lifted != nil {
                    boundLeft = conversions.BindConversion(leftLocation, boundLeft, commonNullable)
                    boundRight = conversions.BindConversion(rightLocation, boundRight, commonNullable)
                    boundOperator = lifted
                }
            }
        }
        return boundOperator
    }

    private func TryBindDelegateCombinationOperator(
        operatorKind SyntaxKind,
        ref left BoundExpression,
        ref right BoundExpression,
        leftLocation TextLocation,
        rightLocation TextLocation,
        out op BoundBinaryOperator?
    ) bool {
        op = nil
        if operatorKind != SyntaxKind.PlusToken && operatorKind != SyntaxKind.MinusToken {
            return false
        }
        var leftDelegate TypeSymbol? = GetConcreteDelegateType(left.Type)
        var rightDelegate TypeSymbol? = GetConcreteDelegateType(right.Type)
        var target TypeSymbol? = nil
        if leftDelegate != nil &&
            (
                IsUnresolvedMethodGroup(right) ||
                    ConversionClassifier.CanAdaptSynthesizedRefDelegateValue(right, leftDelegate)
            ) {
            right = conversions.BindConversion(rightLocation, right, leftDelegate)
            if right is BoundErrorExpression {
                return false
            }
            rightDelegate = GetConcreteDelegateType(right.Type)
        } else if rightDelegate != nil &&
            (
                IsUnresolvedMethodGroup(left) ||
                    ConversionClassifier.CanAdaptSynthesizedRefDelegateValue(left, rightDelegate)
            ) {
            left = conversions.BindConversion(leftLocation, left, rightDelegate)
            if left is BoundErrorExpression {
                return false
            }
            leftDelegate = GetConcreteDelegateType(left.Type)
        }
        if leftDelegate != nil && rightDelegate != nil {
            if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(leftDelegate, rightDelegate) {
                target = leftDelegate
            } else if rightDelegate is FunctionTypeSymbol &&
                !(leftDelegate is FunctionTypeSymbol) &&
                Conversion.Classify(right.Type, leftDelegate).IsImplicit {
                target = leftDelegate
                right = conversions.BindConversion(rightLocation, right, target)
            } else if leftDelegate is FunctionTypeSymbol &&
                !(rightDelegate is FunctionTypeSymbol) &&
                Conversion.Classify(left.Type, rightDelegate).IsImplicit {
                target = rightDelegate
                left = conversions.BindConversion(leftLocation, left, target)
            }
        } else if leftDelegate != nil && right.Type == TypeSymbol.Null {
            target = leftDelegate
        } else if rightDelegate != nil && left.Type == TypeSymbol.Null {
            target = rightDelegate
        }
        if target == nil {
            return false
        }
        let resultType = if operatorKind == SyntaxKind.MinusToken ||
            (MayBeNilDelegateOperand(left.Type) && MayBeNilDelegateOperand(right.Type)) {
            cast[TypeSymbol](NullableTypeSymbol.Get(target))
        } else {
            target
        }
        op = BoundBinaryOperator.MakeDelegateCombination(operatorKind, left.Type, right.Type, resultType)
        return true
    }

    private func ConvertStringConcatCharOperand(expression BoundExpression, location TextLocation) BoundExpression {
        return switch expression {
            case BoundLiteralExpression{Value: char value}: cast[BoundExpression](
                BoundLiteralExpression.Adapt(expression.Syntax, value.ToString(), expression)
            )
            default: ConvertToString(expression, location)
        }
    }

    /// Issue #4964, #4969: computes the smart-cast narrowing frames that a
    /// conditional's condition implies for each branch. The if-expression
    /// (`if c { a } else { b }`) and the conditional operator (`c ? a : b`)
    /// are two spellings of one value form, and both bind their branches
    /// under these frames, so the two cannot narrow differently.
    /// The `if let` expression's guard shares these frames (ADR-0201).
    /// @param condition The bound condition.
    /// @returns The frame for the branch taken when the condition is true,
    /// and the frame for the branch taken when it is false. Either may be
    /// `nil` when that branch narrows nothing.
    private func ClassifyConditionalNarrowing(condition BoundExpression, entryAliases HashSet[VariableSymbol]? = nil)(
        WhenTrue Dictionary[AccessPath, TypeSymbol]?,
        WhenFalse Dictionary[AccessPath, TypeSymbol]?,
        WhenTrueAliases HashSet[VariableSymbol],
        WhenFalseAliases HashSet[VariableSymbol]
    ) -> ClassifyTypeTestNarrowingInOrder(
        condition,
        entryAliases ?? GetCurrentExpressionCallableAliases(),
        restrictBareVariableToLocalsAndParams: false
    )

    shared {
        /// Whether the body of a lambda is a single `switch` expression, also in parentheses or `checked`/`unchecked`.
        /// An `if` body is not one: it keeps the overload that its natural type selects.
        internal func HasSwitchBody(body ExpressionSyntax) bool -> UnwrapValueWrappers(body) is SwitchExpressionSyntax

        /// Issue #5635: gets a value indicating whether [`syntax`](paramref) is a block value, also in parentheses or
        /// `checked`/`unchecked`. These wrappers bind their operand as the value.
        /// @param syntax The value syntax.
        /// @returns `true` when the value is a block.
        internal func IsBlockValueSyntax(syntax ExpressionSyntax) bool ->
        UnwrapValueWrappers(syntax) is BlockExpressionSyntax

        /// The operand inside the wrappers that bind their operand as the value: parentheses and `checked`/`unchecked`.
        private func UnwrapValueWrappers(syntax ExpressionSyntax) ExpressionSyntax {
            var valueSyntax = syntax
            while valueSyntax is ParenthesizedExpressionSyntax || valueSyntax is CheckedExpressionSyntax {
                valueSyntax = if valueSyntax is ParenthesizedExpressionSyntax parenthesized {
                    parenthesized.Expression
                } else {
                    cast[CheckedExpressionSyntax](valueSyntax).Expression
                }
            }
            return valueSyntax
        }

        private func IsPointerOffsetType(type TypeSymbol) bool -> type == TypeSymbol.Int8 ||
            type == TypeSymbol.UInt8 ||
            type == TypeSymbol.Int16 ||
            type == TypeSymbol.UInt16 ||
            type == TypeSymbol.Int32 ||
            type == TypeSymbol.UInt32 ||
            type == TypeSymbol.Int64 ||
            type == TypeSymbol.UInt64 ||
            type == TypeSymbol.NInt ||
            type == TypeSymbol.NUInt

        /// Issue #6766: gets the byte size of a pointee whose size is the same on every target, or `0` when the
        /// size depends on the target. Only fixed-size primitives have a constant size. `nint`, `nuint`, pointers,
        /// function pointers, enums, structs and type parameters return `0`, because their size can depend on the
        /// target pointer size (4 bytes on 32-bit targets) and the compiler process size is not the target size.
        /// @param pointee The pointee type.
        /// @returns The constant byte size, or `0` when the stride must come from the CIL `sizeof` opcode.
        private func FixedPointeeSize(pointee TypeSymbol) int32 {
            if pointee == TypeSymbol.Int8 || pointee == TypeSymbol.UInt8 || pointee == TypeSymbol.Bool {
                return 1
            }
            if pointee == TypeSymbol.Int16 || pointee == TypeSymbol.UInt16 || pointee == TypeSymbol.Char {
                return 2
            }
            if pointee == TypeSymbol.Int32 || pointee == TypeSymbol.UInt32 || pointee == TypeSymbol.Float32 {
                return 4
            }
            if pointee == TypeSymbol.Int64 || pointee == TypeSymbol.UInt64 || pointee == TypeSymbol.Float64 {
                return 8
            }
            return 0
        }

        /// ADR-0122 §3-§4 / issues #1014, #1032, #1034, #2838, #6766. Builds an `nint`-typed expression for the
        /// element stride of a pointer. This is the one place that computes the stride for pointer offsets,
        /// element access, increments, compound assignment and pointer difference. A fixed-size primitive uses a
        /// literal. Every other pointee uses the CIL `sizeof` opcode, like Roslyn, so the runtime gives the size
        /// for the target: `nint`/`nuint`/pointers are 4 bytes on 32-bit targets, and an open type parameter has a
        /// size per instantiation. [`isOne`](paramref) reports the size-1 fast path (no scaling).
        private func PointeeSizeAsNint(pointee TypeSymbol, out isOne bool) BoundExpression {
            let size = FixedPointeeSize(pointee)
            if size == 0 {
                isOne = false
                return BoundConversionExpression(nil, TypeSymbol.NInt, BoundSizeOfExpression(nil, pointee))
            }
            isOne = size == 1
            return BoundConversionExpression(nil, TypeSymbol.NInt, BoundLiteralExpression(nil, size, TypeSymbol.Int32))
        }

        private func CanLowerPointerComparisonOperand(type TypeSymbol) bool -> type == TypeSymbol.Null ||
            Conversion.Classify(type, TypeSymbol.NInt).Exists

        private func IsNestedLambdaExpression(syntax ExpressionSyntax) bool {
            var syntax = syntax
            while syntax is ParenthesizedExpressionSyntax || syntax is CheckedExpressionSyntax {
                syntax = if syntax is ParenthesizedExpressionSyntax parenthesized {
                    parenthesized.Expression
                } else {
                    cast[CheckedExpressionSyntax](syntax).Expression
                }
            }
            return switch syntax {
                case _ is LambdaExpressionSyntax: true
                case BlockExpressionSyntax{Expression: {} tail}: IsNestedLambdaExpression(tail)
                case conditional is ConditionalExpressionSyntax: IsNestedLambdaExpression(conditional.WhenTrue) ||
                    IsNestedLambdaExpression(conditional.WhenFalse)
                case ifExpression is IfExpressionSyntax: IsNestedLambdaExpression(ifExpression.ThenBlock) ||
                    (ifExpression.ElseExpression != nil && IsNestedLambdaExpression(ifExpression.ElseExpression))
                case ifLetExpression is IfLetExpressionSyntax: IsNestedLambdaExpression(ifLetExpression.ThenBlock) ||
                    (ifLetExpression.ElseExpression != nil && IsNestedLambdaExpression(ifLetExpression.ElseExpression))
                case switchExpression is SwitchExpressionSyntax: switchExpression.Arms.Any(
                    (arm SwitchExpressionArmSyntax) -> IsNestedLambdaExpression(arm.Result)
                )
                case binary is BinaryExpressionSyntax when binary
                    .OperatorToken
                    .Kind == SyntaxKind.QuestionQuestionToken: IsNestedLambdaExpression(binary.Left) ||
                    IsNestedLambdaExpression(binary.Right)
                case tupleLiteral is TupleLiteralExpressionSyntax: tupleLiteral.Elements.Any(
                    (element ExpressionSyntax) -> IsNestedLambdaExpression(
                        if element is NamedTupleElementSyntax named { named.Expression } else { element }
                    )
                )
                default: false
            }
        }

        /// Issue #1158: computes the conditional/if-expression result type using the
        /// same target-typing + best-common-type machinery as switch-expressions, in
        /// the following priority order (first non-null wins):
        /// 1. Target-typing — when an explicit, valid target type is supplied and BOTH arms implicitly convert
        /// to it (C# 9+ target-typed conditional).
        /// 2. The existing pairwise (cref:ComputeConditionalCommonType) (identity, never/null lift, one-way
        /// implicit, ADR-0037 numeric tie-break).
        /// 3. Best-common-type (least-upper-bound) across the two arms — unifies sibling subtypes to their
        /// shared base/interface.
        /// Returns `null` only when none of the three yield a type, so
        /// the caller reports GS0263.
        /// @param left The true-arm type.
        /// @param right The false-arm type.
        /// @param targetType The optional target type (C#-style target-typing), or `null`.
        /// @returns The chosen result type, or `null`.
        private func ComputeConditionalResultType(
            left TypeSymbol?,
            right TypeSymbol?,
            targetType TypeSymbol?
        ) TypeSymbol? {
            if left == nil || right == nil {
                return nil
            }
            if left == TypeSymbol.Never && right == TypeSymbol.Never {
                return TypeSymbol.Never
            }
            // (a) Target-typing: honor an explicit, valid target when both arms
            // implicitly convert to it.
            if targetType != nil &&
                targetType != TypeSymbol.Error &&
                targetType != TypeSymbol.Void &&
                AllArmsImplicitlyConvertTo([]TypeSymbol{left, right}, targetType) {
                return targetType
            }
            // (b) Existing pairwise common type (identity, never/null, one-way
            // implicit, numeric tie-break). DO NOT alter this method's behavior.
            let pairwise TypeSymbol? = ComputeConditionalCommonType(left, right)
            if pairwise != nil {
                return UnionArmNullability(pairwise, left, right)
            }
            // (c) Best-common-type (least-upper-bound) fallback: unify sibling
            // subtypes to their shared base/interface.
            return UnionArmNullability(ComputeBestCommonType([]TypeSymbol{left, right}), left, right)
        }

        /// Issue #1428: the least-upper-bound of two conditional/if-expression arms
        /// must UNION the nullable annotation of both arms, independent of arm order.
        /// The pairwise/best-common routines can return a non-nullable type when one
        /// arm is non-nullable and the other is reference-convertible to it (e.g.
        /// arm0 `T`, arm1 `T?` for a reference/interface `T`, where
        /// both arms are mutually implicitly convertible), dropping the nullable
        /// annotation that the second arm contributed. This lifts the chosen result
        /// to its nullable form whenever EITHER arm is nullable, mirroring C# where
        /// `cond ? e : null` (and the reversed form) both yield `T?`.
        /// @param result The chosen common type (may be `null`).
        /// @param left The true-arm type.
        /// @param right The false-arm type.
        /// @returns The result lifted to nullable when either arm is nullable; otherwise [`result`](paramref).
        private func UnionArmNullability(result TypeSymbol?, left TypeSymbol?, right TypeSymbol?) TypeSymbol? {
            if result == nil {
                return nil
            }
            return TypeSymbol.JoinReferenceNullability(result, left ?? result, right ?? result)
        }

        /// ADR-0062: chooses a common result type for two conditional branches
        /// using the following ordered rules (mirroring the ADR §2 common-type
        /// procedure):
        /// 1. Identity (`Tx == Ty`).
        /// 2. One-way implicit conversion (`Tx → Ty` but not `Ty → Tx`, or vice versa).
        /// 3. Both convertible implicitly — pick the wider via the numeric tie-break rule (ADR-0037) when both
        /// are numeric; otherwise no common type.
        /// 4. `nil` compatibility — when one arm is the nil/null sentinel and the other is reference- or
        /// nullable-compatible, use the other arm's type.
        /// Returns `null` when no common type exists.
        /// @param left The true-arm type.
        /// @param right The false-arm type.
        /// @returns The chosen common type, or `null`.
        private func ComputeConditionalCommonType(left TypeSymbol?, right TypeSymbol?) TypeSymbol? {
            if left == nil || right == nil {
                return nil
            }
            if left == TypeSymbol.Error || right == TypeSymbol.Error {
                return TypeSymbol.Error
            }
            // Issue #1018: a throw-expression branch has the bottom (`never`) type,
            // which is convertible to any type. The conditional's result type is the
            // sibling branch's type. When BOTH branches throw, the result is `never`
            // too (e.g. `cond ? throw a : throw b`).
            if left == TypeSymbol.Never {
                return right
            }
            if right == TypeSymbol.Never {
                return left
            }
            // Identity.
            if object.ReferenceEquals(left, right) {
                return left
            }
            // Nil/null compatibility: when one arm is the null sentinel and the
            // other is non-null, pick the non-null. The conversion machinery
            // accepts the trivial null → reference/nullable widening. Issue #1151:
            // when the other arm is a non-nullable value type `T`, the unified type
            // must be `T?` so the value arm is lifted and the nil arm becomes the
            // null `T?` (reference and already-nullable arms are left unchanged).
            if left == TypeSymbol.Null {
                return LiftForNilArm(right)
            }
            if right == TypeSymbol.Null {
                return LiftForNilArm(left)
            }
            let leftToRight = Conversion.Classify(left, right)
            let rightToLeft = Conversion.Classify(right, left)
            let functionArms = left is FunctionTypeSymbol && right is FunctionTypeSymbol
            let leftImplicit = if functionArms {
                HasImplicitCommonTypeConversion(left, right)
            } else {
                leftToRight.IsImplicit || HasImportedUserDefinedImplicitConversion(left, right)
            }
            let rightImplicit = if functionArms {
                HasImplicitCommonTypeConversion(right, left)
            } else {
                rightToLeft.IsImplicit || HasImportedUserDefinedImplicitConversion(right, left)
            }
            // Issue #6663: when either implicit direction rebuilds an arm's value, no pairwise type is chosen;
            // the best common type decides, which prefers a type that keeps every arm's value.
            if (leftImplicit && RebuildsValueForCommonType(left, right)) ||
                (rightImplicit && RebuildsValueForCommonType(right, left)) {
                return nil
            }
            // Identity already handled; treat IsIdentity here as implicit too.
            if leftImplicit && !rightImplicit {
                return right
            }
            if rightImplicit && !leftImplicit {
                return left
            }
            if leftImplicit && rightImplicit {
                // ADR-0037 numeric tie-break: prefer the wider canonical numeric
                // target when both arms are numeric.
                let widened TypeSymbol? = TryNumericTieBreak(left, right)
                if widened != nil {
                    return widened
                }
                // Both convert to each other and neither is numeric — they're
                // effectively identical; pick the left arm deterministically.
                return left
            }
            return nil
        }

        private func HasImportedUserDefinedImplicitConversion(source TypeSymbol, target TypeSymbol) bool {
            if !CallBindingHandleQueries.HasConcreteClrBacking(source) ||
                !CallBindingHandleQueries.HasConcreteClrBacking(target) {
                return false
            }
            return ConversionClassifier.HasUserDefinedImplicitConversionForTypes(source, target)
        }

        /// Issues #1151 and #4316: the join of a `nil` arm and a non-nullable arm `T` is `T?`, so a
        /// value type lifts to `Nullable<T>` and a reference type takes the nullable annotation. The
        /// join carries the `nil`, so no context has to supply a target for it. A `T!`, a `T?` and a
        /// type that cannot hold `nil` (an unconstrained type parameter) stay as they are.
        /// @param type The non-nil arm's type.
        /// @returns The nullable form of [`type`](paramref) when `nil` can join it; otherwise [`type`](paramref).
        private func LiftForNilArm(type TypeSymbol?) TypeSymbol? {
            if type == nil || type.IsStatedNullable || type.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return type
            }
            if type is TupleTypeSymbol tuple {
                return NullableTypeSymbol.Get(TupleTypeSymbol.ResolveNilElements(tuple))
            }
            if type is TypeParameterSymbol {
                return NullableTypeSymbol.Get(type)
            }
            if !TypeSymbol.IsByRefLike(type) &&
                (
                    type.IsValueType ||
                        type is TypeParameterSymbol{HasValueTypeConstraint: true} ||
                        Conversion.IsReferenceLikeTarget(type)
                ) {
                return NullableTypeSymbol.Get(type)
            }
            return type
        }

        /// ADR-0037-style numeric tie-break: when both arms are numeric primitives,
        /// pick the wider canonical type using a simple rank. Returns
        /// `null` when either type isn't a recognised primitive.
        private func TryNumericTieBreak(a TypeSymbol, b TypeSymbol) TypeSymbol? {
            let ra = NumericRank(a)
            let rb = NumericRank(b)
            if ra == 0 || rb == 0 {
                return nil
            }
            return if ra >= rb { a } else { b }
        }

        private func NumericRank(t TypeSymbol) int32 {
            if t == TypeSymbol.Int8 || t == TypeSymbol.UInt8 {
                return 1
            }
            if t == TypeSymbol.Int16 || t == TypeSymbol.UInt16 {
                return 2
            }
            if t == TypeSymbol.Int32 || t == TypeSymbol.UInt32 {
                return 3
            }
            if t == TypeSymbol.Int64 || t == TypeSymbol.UInt64 {
                return 4
            }
            if t == TypeSymbol.Float32 {
                return 5
            }
            if t == TypeSymbol.Float64 {
                return 6
            }
            return 0
        }

        /// Issue #3317 / ADR-0159: true when a nil-comparison operand warrants the
        /// GS0523 "always false/true" warning — its static type is a bare
        /// (non-`?`) magic collection type with a sound non-nil guarantee
        /// (`map[K, V]`, `[]T`, `[N]T`, `chan T`) AND it is
        /// not a smart-cast-narrowed read of a `?`-declared slot (v1 is
        /// declared-static-type based; the redundant-re-check nuance is a future
        /// refinement).
        /// @param operand The non-nil side of the comparison.
        /// @returns Whether GS0523 should be reported.
        private func IsBareMagicCollectionNilCompareOperand(operand BoundExpression) bool {
            // ADR-0186 §6: GS0523 must not fire for a PLATFORM-typed magic
            // collection — `map[K, V]!` can genuinely be nil, so the comparison is
            // not dead code. That holds by construction rather than by a new arm:
            // a `PlatformTypeSymbol` is none of the kinds listed below, so the
            // test declines before it reaches the "a bare collection can never be
            // nil" premise. Recorded here because the property is load-bearing and
            // a future widening of this list (e.g. to "anything reference-backed")
            // would silently break it.
            if operand.Type is not(
                MapTypeSymbol or SliceTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol or ChannelTypeSymbol
            ) {
                return false
            }
            return switch operand {
                case variable is BoundVariableExpression: variable.NarrowedType == nil
                case field is BoundFieldAccessExpression: field.NarrowedType == nil
                case property is BoundPropertyAccessExpression: property.NarrowedType == nil
                case clrProperty is BoundClrPropertyAccessExpression: clrProperty.NarrowedType == nil
                // Issue #5688: the input of a relational pattern can be a narrowed read, and its type does not show it.
                case BoundPatternOperandExpression: false
                default: true
            }
        }

        private func IsExplicitlyNonNullImportedResult(expression BoundExpression) bool {
            if expression.Type.IsStatedNullable ||
                expression.Type.ReferenceNullability == ReferenceNullabilityKind.Platform {
                return false
            }
            let method MethodInfo? = switch expression {
                case instanceCall is BoundImportedInstanceCallExpression: instanceCall.Method
                case staticCall is BoundImportedCallExpression: staticCall.Function.Method
                default: default(MethodInfo?)
            }
            if method?.ReturnType is not{IsValueType: false} {
                return false
            }
            let returnType = ClrNullability.GetReturnTypeSymbol(method)
            return !returnType.IsStatedNullable && returnType.ReferenceNullability != ReferenceNullabilityKind.Platform
        }

        /// Issue #2388: true for the six comparison operators whose C# lifted
        /// form always yields a plain (non-nullable) `bool` — `nil == nil`
        /// is true, a HasValue mismatch is false/true, and two present operands
        /// unwrap and delegate to the underlying operator. Every other
        /// Stream C/D operator (arithmetic, bitwise) lifts to `Nullable<R>`
        /// instead, propagating a "no value" operand as a null result.
        private func IsClrOperatorLiftedToBool(opKind SyntaxKind) bool -> switch opKind {
            case SyntaxKind.EqualsEqualsToken or
                SyntaxKind.BangEqualsToken or
                SyntaxKind.LessToken or
                SyntaxKind.LessOrEqualsToken or
                SyntaxKind.GreaterToken or
                SyntaxKind.GreaterOrEqualsToken: true
            default: false
        }

        private func IsNonNullableValueTypeOperatorSlot(type TypeSymbol) bool {
            return !type.IsStatedNullable &&
                !(type is ByRefTypeSymbol) &&
                type != TypeSymbol.Void &&
                !TypeSymbol.IsByRefLike(type) &&
                (
                    type.IsValueType ||
                        type is StructSymbol &&
                        type.IsClass == false ||
                        type is EnumSymbol ||
                        type is TupleTypeSymbol ||
                        type is TypeParameterSymbol &&
                        type.HasValueTypeConstraint == true
                )
        }

        private func CanApplyLiftedUserOperator(operandType TypeSymbol?, parameterType TypeSymbol) bool {
            let underlyingOperand = Invariant.Required(
                if operandType != nil && operandType.TryGetStatedNullableUnderlying(out var nullable) {
                    nullable
                } else {
                    operandType
                },
                "an operator operand has a type",
                expression: "operandType"
            )
            let conversion = Conversion.Classify(underlyingOperand, parameterType)
            return (conversion.Exists && conversion.IsImplicit) ||
                ConversionClassifier.HasUserDefinedImplicitConversionForTypes(underlyingOperand, parameterType)
        }

        private func IsNumericPrimitiveType(type TypeSymbol) bool ->
        ConversionMetadataHelpers.TryGetNumericPrimitiveFullName(type, out _)

        private func IsFloatingOrDecimalType(type TypeSymbol) bool -> type == TypeSymbol.Float32 ||
            type == TypeSymbol.Float64 ||
            type == TypeSymbol.Decimal

        private func GetConcreteDelegateType(type TypeSymbol) TypeSymbol? {
            let candidate = if type.TryGetStatedNullableUnderlying(out var nullable) { nullable } else { type }
            if (candidate is FunctionTypeSymbol or DelegateTypeSymbol) {
                return candidate
            }
            if !MemberLookupHandleQueries.IsImportedDelegateType(candidate) {
                return nil
            }
            return if ConversionMetadataHelpers.IsSystemDelegateBaseType(candidate) {
                default(TypeSymbol?)
            } else {
                candidate
            }
        }

        private func MayBeNilDelegateOperand(type TypeSymbol) bool -> type == TypeSymbol.Null || type.IsStatedNullable

        private func IsUnresolvedMethodGroup(
            expression BoundExpression
        ) bool -> expression is BoundMethodGroupExpression ||
            expression is BoundClrMethodGroupExpression &&
            expression.ResolvedMethod == nil

        /// Issue #4966 / #6077: reports GS0362 for unresolved bare `default`
        /// placeholders and GS0582 for targetless method groups that [`value`](paramref)
        /// yields — directly or through a block tail, conditional branch, or switch arm.
        /// @param diagnostics The diagnostic bag.
        /// @param value The bound expression to inspect.
        /// @param fallbackLocation Location used when an unresolved method group carries no syntax.
        /// @returns `true` when any diagnostic was reported.
        internal func ReportUnresolvedTargetlessValues(
            diagnostics DiagnosticBag,
            value BoundExpression?,
            fallbackLocation TextLocation = default(TextLocation)
        ) bool {
            if value == nil {
                return false
            }
            switch value {
                case BoundDefaultExpression{
                    Type: var defaultType,
                    Syntax: DefaultExpressionSyntax bareDefault
                } when defaultType ==
                TypeSymbol.Error && bareDefault.TypeClause == nil {
                    diagnostics.ReportBareDefaultNoTargetType(bareDefault.Location)
                    return true
                }
                case _ when MethodGroupDiagnostics.RequiresTarget(value) {
                    let _ = MethodGroupDiagnostics.ReportRequiresTarget(
                        diagnostics,
                        value,
                        value.Syntax?.Location ?? fallbackLocation
                    )
                    return true
                }
                case block is BoundBlockExpression {
                    return ReportUnresolvedTargetlessValues(diagnostics, block.Expression, fallbackLocation)
                }
                case conditional is BoundConditionalExpression {
                    let inTrue = ReportUnresolvedTargetlessValues(diagnostics, conditional.WhenTrue, fallbackLocation)
                    let inFalse = ReportUnresolvedTargetlessValues(diagnostics, conditional.WhenFalse, fallbackLocation)
                    return inTrue || inFalse
                }
                case switchExpression is BoundSwitchExpression {
                    var reported = false
                    for arm in switchExpression.Arms {
                        reported = ReportUnresolvedTargetlessValues(diagnostics, arm.Result, fallbackLocation) ||
                            reported
                    }
                    return reported
                }
                default {
                    return false
                }
            }
        }

        /// Issue #3684: whether a unary minus applies directly to the decimal literal `2147483648`, which the lexer
        /// types as `uint32`; together they are `int32.MinValue`, as in C#. Also read by the #5520 literal
        /// initializer test (`DeclarationBinder.IsLiteralInitializerSyntax`).
        internal func IsNegatedInt32MinValueLiteral(operatorKind SyntaxKind, operand ExpressionSyntax) bool ->
        operatorKind == SyntaxKind.MinusToken &&
            operand is LiteralExpressionSyntax{Value: uint32 negatedMagnitude} &&
            negatedMagnitude == uint32(int32.MaxValue) +
            uint32(1)

        internal func IsNegatedInt64MinValueLiteral(operatorKind SyntaxKind, operand ExpressionSyntax) bool ->
        operatorKind == SyntaxKind.MinusToken &&
            operand is LiteralExpressionSyntax{Value: uint64 magnitude, LiteralToken: var token} &&
            magnitude == uint64(int64.MaxValue) +
            1UL &&
            (token.RequiresInt64Negation || token.Text.Replace("_", "").TrimStart('0') == "9223372036854775808")

        internal func TryGetPromotedCharUnaryType(
            operatorKind SyntaxKind,
            operandType TypeSymbol,
            out promotedType TypeSymbol?
        ) bool {
            let isNullable = operandType.TryGetStatedNullableUnderlying(out var nullableUnderlying)
            if (if isNullable { nullableUnderlying!! } else { operandType }) == TypeSymbol.Char &&
                (
                    operatorKind == SyntaxKind.PlusToken ||
                        operatorKind == SyntaxKind.MinusToken ||
                        operatorKind == SyntaxKind.TildeToken
                ) {
                promotedType = if !isNullable {
                    TypeSymbol.Int32
                } else {
                    cast[TypeSymbol](NullableTypeSymbol.Get(TypeSymbol.Int32))
                }
                return true
            }
            promotedType = nil
            return false
        }

        private func TryGetPromotedCharBinaryType(
            operatorKind SyntaxKind,
            leftType TypeSymbol,
            rightType TypeSymbol,
            out promotedType TypeSymbol?
        ) bool {
            promotedType = nil
            if !IsPromotedCharOperator(operatorKind) {
                return false
            }
            let leftIsNullable = leftType.TryGetStatedNullableUnderlying(out var leftNullableUnderlying)
            let rightIsNullable = rightType.TryGetStatedNullableUnderlying(out var rightNullableUnderlying)
            let left = if leftIsNullable { leftNullableUnderlying!! } else { leftType }
            let right = if rightIsNullable { rightNullableUnderlying!! } else { rightType }
            if left != TypeSymbol.Char && right != TypeSymbol.Char {
                return false
            }
            let other = if left == TypeSymbol.Char { right } else { left }
            var target TypeSymbol
            if other == TypeSymbol.Decimal {
                target = TypeSymbol.Decimal
            } else if other == TypeSymbol.Float64 {
                target = TypeSymbol.Float64
            } else if other == TypeSymbol.Float32 {
                target = TypeSymbol.Float32
            } else if other == TypeSymbol.UInt64 {
                target = TypeSymbol.UInt64
            } else if other == TypeSymbol.Int64 {
                target = TypeSymbol.Int64
            } else if other == TypeSymbol.UInt32 {
                target = TypeSymbol.UInt32
            } else if other == TypeSymbol.NInt {
                target = TypeSymbol.NInt
            } else if other == TypeSymbol.NUInt {
                target = TypeSymbol.NUInt
            } else if other == TypeSymbol.Char || IsIntegerType(other) {
                target = TypeSymbol.Int32
            } else {
                return false
            }
            promotedType = if leftIsNullable || rightIsNullable {
                cast[TypeSymbol](NullableTypeSymbol.Get(target))
            } else {
                target
            }
            return true
        }

        private func IsPromotedCharOperator(operatorKind SyntaxKind) bool -> operatorKind == SyntaxKind.PlusToken ||
            operatorKind == SyntaxKind.MinusToken ||
            operatorKind == SyntaxKind.StarToken ||
            operatorKind == SyntaxKind.SlashToken ||
            operatorKind == SyntaxKind.PercentToken ||
            operatorKind == SyntaxKind.AmpersandToken ||
            operatorKind == SyntaxKind.PipeToken ||
            operatorKind == SyntaxKind.HatToken ||
            operatorKind == SyntaxKind.AmpersandHatToken ||
            operatorKind == SyntaxKind.EqualsEqualsToken ||
            operatorKind == SyntaxKind.BangEqualsToken ||
            operatorKind == SyntaxKind.LessToken ||
            operatorKind == SyntaxKind.LessOrEqualsToken ||
            operatorKind == SyntaxKind.GreaterToken ||
            operatorKind == SyntaxKind.GreaterOrEqualsToken

        private func GetNullableUnderlying(type TypeSymbol) TypeSymbol? -> if type.TryGetStatedNullableUnderlying(
            out var underlying
        ) {
            underlying
        } else {
            type
        }

        private func GetReferenceNullabilityUnderlying(type TypeSymbol) TypeSymbol? -> type.UnwrapAnyNullability()

        // issue #1144: the ten G# integer primitive types (signed + unsigned,
        // including the native-int pair). Membership mirrors the integral sets in
        // BoundBinaryOperator.
        internal func IsIntegerType(type TypeSymbol?) bool {
            return type == TypeSymbol.Int8 ||
                type == TypeSymbol.Int16 ||
                type == TypeSymbol.Int32 ||
                type == TypeSymbol.Int64 ||
                type == TypeSymbol.NInt ||
                type == TypeSymbol.UInt8 ||
                type == TypeSymbol.UInt16 ||
                type == TypeSymbol.UInt32 ||
                type == TypeSymbol.UInt64 ||
                type == TypeSymbol.NUInt
        }

        // issue #1144: true when the boxed literal value is a compile-time constant
        // INTEGER (excludes char/bool/float/decimal/string/enum, which never adapt).
        internal func IsIntegerLiteralValue(value object?) bool {
            return (value is int8 or uint8 or int16 or uint16 or int32 or uint32 or int64 or uint64 or nint or nuint)
        }

        // issue #1183: widen a boxed integer literal value to a sign-agnostic
        // BigInteger carrier so the full int64/uint64 range round-trips.
        internal func ToBigInteger(value object?) BigInteger {
            return switch value {
                case s is int8: BigInteger(s)
                case b is uint8: BigInteger(b)
                case s is int16: BigInteger(s)
                case u is uint16: BigInteger(u)
                case i is int32: BigInteger(i)
                case u is uint32: BigInteger(u)
                case l is int64: BigInteger(l)
                case u is uint64: BigInteger(u)
                case n is nint: BigInteger(int64(n))
                case n is nuint: BigInteger(uint64(n))
                default: default(BigInteger)
            }
        }

        // issue #1183: C# §10.2.11 constant-expression support. Extract the
        // compile-time integer value of a constant integer expression — a bare
        // integer literal or a unary +/- applied (recursively) to one. Returns
        // false for any non-constant or non-integer expression so the caller
        // falls back to the ordinary (explicit) numeric conversion classification.
        internal func TryGetConstantIntegerValue(expression BoundExpression, out value BigInteger) bool {
            value = default(BigInteger)
            switch expression {
                case lit is BoundLiteralExpression when IsIntegerLiteralValue(lit.Value) {
                    value = ToBigInteger(lit.Value)
                    return true
                }
                case fieldAccess is BoundFieldAccessExpression when fieldAccess.Field.IsConst &&
                    fieldAccess.Field.HasConstantValue &&
                    IsIntegerLiteralValue(fieldAccess.Field.ConstantValue) {
                    value = ToBigInteger(fieldAccess.Field.ConstantValue)
                    return true
                }
                case BoundVariableExpression{
                    Variable: GlobalVariableSymbol{IsConst: true} global
                } when IsIntegerLiteralValue(global.ConstantValue) {
                    value = ToBigInteger(global.ConstantValue)
                    return true
                }
                case BoundVariableExpression{
                    Variable: LocalVariableSymbol{IsConst: true} localConst
                } when IsIntegerLiteralValue(localConst.ConstantValue) {
                    value = ToBigInteger(localConst.ConstantValue)
                    return true
                }
                case BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.Identity}} identity {
                    if IsNonNegativeIntegerLiteralOperand(identity.Operand) {
                        return TryGetConstantIntegerValue(identity.Operand, out value)
                    }
                    if ConstantExpressionEvaluator.TryEvaluate(identity, out var evaluatedIdentity) &&
                        IsIntegerLiteralValue(evaluatedIdentity) {
                        value = ToBigInteger(evaluatedIdentity)
                        return true
                    }
                    return false
                }
                case BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.Negation}} negation {
                    if IsNonNegativeIntegerLiteralOperand(negation.Operand) &&
                        TryGetConstantIntegerValue(negation.Operand, out var inner) {
                        value = -inner
                        return true
                    }
                    if ConstantExpressionEvaluator.TryEvaluate(negation, out var evaluatedNegation) &&
                        IsIntegerLiteralValue(evaluatedNegation) {
                        value = ToBigInteger(evaluatedNegation)
                        return true
                    }
                    return false
                }
                default {
                    return false
                }
            }
        }

        private func IsNonNegativeIntegerLiteralOperand(expression BoundExpression) bool -> switch expression {
            case lit is BoundLiteralExpression: IsIntegerLiteralValue(lit.Value) &&
                ToBigInteger(lit.Value) >= BigInteger.Zero
            case BoundUnaryExpression{Op: {Kind: BoundUnaryOperatorKind.Identity}} identity:
            IsNonNegativeIntegerLiteralOperand(identity.Operand)
            default: false
        }

        // issue #1144: try to adapt a constant integer literal to the target integer
        // type. Uses BigInteger as a wide, sign-agnostic carrier so the full uint64
        // range is handled, and range-checks against the target's min/max before
        // producing a boxed value whose CLR type maps (via BoundLiteralExpression's
        // InferType) to EXACTLY the target type. Native ints are range-tested
        // conservatively as int64 (nint) / uint64 (nuint) so the result is stable
        // regardless of the host process pointer width.
        internal func TryAdaptIntegerLiteral(value object?, target TypeSymbol?, out converted object?) bool {
            converted = nil
            if !IsIntegerLiteralValue(value) {
                return false
            }
            return TryAdaptIntegerLiteral(ToBigInteger(value), target, out converted)
        }

        // issue #1183: BigInteger-carrier overload shared by the constant-expression
        // narrowing path (which folds unary +/- before classifying) and the boxed
        // literal adaptation above. Range-checks against the target integer type's
        // min/max before producing a boxed value whose CLR type maps (via
        // BoundLiteralExpression.InferType) to EXACTLY the target type.
        internal func TryAdaptIntegerLiteral(v BigInteger, target TypeSymbol?, out converted object?) bool {
            converted = nil
            var min BigInteger
            var max BigInteger
            if target == TypeSymbol.Int8 {
                min = int8.MinValue
                max = int8.MaxValue
            } else if target == TypeSymbol.UInt8 {
                min = uint8.MinValue
                max = uint8.MaxValue
            } else if target == TypeSymbol.Int16 {
                min = int16.MinValue
                max = int16.MaxValue
            } else if target == TypeSymbol.UInt16 {
                min = uint16.MinValue
                max = uint16.MaxValue
            } else if target == TypeSymbol.Int32 {
                min = int32.MinValue
                max = int32.MaxValue
            } else if target == TypeSymbol.UInt32 {
                min = uint32.MinValue
                max = uint32.MaxValue
            } else if target == TypeSymbol.Int64 || target == TypeSymbol.NInt {
                min = int64.MinValue
                max = int64.MaxValue
            } else if target == TypeSymbol.UInt64 || target == TypeSymbol.NUInt {
                min = uint64.MinValue
                max = uint64.MaxValue
            } else {
                return false
            }
            if v < min || v > max {
                return false
            }
            if target == TypeSymbol.Int8 {
                converted = int8(v)
            } else if target == TypeSymbol.UInt8 {
                converted = uint8(v)
            } else if target == TypeSymbol.Int16 {
                converted = int16(v)
            } else if target == TypeSymbol.UInt16 {
                converted = uint16(v)
            } else if target == TypeSymbol.Int32 {
                converted = int32(v)
            } else if target == TypeSymbol.UInt32 {
                converted = uint32(v)
            } else if target == TypeSymbol.Int64 {
                converted = int64(v)
            } else if target == TypeSymbol.UInt64 {
                converted = uint64(v)
            } else if target == TypeSymbol.NInt {
                converted = nint(int64(v))
            } else {
                converted = nuint(uint64(v))
            }
            return true
        }

        // Issue #1281: C# §10.2.11 implicit constant expression conversion at a CALL
        // SITE. A constant integer argument (an integer literal, or unary +/- over
        // one) whose value lies within the parameter's integer type range converts
        // implicitly with no cast — exactly as at a declaration/assignment target
        // (ADR-0129, handled in ConversionClassifier.BindConversion). This predicate
        // lets overload resolution accept such an argument before it reaches
        // BindConversion (which then re-materialises the correctly-typed literal),
        // so e.g. `f(5)` binds to a `uint16`/`uint32` parameter the same way
        // `var x uint16 = 5` already does. Non-constant operands and `char` targets
        // are excluded, matching C# (char is not a §10.2.11 destination type, and a
        // non-constant narrowing/cross-sign value still requires an explicit cast).
        internal func IsImplicitConstantNarrowingArgument(argument BoundExpression?, parameterType TypeSymbol?) bool {
            return TryAdaptConstantInteger(argument, parameterType, out _, out _)
        }

        /// Adapts a representable integer constant before an optional value-nullable lift.
        /// @param argument The constant expression.
        /// @param target The declared destination type.
        /// @param converted The adapted integer value.
        /// @param integerType The integer type before lifting.
        /// @returns True when the constant fits the integer destination.
        internal func TryAdaptConstantInteger(
            argument BoundExpression?,
            target TypeSymbol?,
            out converted object?,
            out integerType TypeSymbol
        ) bool {
            converted = nil
            integerType = if target != nil && target.TryGetValueNullableUnderlying(out var targetValueUnderlying) {
                targetValueUnderlying
            } else {
                target ?? TypeSymbol.Error
            }
            if argument == nil ||
                !IsIntegerType(argument.Type) ||
                !TryGetConstantIntegerValue(argument, out var value) {
                return false
            }
            if IsIntegerType(integerType) {
                return TryAdaptIntegerLiteral(value, integerType, out converted)
            }
            return value.IsZero &&
                ConversionMetadataHelpers.TryGetEnumUnderlyingType(integerType, out var underlying) &&
                TryAdaptIntegerLiteral(value, underlying, out converted)
        }

        // Issue #1311: builds the per-call constant-narrowing applicability hook for
        // imported/BCL overload resolution (ClrOverloadResolution.Resolve). The hook
        // receives the source-argument index (into argTypes) and the candidate's CLR
        // parameter type; it returns true when the corresponding bound argument is a
        // constant integer expression whose value fits that (possibly narrower /
        // cross-sign) integer parameter — i.e. the same §10.2.11 rule applied on the
        // user-method path. `argumentOffset` accounts for a synthesised leading
        // receiver slot (imported extension calls pass [receiver, args…], offset 1).
        internal func MakeConstantNarrowingArgumentCheck(
            boundArguments IReadOnlyList[BoundExpression]?,
            argumentOffset int32 = 0
        )((int32, Type) -> bool)? {
            if boundArguments == nil {
                return nil
            }
            return (index int32, parameterType Type?) -> {
                let argIndex = index - argumentOffset
                if argIndex < 0 || argIndex >= boundArguments.Count || parameterType == nil {
                    return false
                }
                var effectiveParameterType = parameterType
                // A constant literal can never bind by-ref; peel defensively so a
                // by-ref parameter maps to its element type rather than a managed
                // pointer (which TypeSymbol.FromClrType cannot represent).
                if effectiveParameterType.IsByRef {
                    effectiveParameterType = Invariant.Required(
                        effectiveParameterType.GetElementType(),
                        "a by-ref parameter has an element type",
                        expression: "effectiveParameterType.GetElementType()"
                    )
                }
                if ClrNullability.ContainsFunctionPointer(effectiveParameterType) || effectiveParameterType.IsPointer {
                    return false
                }
                let argument = boundArguments[argIndex]
                let target = TypeSymbol.FromClrTypeWithoutNullability(
                    effectiveParameterType,
                    NullabilityFreeReason.IdentityComparison
                )
                if argument is BoundFunctionLiteralExpression{Syntax: LambdaExpressionSyntax{IsAsync: false}} literal &&
                    literal.FunctionType.ParameterTypes.IsEmpty &&
                    literal.Body.Statements.Length == 1 &&
                    literal.Body.Statements[0] is BoundReturnStatement{Expression: {} result} &&
                    MemberLookup.TryGetDelegateFunctionTypeFromSymbol(target, out var signature) &&
                    signature.ParameterTypes.IsEmpty &&
                    IsIntegerType(signature.ReturnType) {
                    return IsImplicitConstantNarrowingArgument(result, signature.ReturnType)
                }
                return IsImplicitConstantNarrowingArgument(argument, target)
            }
        }

        // Issue #4054: a same-compilation type has no CLR identity while binding,
        // so its overload-resolution argument is an erasure surrogate (usually
        // object). Keep the real symbol available only for the narrow question the
        // CLR classifier cannot answer: whether this candidate parameter is reached
        // through an implicit user conversion. Imported arguments stay entirely on
        // the established CLR path, and an erased argument with no such conversion
        // gains no applicability.
        internal func MakeSymbolicArgumentConversionClassifier(
            boundArguments IReadOnlyList[BoundExpression]?,
            argumentOffset int32 = 0,
            nativeConversions ConversionClassifier? = nil,
            receiverType TypeSymbol? = nil,
            openGenericDefinition Type? = nil,
            symbolicTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
            explicitMethodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
            requireSubstitutedParameter bool = false,
            allowExpressionTreeValueDiscard bool = true
        )((int32, Type, ParameterInfo, ImmutableArray[TypeSymbol?]) -> ClrOverloadResolution.ImplicitConversionKind?)? {
            let DeclaresImplicitOperator = func(type TypeSymbol) bool {
                let unwrapped = type.UnwrapAnyNullability()
                return unwrapped is StructSymbol owner &&
                    owner.StaticMethods.Any(
                        (method FunctionSymbol) -> string.Equals(
                            method.Name,
                            "op_Implicit",
                            StringComparison.Ordinal
                        ) &&
                            method.Parameters.Length == 1
                    )
            }
            if boundArguments == nil {
                return nil
            }
            return (
                index int32,
                clrParameterType Type?,
                parameter ParameterInfo,
                inferredMethodTypeArguments ImmutableArray[TypeSymbol?]
            ) -> {
                let argIndex = index - argumentOffset
                if argIndex < 0 || argIndex >= boundArguments.Count || clrParameterType == nil {
                    return nil
                }
                // A collection literal argument needs the real Invoke signature, not the erased CLR type.
                let requireSubstitutedParameter = requireSubstitutedParameter ||
                    (
                        !clrParameterType.IsByRef &&
                            parameter.Member.Name == "Add" &&
                            receiverType != nil &&
                            Conversion.NeedsSymbolicNominalProof(receiverType) &&
                            LambdaBinder.TryGetFunctionLiteral(boundArguments[argIndex], out _)
                    )
                if clrParameterType.IsByRef {
                    let argument = boundArguments[argIndex]
                    let paramRefKind = RefCapabilities.GetParameterRefKind(parameter)
                    var hasRefKindOrReadOnlyMismatch = false
                    if argument.Syntax is RefArgumentExpressionSyntax refArgSyntax {
                        let explicitRefKind = Binder.GetRefKindFromModifier(refArgSyntax.RefKindModifier)
                        if explicitRefKind != RefKind.None &&
                            !RefCapabilities.IsCompatibleArgumentRefKind(paramRefKind, explicitRefKind) {
                            hasRefKindOrReadOnlyMismatch = true
                        }
                    } else if !RefCapabilities.IsReadOnlyParameterKind(paramRefKind) &&
                        (argument is BoundAddressOfExpression || argument is BoundConditionalAddressExpression) &&
                        RefCapabilities.IsReadOnlyStorage(argument) {
                        hasRefKindOrReadOnlyMismatch = true
                    } else if !RefCapabilities.IsReadOnlyParameterKind(paramRefKind) &&
                        ConversionClassifier.IsPlainValueArgument(argument) &&
                        !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(argument) &&
                        !InterpolatedStringHandlerInfo.IsHandlerType(
                            clrParameterType.GetElementType() ?? clrParameterType
                        ) {
                        hasRefKindOrReadOnlyMismatch = true
                    }
                    // Issue #5558: when a by-reference parameter is substituted from
                    // symbolic type arguments, compare the argument's storage type
                    // against the substituted symbolic pointee.
                    let storageType = ByRefStorageMatching.TryGetStorageType(argument)
                    let effectiveStorageType = storageType ??
                        (if hasRefKindOrReadOnlyMismatch { argument.Type } else { default(TypeSymbol?) })
                    if effectiveStorageType != nil && effectiveStorageType != TypeSymbol.Error {
                        var symbolicPointee = if requireSubstitutedParameter &&
                            receiverType != nil &&
                            parameter.Member is MethodBase byRefMethod {
                            let slot = MemberLookup.GetClrMethodParameterTypeSymbol(
                                receiverType,
                                byRefMethod,
                                parameter.Position,
                                inferredMethodTypeArguments
                            )
                            if slot is ByRefTypeSymbol byRefSlot {
                                byRefSlot.PointeeType
                            } else {
                                slot
                            }
                        } else {
                            TryResolveSymbolicByRefParameterPointee(
                                parameter,
                                receiverType,
                                openGenericDefinition,
                                symbolicTypeArguments,
                                explicitMethodTypeArguments,
                                inferredMethodTypeArguments
                            )
                        }
                        if symbolicPointee == nil &&
                            (
                                ClrNullability.ContainsFunctionPointer(clrParameterType) ||
                                    TypeSymbol.ContainsFunctionPointer(effectiveStorageType)
                            ) {
                            symbolicPointee = ClrNullability.GetParameterTypeSymbol(parameter)
                        }
                        if symbolicPointee == nil || symbolicPointee == TypeSymbol.Error {
                            return if requireSubstitutedParameter {
                                ClrOverloadResolution.ImplicitConversionKind.None
                            } else if hasRefKindOrReadOnlyMismatch {
                                ClrOverloadResolution.ImplicitConversionKind.DelegateRefKindMismatch
                            } else {
                                default(ClrOverloadResolution.ImplicitConversionKind?)
                            }
                        }
                        return if ByRefStorageMatching.AreSameStorageType(
                            effectiveStorageType,
                            symbolicPointee,
                            out _,
                            out _,
                            out _
                        ) {
                            if hasRefKindOrReadOnlyMismatch {
                                ClrOverloadResolution.ImplicitConversionKind.DelegateRefKindMismatch
                            } else {
                                ClrOverloadResolution.ImplicitConversionKind.Identity
                            }
                        } else if storageType == nil && hasRefKindOrReadOnlyMismatch {
                            ClrOverloadResolution.ImplicitConversionKind.DelegateRefKindMismatch
                        } else {
                            ClrOverloadResolution.ImplicitConversionKind.None
                        }
                    }
                    if hasRefKindOrReadOnlyMismatch {
                        return ClrOverloadResolution.ImplicitConversionKind.DelegateRefKindMismatch
                    }
                    let inElementType = clrParameterType.GetElementType()
                    let isInUnionTarget = RefCapabilities.IsReadOnlyParameterKind(
                        RefCapabilities.GetParameterRefKind(parameter)
                    ) &&
                        inElementType != nil &&
                        UnionTypeMetadata.IsUnionType(
                            NullableLifting.GetValueTypeNullableUnderlyingClr(inElementType) ?? inElementType
                        )
                    let isInBranchyArgument = RefCapabilities.IsReadOnlyParameterKind(
                        RefCapabilities.GetParameterRefKind(parameter)
                    ) &&
                        (
                            IsDeferredBranchyArgumentPlaceholder(boundArguments[argIndex], out _) ||
                                TryGetUnifiedBranchySyntax(boundArguments[argIndex], out _)
                        )
                    if !RefCapabilities.IsReadOnlyParameterKind(paramRefKind) ||
                        (
                            !requireSubstitutedParameter &&
                                !isInUnionTarget &&
                                !isInBranchyArgument &&
                                !ClrNullability.ContainsFunctionPointer(clrParameterType) &&
                                !TypeSymbol.ContainsFunctionPointer(boundArguments[argIndex].Type)
                        ) {
                        return nil
                    }
                }
                let sourceType = boundArguments[argIndex].Type
                var nativeTarget TypeSymbol? = ClrNullability.GetParameterTypeSymbol(parameter)
                if parameter.Member is MethodInfo targetMethod {
                    let methodTypeArgs = if !explicitMethodTypeArguments.IsDefaultOrEmpty {
                        ImmutableArray.CreateRange[TypeSymbol?](explicitMethodTypeArguments)
                    } else {
                        inferredMethodTypeArguments
                    }
                    if requireSubstitutedParameter && receiverType != nil {
                        nativeTarget = MemberLookup.GetClrMethodParameterTypeSymbol(
                            receiverType,
                            targetMethod,
                            parameter.Position,
                            methodTypeArgs
                        )
                    } else if MemberLookup.GetClrMethodParameterConversionTargetTypeSymbol(
                        receiverType,
                        targetMethod,
                        parameter.Position,
                        methodTypeArgs
                    ) is {} projectedTarget {
                        nativeTarget = projectedTarget
                    } else if receiverType != nil {
                        nativeTarget = MemberLookup.GetClrMethodParameterTypeSymbol(
                            receiverType,
                            targetMethod,
                            parameter.Position
                        )
                    }
                } else if parameter.Member is ConstructorInfo targetCtor {
                    let constructorReceiver = receiverType ??
                        (
                            if openGenericDefinition != nil && !symbolicTypeArguments.IsDefaultOrEmpty {
                                ImportedTypeSymbol.GetConstructed(
                                    targetCtor.DeclaringType,
                                    openGenericDefinition,
                                    symbolicTypeArguments
                                )
                            } else {
                                default(TypeSymbol?)
                            }
                        )
                    if constructorReceiver != nil {
                        nativeTarget = MemberLookup.GetClrMethodParameterTypeSymbol(
                            constructorReceiver,
                            targetCtor,
                            parameter.Position
                        )
                    }
                }
                if clrParameterType.IsByRef && nativeTarget is ByRefTypeSymbol byRefTarget {
                    nativeTarget = byRefTarget.PointeeType
                }
                if nativeTarget == nil {
                    return nil
                }
                let isExpandedParams = ClrOverloadResolution.IsParamsArrayParameter(parameter) &&
                    !ClrTypeUtilities.AreSame(parameter.ParameterType, clrParameterType)
                if isExpandedParams {
                    nativeTarget = VariadicCarriers.GetElementType(nativeTarget)
                } else if !parameter.ParameterType.IsByRef && ClrNullability.HasAllowNull(parameter) {
                    nativeTarget = NullabilityImportRule.ApplyAllowNullInput(nativeTarget)
                }
                if nativeTarget == nil {
                    return nil
                }
                if nativeConversions != nil && !clrParameterType.IsByRef && !isExpandedParams {
                    nativeTarget = nativeConversions.PreserveImportedGenericReferenceInput(
                        parameter,
                        sourceType,
                        nativeTarget
                    )
                }
                if requireSubstitutedParameter && nativeTarget == TypeSymbol.Error {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                if sourceType == TypeSymbol.Null && TypeSymbol.IsByRefLike(nativeTarget) {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                if allowExpressionTreeValueDiscard &&
                    !clrParameterType.IsByRef &&
                    boundArguments[argIndex] is BoundFunctionLiteralExpression{
                        Syntax: LambdaExpressionSyntax treeLambda
                    } &&
                    treeLambda.Body is not ParenthesizedExpressionSyntax &&
                    AssignmentTargetSyntaxFacts.IsCallResult(treeLambda.Body) &&
                    MemberLookup.TryGetExpressionTreeDelegateType(clrParameterType, out var treeDelegate) &&
                    MemberLookup.TryProjectErasedClrType(sourceType, out var sourceDelegate) &&
                    ClrOverloadResolution.ClassifyImplicit(treeDelegate, sourceDelegate) ==
                ClrOverloadResolution.ImplicitConversionKind.LambdaToVoidDelegate {
                    return ClrOverloadResolution.ImplicitConversionKind.LambdaToVoidDelegate
                }
                // Issue #6747: the candidate's builder supplies an async literal's task, so its natural
                // `Task[T]` says nothing about the candidate's task type or awaited type. Bind it against the
                // candidate whenever that return differs from the natural one.
                if !clrParameterType.IsByRef &&
                    LambdaBinder.TryGetFunctionLiteral(boundArguments[argIndex], out var asyncLiteral) &&
                    asyncLiteral.Function.IsAsync &&
                    asyncLiteral.Syntax is LambdaExpressionSyntax asyncLambda &&
                    asyncLiteral.FunctionType is FunctionTypeSymbol asyncSource &&
                    !TypeSymbol.ContainsTypeParameter(nativeTarget) &&
                    MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(nativeTarget, out var asyncTarget) &&
                    !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(nativeTarget, out _) &&
                    AsyncReturnTypeNormalizer.TryUnwrapTaskReturnType(asyncTarget.ReturnType, out _) &&
                    !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        asyncSource.ReturnType,
                        asyncTarget.ReturnType
                    ) &&
                    nativeConversions != nil {
                    return if nativeConversions.IsLambdaApplicableToTarget(
                        asyncLambda,
                        asyncTarget,
                        nativeTarget,
                        boundArguments[argIndex]
                    ) {
                        ClrOverloadResolution.ImplicitConversionKind.DelegateReturnCovariance
                    } else {
                        ClrOverloadResolution.ImplicitConversionKind.None
                    }
                }
                if !clrParameterType.IsByRef &&
                    nativeConversions?.TryClassifyNestedNilLambda(boundArguments[argIndex], nativeTarget, out _) is
                {} nestedApplicable {
                    return if nestedApplicable {
                        ClrOverloadResolution.ImplicitConversionKind.DelegateReturnCovariance
                    } else {
                        ClrOverloadResolution.ImplicitConversionKind.None
                    }
                }
                if !clrParameterType.IsByRef &&
                    nativeConversions != nil &&
                    nativeConversions.TryGetOpenNilLambda(
                        boundArguments[argIndex],
                        nativeTarget,
                        out var nilLambda,
                        out var nilTarget
                    ) {
                    if boundArguments[argIndex] is BoundFunctionLiteralExpression{
                        HasTargetIndependentNilReturns: true
                    } nilLiteral &&
                        nilLambda.Body is not BlockExpressionSyntax &&
                        !nilLiteral.Function.IsAsync &&
                        nativeConversions.TryClassifyNilLambdaResult(
                            nilLambda,
                            nilLiteral,
                            nilTarget,
                            nativeTarget
                        ) is {} applicable {
                        return if !applicable {
                            ClrOverloadResolution.ImplicitConversionKind.None
                        } else if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(nativeTarget, out _) {
                            ClrOverloadResolution.ImplicitConversionKind.DelegateReturnCovariance
                        } else {
                            ClrOverloadResolution.ImplicitConversionKind.MixedNilLambdaApplicability
                        }
                    }
                    return if nativeConversions.IsLambdaApplicableToTarget(
                        nilLambda,
                        nilTarget,
                        nativeTarget,
                        boundArguments[argIndex]
                    ) {
                        ClrOverloadResolution.ImplicitConversionKind.ContextualLambdaApplicability
                    } else {
                        ClrOverloadResolution.ImplicitConversionKind.None
                    }
                }
                if IsDeferredBranchyArgumentPlaceholder(boundArguments[argIndex], out _) {
                    return if parameter.Member is ConstructorInfo {
                        ClassifyDeferredBranches(boundArguments[argIndex], nativeTarget, nativeConversions)
                    } else {
                        ClassifyDeferredBranchyArgumentForClr(boundArguments[argIndex], nativeTarget, nativeConversions)
                    }
                }
                if sourceType != TypeSymbol.Error && TryGetUnifiedBranchySyntax(boundArguments[argIndex], out _) {
                    let alreadyImplicit = (
                        if nativeConversions != nil {
                            nativeConversions
                                .ClassifyArgumentConversion(boundArguments[argIndex], nativeTarget)
                                .IsImplicit
                        } else {
                            Conversion.Classify(sourceType, nativeTarget).IsImplicit
                        }
                    ) ||
                        IsImplicitConstantNarrowingArgument(boundArguments[argIndex], nativeTarget) ||
                        ConversionClassifier.HasUserDefinedImplicitConversionForTypes(sourceType, nativeTarget)
                    if !alreadyImplicit {
                        let unifiedBranchKind = ClassifyUnifiedBranchyArgumentForClr(
                            boundArguments[argIndex],
                            nativeTarget,
                            nativeConversions
                        )
                        if unifiedBranchKind != ClrOverloadResolution.ImplicitConversionKind.None {
                            return unifiedBranchKind
                        }
                    }
                }
                if nativeConversions != nil && NativeProtocolOperations.GetProtocol(nativeTarget) != nil {
                    return if nativeConversions.ClassifyArgumentConversion(sourceType, nativeTarget).IsImplicit {
                        if sourceType == nativeTarget {
                            ClrOverloadResolution.ImplicitConversionKind.Identity
                        } else {
                            ClrOverloadResolution.ImplicitConversionKind.Reference
                        }
                    } else {
                        ClrOverloadResolution.ImplicitConversionKind.None
                    }
                }
                if sourceType != TypeSymbol.Error &&
                    (
                        TypeSymbol.ContainsFunctionPointer(sourceType) ||
                            TypeSymbol.ContainsFunctionPointer(nativeTarget) ||
                            ClrNullability.ContainsFunctionPointer(clrParameterType)
                    ) {
                    let fpStandard = Conversion.ClassifyNonStructural(sourceType, nativeTarget)
                    if fpStandard.IsIdentity {
                        return ClrOverloadResolution.ImplicitConversionKind.Identity
                    }
                    if fpStandard.IsImplicit {
                        return if sourceType is StructSymbol and
                            {IsClass: false} or
                            EnumSymbol ||
                            sourceType.IsStatedNullable {
                            ClrOverloadResolution.ImplicitConversionKind.Boxing
                        } else {
                            ClrOverloadResolution.ImplicitConversionKind.Reference
                        }
                    }
                    return if DeclaresImplicitOperator(sourceType) &&
                        ConversionClassifier.HasUserDefinedImplicitConversionForTypes(sourceType, nativeTarget) {
                        ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
                    } else {
                        ClrOverloadResolution.ImplicitConversionKind.None
                    }
                }
                if ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(
                    boundArguments[argIndex],
                    nativeTarget
                ) {
                    return ClrOverloadResolution.ImplicitConversionKind.Reference
                }
                if nativeConversions?.CurrentFunction?.IsExpressionTreeBody == true &&
                    !clrParameterType.IsByRef &&
                    Conversion.OneDimensionalArrayElement(nativeTarget) is {} element &&
                    ConversionMetadataHelpers.IsObjectType(element.StripToBareShape()) &&
                    Conversion.OneDimensionalArrayElement(sourceType) != nil &&
                    !VariadicCarriers.IsExactArraySpanAlternative(sourceType, nativeTarget) &&
                    Conversion.ProvesNominalReference(sourceType, nativeTarget) {
                    return ClrOverloadResolution.ImplicitConversionKind.ExpressionTreeArrayReference
                }
                if !clrParameterType.IsByRef &&
                    !isExpandedParams &&
                    ClrOverloadResolution.IsParamsArrayParameter(parameter) &&
                    VariadicCarriers.CanUseClrParamsArrayView(sourceType, nativeTarget, parameter) {
                    return if VariadicCarriers.IsExactArraySpanAlternative(sourceType, nativeTarget) {
                        ClrOverloadResolution.ImplicitConversionKind.Identity
                    } else {
                        ClrOverloadResolution.ImplicitConversionKind.Reference
                    }
                }
                if !requireSubstitutedParameter &&
                    !clrParameterType.IsByRef &&
                    sourceType != TypeSymbol.Error &&
                    ConversionClassifier.IsContainerNullabilityRejection(sourceType, nativeTarget) {
                    return ClrOverloadResolution.ImplicitConversionKind.ContainerNullabilityMismatch
                }
                let bareNativeTarget = nativeTarget.StripReferenceNullability(deep: false)
                if !clrParameterType.IsByRef &&
                    VariadicCarriers.GetImplicitArraySpanOperand(sourceType, nativeTarget) != nil {
                    return ClassifyArrayToSpanCallArgument(nativeConversions, boundArguments, argIndex)
                }
                let targetIsArray = ConversionMetadataHelpers.IsAnyArrayType(bareNativeTarget)
                let sourceIsArray = ConversionMetadataHelpers.IsAnyArrayType(sourceType.StripToBareShape())
                let hasOpenSlot = TypeSymbol.ContainsTypeParameter(sourceType) ||
                    TypeSymbol.ContainsTypeParameter(nativeTarget)
                let ownerHasTypeArguments = receiverType != nil &&
                    Conversion.IsConstructedImportedReferenceTarget(receiverType)
                // Use the symbolic type when reflection erases a generic slot to object.
                let erasedNominalParameterSlot = !clrParameterType.IsByRef &&
                    (
                        parameter.Member is ConstructorInfo &&
                            (
                                bareNativeTarget is TypeParameterSymbol ||
                                    Conversion.IsReferenceLikeTarget(bareNativeTarget) ||
                                    Conversion.IsReferenceLikeTarget(sourceType.StripToBareShape())
                            ) ||
                            bareNativeTarget is TypeParameterSymbol &&
                            sourceType is FunctionTypeSymbol
                    ) &&
                    Conversion.NeedsSymbolicNominalProof(bareNativeTarget) &&
                    sourceType != TypeSymbol.Null &&
                    (
                        if isExpandedParams {
                            ClrNullability
                                .GetOpenParameterDefinition(parameter)
                                .ParameterType
                                .GetElementType()
                                ?.IsGenericParameter == true
                        } else {
                            ClrNullability.GetOpenParameterDefinition(parameter).ParameterType.IsGenericParameter
                        }
                    )
                // Compare signatures by type symbols when reflection erases a slot.
                if !clrParameterType.IsByRef &&
                    sourceType is FunctionTypeSymbol sourceSignature &&
                    ClrTypeUtilities.IsDelegateType(clrParameterType) &&
                    MemberLookup.TryGetDelegateFunctionTypeFromSymbol(bareNativeTarget, out var slotSignature) &&
                    (
                        TypeSymbol.ContainsTypeParameter(slotSignature) ||
                            slotSignature.ParameterTypes.Add(slotSignature.ReturnType).Any(ContainsErasedCollection) ||
                            Conversion.NeedsSymbolicNominalProof(slotSignature) &&
                            !LambdaBinder.TryGetFunctionLiteral(boundArguments[argIndex], out _) &&
                            !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceSignature, slotSignature)
                    ) {
                    // Delegate variance is a reference conversion: it is better than a conversion to `object`.
                    let usesVariance = !LambdaBinder.TryGetFunctionLiteral(boundArguments[argIndex], out _) &&
                        !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceSignature, slotSignature)
                    // A stored function with a result is not a void delegate.
                    if !LambdaBinder.TryGetFunctionLiteral(boundArguments[argIndex], out _) &&
                        FunctionTypeSymbol.IsVoidReturn(sourceSignature.ReturnType) !=
                    FunctionTypeSymbol.IsVoidReturn(slotSignature.ReturnType) {
                        return ClrOverloadResolution.ImplicitConversionKind.None
                    }
                    if nativeConversions
                        ?.ClassifyArgumentConversion(boundArguments[argIndex], nativeTarget)
                        .IsImplicit == true {
                        if usesVariance {
                            return if MemberLookup.TryProjectErasedClrType(sourceSignature, out var sourceClr) &&
                                ClrTypeUtilities.AreSame(sourceClr, clrParameterType) {
                                ClrOverloadResolution.ImplicitConversionKind.Identity
                            } else {
                                ClrOverloadResolution.ImplicitConversionKind.Reference
                            }
                        }
                        return if TypeSymbol.ContainsTypeParameter(slotSignature) &&
                            MemberLookup.IsNaturalStructuralDelegateTarget(sourceSignature, bareNativeTarget) {
                            ClrOverloadResolution.ImplicitConversionKind.Identity
                        } else {
                            ClrOverloadResolution.ImplicitConversionKind.DelegateStructuralMatch
                        }
                    }
                    if TypeSymbol.ContainsTypeParameter(slotSignature) || usesVariance {
                        return ClassifySubstitutedCallArgument(
                            boundArguments[argIndex],
                            nativeTarget,
                            nativeConversions
                        )
                    }
                }
                // A fixed delegate result can contextually convert the literal body, even when
                // the natural delegate signature has no CLR conversion (e.g. int32 to uint8).
                if !explicitMethodTypeArguments.IsDefaultOrEmpty &&
                    !clrParameterType.IsByRef &&
                    nativeConversions != nil &&
                    boundArguments[argIndex] is BoundFunctionLiteralExpression{
                        Syntax: LambdaExpressionSyntax
                    } literal &&
                    !literal.Function.IsAsync &&
                    sourceType is FunctionTypeSymbol naturalSignature &&
                    !FunctionTypeSymbol.IsVoidReturn(naturalSignature.ReturnType) &&
                    naturalSignature.ReturnType != TypeSymbol.Never &&
                    MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(bareNativeTarget, out var fixedSignature) &&
                    !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(
                        naturalSignature.ReturnType,
                        fixedSignature.ReturnType
                    ) &&
                    (
                        !MemberLookupHandleQueries.TryGetLegacyClrType(naturalSignature, out var naturalClr) ||
                            Conversion.NeedsSymbolicNominalProof(naturalSignature) ||
                            !ClrOverloadResolution.HasOrdinaryLambdaConversion(clrParameterType, naturalClr)
                    ) &&
                    nativeConversions.HasConvertibleBoundLambdaReturns(
                        literal,
                        naturalSignature,
                        fixedSignature,
                        nativeTarget
                    ) {
                    return ClrOverloadResolution.ImplicitConversionKind.ExplicitLambdaBodyApplicability
                }
                if (
                    requireSubstitutedParameter ||
                        erasedNominalParameterSlot ||
                        (
                            (targetIsArray || Conversion.IsConstructedImportedReferenceTarget(bareNativeTarget)) &&
                                !(
                                    boundArguments[argIndex] is BoundMethodGroupExpression or
                                        BoundClrMethodGroupExpression
                                ) &&
                                !LambdaBinder.TryGetFunctionLiteral(boundArguments[argIndex], out _) &&
                                (
                                    parameter.Member is not ConstructorInfo ||
                                        Conversion.NeedsSymbolicNominalProof(sourceType)
                                ) &&
                                sourceType.StripToBareShape() is not StructSymbol &&
                                !Conversion.IsRejectedFixedArrayShapeMismatch(sourceType, nativeTarget) &&
                                !ChannelTypeSymbol.TryGetChannelShape(sourceType, out _, out _, out _) &&
                                sourceType.StripToBareShape() is not MapTypeSymbol &&
                                (
                                    hasOpenSlot ||
                                        (sourceIsArray && ownerHasTypeArguments) ||
                                        (
                                            targetIsArray &&
                                                !ClrNullability
                                                    .GetOpenParameterDefinition(parameter)
                                                    .ParameterType
                                                    .ContainsGenericParameters
                                        )
                                )
                        )
                ) &&
                    (RequiresSymbolicCallSlot(sourceType) || RequiresSymbolicCallSlot(nativeTarget)) &&
                    sourceType != TypeSymbol.Error &&
                    !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(boundArguments[argIndex]) {
                    return ClassifySubstitutedCallArgument(boundArguments[argIndex], nativeTarget, nativeConversions)
                }
                // Issue #4321 / #6311: let valid covariant overloads (such as `string.Join(string?, IEnumerable<string?>)`)
                // beat an incompatible invariant container or wrong-result operator overload while still resolving a
                // sole mismatched overload so argument lowering reports GS0154.
                if !clrParameterType.IsByRef && sourceType != TypeSymbol.Error {
                    if requireSubstitutedParameter &&
                        ConversionClassifier.IsContainerNullabilityRejection(sourceType, nativeTarget) {
                        return ClrOverloadResolution.ImplicitConversionKind.ContainerNullabilityMismatch
                    }
                    if ConversionClassifier.IsUserDefinedImplicitConversionNullabilityRejection(
                        sourceType,
                        nativeTarget
                    ) {
                        return ClrOverloadResolution.ImplicitConversionKind.UserDefinedConversionNullabilityMismatch
                    }
                }

                // A CLR erasure can invent identity just as it can hide a valid conversion.
                // Function arguments retain the contextual delegate classifier's return-conversion rank.
                if !clrParameterType.IsByRef &&
                    sourceType is not FunctionTypeSymbol &&
                    TypeSymbol.ContainsSameCompilationUserType(sourceType) {
                    let symbolicConversion = Conversion.ClassifyNonStructural(sourceType, nativeTarget)
                    if TypeSymbol.ContainsSameCompilationUserType(nativeTarget) {
                        // Explicit and inferred closures can use different CLR surrogates for the same nominal slot.
                        if symbolicConversion.IsIdentity ||
                            (
                                TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(sourceType, nativeTarget) &&
                                    (
                                        symbolicConversion.IsImplicit ||
                                            Conversion.CanUseObliviousClrArgumentView(sourceType, nativeTarget)
                                    )
                            ) {
                            return ClrOverloadResolution.ImplicitConversionKind.Identity
                        }
                        if symbolicConversion.IsImplicit {
                            return if Conversion.IsReferenceLikeTarget(sourceType.StripToBareShape()) {
                                ClrOverloadResolution.ImplicitConversionKind.Reference
                            } else {
                                ClrOverloadResolution.ImplicitConversionKind.Boxing
                            }
                        }
                    }
                    if isExpandedParams &&
                        bareNativeTarget is StructSymbol &&
                        !symbolicConversion.IsImplicit &&
                        !(
                            nativeConversions
                                ?.ClassifyArgumentConversion(boundArguments[argIndex], nativeTarget)
                                .IsImplicit ??
                                false
                        ) &&
                        !ConversionClassifier.HasUserDefinedImplicitConversionForTypes(sourceType, nativeTarget) {
                        return ClrOverloadResolution.ImplicitConversionKind.SymbolicConversionMismatch
                    }
                    if Conversion.RequiresSymbolicTypeArgumentIdentity(sourceType) &&
                        (
                            !bareNativeTarget.ConstructedTypeArguments.IsDefaultOrEmpty ||
                                ConversionMetadataHelpers.IsAnyArrayType(bareNativeTarget)
                        ) &&
                        !TypeSymbol.ContainsTypeParameter(nativeTarget) &&
                        !symbolicConversion.IsImplicit &&
                        !Conversion.HasClrArgumentRuntimeRelation(sourceType, nativeTarget) &&
                        !ConversionClassifier.HasUserDefinedImplicitConversionForTypes(sourceType, nativeTarget) {
                        return ClrOverloadResolution.ImplicitConversionKind.None
                    }
                }
                if sourceType != TypeSymbol.Error &&
                    UnionTypeOperations.TryGetUnionType(nativeTarget, out _, out _, out _, out _) &&
                    !Conversion.ClassifyNonStructural(sourceType, nativeTarget).IsImplicit &&
                    !Conversion.ClassifyNonStructural(sourceType, nativeTarget.StripToBareShape()).IsImplicit {
                    // Applicable implicit operators take precedence over union conversions, including ambiguous union cases (#6366).
                    if ConversionClassifier.HasUserDefinedOperatorForTypes(
                        sourceType,
                        nativeTarget,
                        allowExplicit: false
                    ) {
                        return ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
                    }
                    if UnionTypeOperations.TryResolveUnionConversion(
                        sourceType,
                        nativeTarget,
                        boundArguments[argIndex],
                        out _,
                        out var unionStatus,
                        out _,
                        out _,
                        out _
                    ) &&
                        unionStatus == UnionConversionStatus.Unique {
                        return ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
                    }
                    if unionStatus == UnionConversionStatus.Ambiguous {
                        return ClrOverloadResolution.ImplicitConversionKind.None
                    }
                }
                if CallBindingHandleQueries.HasConcreteClrBacking(sourceType) ||
                    !TypeSymbol.ContainsSameCompilationUserType(sourceType) ||
                    !DeclaresImplicitOperator(sourceType) {
                    return nil
                }
                // Issue #6311: built-in shapes remain bare-checked for CLR applicability,
                // while user-defined operators validate their result against `nativeTarget`.
                let bareTarget = nativeTarget.StripToBareShape()
                let standard = Conversion.ClassifyNonStructural(sourceType, bareTarget)
                if standard.IsIdentity {
                    return ClrOverloadResolution.ImplicitConversionKind.Identity
                }
                if standard.IsImplicit {
                    return if sourceType is StructSymbol and
                        {IsClass: false} or
                        EnumSymbol ||
                        sourceType.IsStatedNullable {
                        ClrOverloadResolution.ImplicitConversionKind.Boxing
                    } else {
                        ClrOverloadResolution.ImplicitConversionKind.Reference
                    }
                }
                let hasUserDefined = ConversionClassifier.HasUserDefinedImplicitConversionForTypes(
                    sourceType,
                    nativeTarget
                )
                // Lifted symbolic operators are not yet materialized by CLR
                // argument lowering, so they must remain inapplicable here.
                return if sourceType.IsValueTypeNullable && bareTarget.IsValueTypeNullable && hasUserDefined {
                    ClrOverloadResolution.ImplicitConversionKind.None
                } else {
                    (
                        if hasUserDefined {
                            ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
                        } else {
                            nil
                        }
                    )
                }
            }
        }

        private func ContainsErasedCollection(type TypeSymbol) bool {
            let bare = type.StripToBareShape()
            if !Conversion.NeedsSymbolicNominalProof(bare) {
                return false
            }
            return bare is MapTypeSymbol or
                ChannelTypeSymbol or
                SliceTypeSymbol or
                ArrayTypeSymbol ||
                TypeSymbol.GetWrappedTypes(bare).Any(ContainsErasedCollection)
        }

        private func ClassifyArrayToSpanCallArgument(
            nativeConversions ConversionClassifier?,
            arguments IReadOnlyList[BoundExpression],
            sourceIndex int32
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            let function = nativeConversions?.CurrentFunction
            if function?.IsExpressionTreeBody == true {
                return ClrOverloadResolution.ImplicitConversionKind.None
            }
            for var i = sourceIndex + 1; i < arguments.Count; i++ {
                let argument = arguments[i]
                let canSuspend = function != nil && !LockRegions.IsBlockingSyntaxRegion(argument.Syntax)
                if AsyncBoundTreeQueries.HasSuspension(argument, canSuspend && function?.IsAsyncOrSuspending == true) ||
                    (
                        canSuspend &&
                            function is {} owner &&
                            !owner.IsAsyncOrSuspending &&
                            SuspensionInference.DirectArgumentInfersSuspension(
                                owner,
                                argument,
                                nativeConversions?.EntryPoint,
                                nativeConversions?.IsInScopeBody == true
                            )
                    ) {
                    return ClrOverloadResolution.ImplicitConversionKind.ArrayToSpanBeforeSuspension
                }
            }
            return ClrOverloadResolution.ImplicitConversionKind.ArrayToSpan
        }

        private func RequiresSymbolicCallSlot(type TypeSymbol) bool ->
        TypeSymbol.ContainsTypeParameter(type) || TypeSymbol.ContainsSameCompilationUserType(type)

        private func ClassifySubstitutedCallArgument(
            argument BoundExpression,
            target TypeSymbol,
            conversions ConversionClassifier?
        ) ClrOverloadResolution
            .ImplicitConversionKind {
            let source = argument.Type
            let conversion = conversions?.ClassifyArgumentConversion(argument, target) ??
                Conversion.Classify(source, target)
            if conversion.IsImplicit &&
                ChannelTypeSymbol.TryGetChannelShape(source, out _, out _, out _) &&
                ChannelTypeSymbol.TryGetChannelShape(target, out _, out _, out _) &&
                !TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) {
                return ClrOverloadResolution.ImplicitConversionKind.Reference
            }
            if conversion.IsIdentity {
                return if TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(source, target) {
                    ClrOverloadResolution.ImplicitConversionKind.Identity
                } else {
                    ClrOverloadResolution.ImplicitConversionKind.None
                }
            }
            if conversion.IsImplicit {
                if conversion.IsStructuralProjection {
                    return ClrOverloadResolution.ImplicitConversionKind.StructuralProjection
                }
                let referenceTarget = target.StripReferenceNullability(deep: false)
                if Conversion.OneDimensionalArrayElement(source) is {} element &&
                    Conversion.IsInterfaceLikeType(referenceTarget) &&
                    !Conversion.ArrayElementConvertsToInterfaceSymbolically(
                        element,
                        referenceTarget,
                        nominalOnly: true
                    ) {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                if Conversion.IsReferenceLikeTarget(source.StripToBareShape()) &&
                    !ConversionMetadataHelpers.GetElementPositions(referenceTarget).IsDefaultOrEmpty &&
                    !Conversion.ProvesNominalReference(source, referenceTarget) &&
                    !Conversion.HasClrArgumentRuntimeRelation(source, referenceTarget) &&
                    argument is not BoundFunctionLiteralExpression {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                let boxedSource = if ConversionMetadataHelpers.TryGetValueNullableUnderlying(
                    source,
                    out var underlying
                ) {
                    underlying
                } else {
                    source
                }
                if ConversionMetadataHelpers.IsValueType(boxedSource) &&
                    Conversion.IsInterfaceLikeType(referenceTarget) &&
                    Conversion.IsConstructedImportedReferenceTarget(referenceTarget) &&
                    !Conversion.TryClassifyConstructedImportedReferenceConversion(
                        boxedSource,
                        referenceTarget,
                        nominalOnly: true
                    ) &&
                    boxedSource.StripToBareShape() is not StructSymbol {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                if target.IsValueTypeNullable && !source.IsValueTypeNullable {
                    return ClrOverloadResolution.ImplicitConversionKind.NullableWrap
                }
                if !ConversionMetadataHelpers.IsValueType(target) &&
                    (
                        ConversionMetadataHelpers.IsValueType(source) ||
                            source.StripToBareShape() is TypeParameterSymbol
                    ) {
                    return ClrOverloadResolution.ImplicitConversionKind.Boxing
                }
                return ClrOverloadResolution.ImplicitConversionKind.Reference
            }
            let arrayTarget = target.StripReferenceNullability(deep: false)
            if Conversion.CanUseObliviousClrArgumentView(source, target) {
                return ClrOverloadResolution.ImplicitConversionKind.Reference
            }
            if Conversion.IsCovariantArrayUpcast(source, arrayTarget) &&
                Conversion.OneDimensionalArrayElement(source) is {} sourceElement &&
                Conversion.OneDimensionalArrayElement(arrayTarget) is {} targetElement &&
                Conversion.ProvesNominalReference(sourceElement, targetElement) {
                return ClrOverloadResolution.ImplicitConversionKind.Reference
            }
            if conversions != nil &&
                argument.Syntax is ExpressionSyntax syntax &&
                OverloadResolver.GetLambdaArgumentSyntax(syntax) is {} lambda &&
                MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(target, out var signature) &&
                conversions.IsLambdaApplicableToTarget(lambda, signature, target, argument) {
                return ClrOverloadResolution.ImplicitConversionKind.DelegateStructuralMatch
            }
            if IsImplicitConstantNarrowingArgument(argument, target) {
                return ClrOverloadResolution.ImplicitConversionKind.ConstantNarrowing
            }
            if conversions?.CanApplyUserDefinedImplicitArgumentConversion(argument, target) == true {
                return ClrOverloadResolution.ImplicitConversionKind.UserDefinedImplicit
            }
            return ClrOverloadResolution.ImplicitConversionKind.None
        }

        internal func TryResolveSymbolicByRefParameterPointee(
            parameter ParameterInfo,
            receiverType TypeSymbol?,
            openGenericDefinition Type? = nil,
            symbolicTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
            explicitMethodTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
            inferredMethodTypeArguments ImmutableArray[TypeSymbol?] = default(ImmutableArray[TypeSymbol?])
        ) TypeSymbol? {
            var openDef = openGenericDefinition
            var declaringTypeArgs = symbolicTypeArguments
            if (openDef == nil || declaringTypeArgs.IsDefaultOrEmpty) &&
                receiverType != nil &&
                MemberLookup.GetProjectionReceiverImportedType(receiverType) is ImportedTypeSymbol importedReceiver &&
                importedReceiver.OpenDefinition != nil &&
                !importedReceiver.TypeArguments.IsDefaultOrEmpty &&
                parameter.Member?.DeclaringType is {} declaringType &&
                MemberLookup.TryGetSymbolicDeclaringContext(
                    importedReceiver,
                    declaringType,
                    out var resolvedOpenDef,
                    out var resolvedDeclaringArgs
                ) &&
                resolvedOpenDef != nil &&
                !resolvedDeclaringArgs.IsDefaultOrEmpty {
                openDef = resolvedOpenDef
                declaringTypeArgs = resolvedDeclaringArgs
            }
            if parameter.Member is ConstructorInfo ctor {
                return ResolveConstructorParameterPointeeType(ctor, parameter.Position, openDef, declaringTypeArgs)
            }
            if parameter.Member is not MethodInfo method {
                return nil
            }
            let nullableMethodTypeArgs = if !explicitMethodTypeArguments.IsDefaultOrEmpty {
                ImmutableArray.CreateRange[TypeSymbol?](explicitMethodTypeArguments)
            } else {
                inferredMethodTypeArguments
            }
            if openDef != nil && !declaringTypeArgs.IsDefaultOrEmpty {
                var openMethod MethodInfo? = nil
                for candidate in openDef.GetMethods(
                    BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
                ) {
                    if candidate.MetadataToken == method.MetadataToken && candidate.Module == method.Module {
                        openMethod = candidate
                        break
                    }
                }
                if openMethod == nil {
                    return nil
                }
                let openParams = openMethod.GetParameters()
                if uint32(parameter.Position) >= uint32(openParams.Length) ||
                    !openParams[parameter.Position].ParameterType.IsByRef ||
                    !openParams[parameter.Position].ParameterType.ContainsGenericParameters {
                    return nil
                }
                if MentionsUnresolvedMethodGenericParameter(
                    openParams[parameter.Position].ParameterType,
                    nullableMethodTypeArgs
                ) {
                    return nil
                }
                if !nullableMethodTypeArgs.IsDefaultOrEmpty &&
                    openMethod.GetGenericArguments().Length != nullableMethodTypeArgs.Length {
                    return nil
                }
                return ByRefStorageMatching.PreserveNominalClrPointeeType(
                    openParams[parameter.Position].ParameterType,
                    MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                        openParams[parameter.Position],
                        openDef,
                        declaringTypeArgs,
                        if nullableMethodTypeArgs.IsDefaultOrEmpty { default(MethodInfo?) } else { openMethod },
                        nullableMethodTypeArgs
                    )
                )
            }
            if !nullableMethodTypeArgs.IsDefaultOrEmpty && method.IsGenericMethod {
                let openMethod = if method.IsGenericMethodDefinition {
                    method
                } else {
                    method.GetGenericMethodDefinition()
                }
                if openMethod.GetGenericArguments().Length != nullableMethodTypeArgs.Length {
                    return nil
                }
                let openParams = openMethod.GetParameters()
                if uint32(parameter.Position) >= uint32(openParams.Length) ||
                    !openParams[parameter.Position].ParameterType.IsByRef ||
                    !openParams[parameter.Position].ParameterType.ContainsGenericParameters ||
                    MentionsUnresolvedMethodGenericParameter(
                        openParams[parameter.Position].ParameterType,
                        nullableMethodTypeArgs
                    ) {
                    return nil
                }
                return ByRefStorageMatching.PreserveNominalClrPointeeType(
                    openParams[parameter.Position].ParameterType,
                    MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                        openParams[parameter.Position],
                        openDefinition: nil,
                        ImmutableArray[TypeSymbol].Empty,
                        openMethod,
                        nullableMethodTypeArgs
                    )
                )
            }
            return nil
        }

        private func MentionsUnresolvedMethodGenericParameter(
            type Type?,
            methodTypeArguments ImmutableArray[TypeSymbol?]
        ) bool {
            if type == nil {
                return false
            }
            if type.IsGenericParameter {
                if type.DeclaringMethod == nil {
                    return false
                }
                let position = type.GenericParameterPosition
                return methodTypeArguments.IsDefaultOrEmpty ||
                    uint32(position) >= uint32(methodTypeArguments.Length) ||
                    methodTypeArguments[position] == nil
            }
            if type.HasElementType {
                return MentionsUnresolvedMethodGenericParameter(type.GetElementType(), methodTypeArguments)
            }
            if type.IsGenericType {
                for argument in type.GetGenericArguments() {
                    if MentionsUnresolvedMethodGenericParameter(argument, methodTypeArguments) {
                        return true
                    }
                }
            }
            return false
        }

        // ADR-0148: imported overload resolution works on CLR Type surrogates and
        // cannot see a G# argument's symbolic public shape. Supply that context as
        // a call-local applicability callback; by-ref parameters remain excluded.
        internal func MakeStructuralProjectionArgumentCheck(
            boundArguments IReadOnlyList[BoundExpression]?,
            argumentOffset int32 = 0,
            nativeConversions ConversionClassifier? = nil
        )((int32, Type) -> bool)? {
            if boundArguments == nil {
                return nil
            }
            return (index int32, clrParameterType Type?) -> {
                let argIndex = index - argumentOffset
                if argIndex < 0 ||
                    argIndex >= boundArguments.Count ||
                    clrParameterType == nil ||
                    clrParameterType.IsByRef ||
                    ClrNullability.ContainsFunctionPointer(clrParameterType) ||
                    clrParameterType.IsPointer {
                    return false
                }
                let sourceType = boundArguments[argIndex].Type
                let targetType = TypeSymbol.FromClrTypeWithoutNullability(
                    clrParameterType,
                    NullabilityFreeReason.IdentityComparison
                )
                if NativeProtocolOperations.GetProtocol(targetType) != nil {
                    return nativeConversions?.ClassifyArgumentConversion(sourceType, targetType).IsImplicit == true
                }
                return Conversion.ClassifyNonStructural(sourceType, targetType).IsImplicit ||
                    ConversionClassifier.CanConvertFunctionLiteralReturnWithUserDefinedImplicitConversion(
                        boundArguments[argIndex],
                        targetType
                    ) ||
                    nativeConversions?.RequiresRuntimeDelegateReturnValidation(
                        boundArguments[argIndex],
                        targetType,
                        out _
                    ) == true ||
                    (
                        sourceType is StructSymbol{IsClass: false} userStruct &&
                            clrParameterType.IsInterface &&
                            UserClassImplementsInterface(userStruct, clrParameterType)
                    ) ||
                    StructuralProjectionPlanner.CanProject(sourceType, targetType) ||
                    IsApplicableIgnoringReferenceNullability(sourceType, targetType)
            }
        }

        // Issue #3989: the SUBTRACTIVE twin of the callback above. Applicability
        // ranks imported candidates on CLR shapes, and an element declared in the
        // current compilation (or an in-scope type parameter) has none:
        // `MemberLookup.TryProjectErasedClrType` presents `Pair` as
        // `System.Object`, so a `List[Pair]` argument arrives as `List<object>`
        // and matches a parameter that GENUINELY is `List<object>` by identity. At
        // the erased level the two are indistinguishable — which is the whole
        // point of the erasure, and is what lets `[]Pair{…}.Count()` reach LINQ —
        // so applicability has to get a second opinion from the one layer that can
        // still see the real types.
        //
        // This callback is that opinion: given the source-argument index and the
        // candidate's CLOSED parameter type, it reports whether the argument's REAL
        // type has no conversion to that parameter at all. `ClrOverloadResolution`
        // asks it only at a slot that could NOT have acquired its `object` by
        // erasure (`IsErasedGenericParameterSlot`), so an inferred generic slot —
        // `Count[TSource](IEnumerable[TSource])`, `M[T](List[T])` — is never
        // second-guessed and keeps binding exactly as before.
        //
        // Three narrowings keep this off every path it has no business on:
        // an argument whose own shape was not erased cannot have matched by
        // accident; a top-level `object` parameter accepts everything anyway, and
        // the unsound match is always an erased `object` standing in a NESTED
        // position; and EXISTING — not merely IMPLICIT — is the bar, mirroring
        // `ConversionClassifier.BindClrParameterConversions`, which re-binds CLR
        // arguments with `allowExplicit: true` and would therefore accept an
        // explicit conversion this check must not have already refused. No measured
        // row turns on that distinction after the first two narrowings; it is the
        // permissive choice, taken so this check can only ever remove a candidate
        // the layer below could not have emitted anyway.
        //
        // What is left is exactly the pair that has NOTHING to emit, which before
        // this check was pushed raw: ILVerify StackUnexpected, and at run time a
        // hard failure (a `[]Pair` reaching a genuine `IEnumerable<object>`
        // parameter throws `EntryPointNotFoundException` from inside the callee,
        // because CLR variance does not reach a value-type element).
        internal func MakeErasedArgumentMismatchCheck(
            boundArguments IReadOnlyList[BoundExpression]?,
            argumentOffset int32 = 0
        )((int32, Type) -> bool)? {
            if boundArguments == nil {
                return nil
            }
            return (index int32, clrParameterType Type) -> {
                let argIndex = index - argumentOffset
                return argIndex >= 0 &&
                    argIndex < boundArguments.Count &&
                    IsErasedArgumentApplicabilityMismatch(boundArguments[argIndex].Type, clrParameterType)
            }
        }

        // Issue #4026 (review finding): the PRECISE form of the erased-slot
        // question, for a call that supplied explicit type arguments.
        //
        // The genuineness flags answer it per SLOT — "did this call pin every
        // method type parameter this parameter mentions with a type that has a CLR
        // identity of its own?" — and that is exact only when the answer is all-or-
        // nothing. `TakeMap[ImportedBase, Derived](map[Derived, Derived]{})` pins
        // `K` genuinely and `V` not, so the slot stays "possibly erased" and the
        // GENUINE invariant `K` mismatch is waived along with it: the MethodSpec is
        // emitted over `Dictionary<ImportedBase, Derived>` while a
        // `Dictionary<Derived, Derived>` is pushed, ILVerify `StackUnexpected`. No
        // CLR-level correlation can see this — the argument's erased key is
        // `ImportedBase`, which is exactly what the pin says — so the question has
        // to be asked on the REAL symbols.
        //
        // This callback asks it: substitute the call's own type-argument SYMBOLS
        // into the candidate's OPEN parameter, giving the parameter type the
        // emitted MethodSpec will actually have, and report whether the argument's
        // REAL type has no conversion to it. Asked at the slot, never inside
        // another callback, so the #3989 exemption still governs which slots it is
        // asked about at all.
        //
        // It declines to answer wherever it cannot see the whole picture, because a
        // wrong "no conversion" removes a candidate that binds today:
        //   - a lambda / arrow argument, whose delegate conversion is decided by
        //     machinery this classifier does not model — and which is the
        //     `Task.ContinueWith[TResult](Func[Task, TResult])` shape that broke a
        //     per-position rewrite of the erasure gate twice already (#4004, #4019);
        //   - a member of a CONSTRUCTED generic type, whose parameter also mentions
        //     type-LEVEL parameters this vector says nothing about;
        //   - a params-expanded or by-ref slot, and any substitution that leaves a
        //     type parameter behind.
        internal func MakeExplicitTypeArgumentMismatchCheck(
            boundArguments IReadOnlyList[BoundExpression]?,
            typeArgSymbols ImmutableArray[TypeSymbol],
            argumentOffset int32 = 0
        )((int32, MethodBase) -> bool)? {
            if boundArguments == nil || typeArgSymbols.IsDefaultOrEmpty {
                return nil
            }
            // Only the MIXED list has anything for this check to say. When every
            // type argument is genuine the per-slot flags already answer exactly
            // (the slot is not erased, and the established #3989/#4006 verdict on
            // the CLR shapes governs); when NONE is, the call is the ordinary
            // erasure the flags exempt and this check must stay silent — asking
            // `Conversion` there refuses calls that bind today, because a symbolic
            // comparison does not model G# function types meeting imported delegate
            // shapes inside a constructed generic
            // (`Base.Make[Derived](List[((Derived) -> void)])`,
            // `Issue2857ExplicitGenericLambdaProjectReferenceEmitTests`, measured).
            // So this fires only where one position is genuinely pinned beside one
            // that is not, which is precisely the gap the per-slot flag leaves.
            var anyGenuine = false
            var anySurrogate = false
            for typeArgument in typeArgSymbols {
                if typeArgument != nil &&
                    !TypeSymbol.ContainsSameCompilationUserType(typeArgument) &&
                    !TypeSymbol.ContainsTypeParameter(typeArgument) {
                    anyGenuine = true
                } else {
                    anySurrogate = true
                }
            }
            if !anyGenuine || !anySurrogate {
                return nil
            }
            let nullableTypeArgSymbols = ImmutableArray.CreateRange(
                typeArgSymbols,
                (symbol TypeSymbol) -> cast[TypeSymbol?](symbol)
            )
            return (index int32, rawCandidate MethodBase) -> {
                let argIndex = index - argumentOffset
                if argIndex < 0 ||
                    argIndex >= boundArguments.Count ||
                    boundArguments[argIndex].Type is not{} argumentType ||
                    argumentType is FunctionTypeSymbol ||
                    rawCandidate is not MethodInfo candidate ||
                    candidate.DeclaringType is {IsGenericType: true} {
                    return false
                }
                let openMethod MethodInfo? = if candidate.IsGenericMethodDefinition {
                    candidate
                } else {
                    (
                        if candidate.IsGenericMethod {
                            candidate.GetGenericMethodDefinition()
                        } else {
                            default(MethodInfo?)
                        }
                    )
                }
                if openMethod == nil || openMethod.GetGenericArguments().Length != nullableTypeArgSymbols.Length {
                    return false
                }
                let parameters = openMethod.GetParameters()
                if index >= parameters.Length || parameters[index].ParameterType.IsByRef {
                    return false
                }
                let realParameter TypeSymbol? = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                    parameters[index],
                    openDefinition: nil,
                    typeArguments: ImmutableArray[TypeSymbol].Empty,
                    openMethod: openMethod,
                    methodTypeArguments: nullableTypeArgSymbols
                )
                if realParameter == nil ||
                    object.ReferenceEquals(realParameter, TypeSymbol.Error) ||
                    TypeSymbol.ContainsTypeParameter(realParameter) {
                    return false
                }
                return !Conversion.Classify(argumentType, realParameter).Exists
            }
        }

        /// Issue #7475: the form of the check for an imported extension's `this` parameter.
        /// C# converts a receiver only implicitly, so an explicit conversion does not make the
        /// candidate applicable. Without this, a `map[string, () -> S]` reached a
        /// `KeyValuePair<string, Func<object>>` sequence and threw at run time.
        /// @param receiverType The receiver's real (symbolic) type.
        /// @param clrParameterType The candidate's closed `this` parameter type.
        /// @returns True when the erased match is spurious.
        internal func IsErasedReceiverApplicabilityMismatch(
            receiverType TypeSymbol?,
            clrParameterType Type?
        ) bool -> IsErasedArgumentApplicabilityMismatch(receiverType, clrParameterType, isReceiver: true)

        /// Issue #7475: a generic `this` parameter is an erased slot, which the check above
        /// exempts. It can still require a shape that the receiver does not have: a fixed nested
        /// shape, as in `KeyValuePair<K, Func<object>>`, or a type argument that the call states
        /// or that another argument also reaches, as in `Concat[T](IEnumerable<T>, IEnumerable<T>)`.
        /// This method compares the receiver with that parameter after inference.
        /// @param receiverType The receiver's real (symbolic) type.
        /// @param method The selected extension method.
        /// @param symbolicTypeArgs The inferred symbolic method type arguments.
        /// @param hasExplicitTypeArgs Whether the call states its type arguments.
        /// @returns The real `this` parameter type that the receiver does not convert to, or `null`.
        internal func FindErasedGenericReceiverMismatch(
            receiverType TypeSymbol,
            method MethodInfo,
            symbolicTypeArgs ImmutableArray[TypeSymbol?],
            hasExplicitTypeArgs bool
        ) TypeSymbol? {
            if !method.IsGenericMethod ||
                (
                    !TypeSymbol.ContainsTypeParameter(receiverType) &&
                        !TypeSymbol.ContainsSameCompilationUserType(receiverType)
                ) {
                return nil
            }
            // Inference records a symbol only where the closed CLR type argument is not the real one.
            let typeArguments = MemberLookup.MergeSymbolicAndClosedMethodTypeArgs(method, symbolicTypeArgs)
            if typeArguments.IsDefaultOrEmpty {
                return nil
            }
            let openMethod = if method.IsGenericMethodDefinition { method } else { method.GetGenericMethodDefinition() }
            let parameters = openMethod.GetParameters()
            if parameters.Length == 0 ||
                parameters[0].ParameterType.IsByRef ||
                (
                    !hasExplicitTypeArgs &&
                        !SharesGenericParameter(parameters) &&
                        !ContainsFixedErasureSurrogate(
                            parameters[0].ParameterType,
                            CollectErasureSurrogates(receiverType)
                        )
                ) {
                return nil
            }
            let realParameter TypeSymbol? = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                parameters[0],
                openDefinition: nil,
                typeArguments: ImmutableArray[TypeSymbol].Empty,
                openMethod: openMethod,
                methodTypeArguments: typeArguments
            )
            return if realParameter == nil ||
                object.ReferenceEquals(realParameter, TypeSymbol.Error) ||
                ReceiverOrArgumentApplies(receiverType, realParameter, isReceiver: true) {
                nil
            } else {
                realParameter
            }
        }

        /// Issue #7475: whether a later parameter names a method type parameter of the `this` parameter.
        private func SharesGenericParameter(parameters []ParameterInfo) bool {
            let receiverParameters = HashSet[int32]()
            CollectMethodParameterPositions(parameters[0].ParameterType, receiverParameters)
            for var i = 1; i < parameters.Length; i++ {
                let others = HashSet[int32]()
                CollectMethodParameterPositions(parameters[i].ParameterType, others)
                if others.Overlaps(receiverParameters) {
                    return true
                }
            }
            return false
        }

        private func CollectMethodParameterPositions(type Type, positions HashSet[int32]) {
            if type.IsGenericParameter {
                if type.DeclaringMethod != nil {
                    positions.Add(type.GenericParameterPosition)
                }
            } else if type.HasElementType {
                if type.GetElementType() is {} element {
                    CollectMethodParameterPositions(element, positions)
                }
            } else if type.IsGenericType {
                for argument in type.GetGenericArguments() {
                    CollectMethodParameterPositions(argument, positions)
                }
            }
        }

        /// Issue #7475: whether a nested position that names no generic parameter
        /// carries an erasure surrogate.
        private func ContainsFixedErasureSurrogate(type Type, surrogates IReadOnlyCollection[Type]) bool {
            if type.IsArray {
                let element Type? = type.GetElementType()
                return element != nil &&
                    (IsErasureSurrogate(element, surrogates) || ContainsFixedErasureSurrogate(element, surrogates))
            }
            if !type.IsGenericType {
                return false
            }
            for argument in type.GetGenericArguments() {
                if IsErasureSurrogate(argument, surrogates) || ContainsFixedErasureSurrogate(argument, surrogates) {
                    return true
                }
            }
            return false
        }

        private func ReceiverOrArgumentApplies(sourceType TypeSymbol, targetType TypeSymbol, isReceiver bool) bool {
            let conversion = Conversion.ClassifyNonStructural(sourceType, targetType)
            let applies = if isReceiver {
                // CLR array covariance is explicit in G#, but C# converts it implicitly.
                conversion.IsImplicit || Conversion.IsCovariantArrayUpcast(sourceType, targetType)
            } else {
                conversion.Exists
            }
            return applies ||
                Conversion.HasClrArgumentRuntimeRelation(sourceType, targetType) ||
                ConversionClassifier.HasUserDefinedImplicitConversionForTypes(sourceType, targetType) ||
                Conversion.TryRelatePlatformContainer(sourceType, targetType, out _, out _)
        }

        /// Issue #3989: whether [`sourceType`](paramref) reached
        /// [`clrParameterType`](paramref) only because its own CLR projection
        /// was erased, with no conversion between the real types to emit.
        /// @param sourceType The argument's real (symbolic) type.
        /// @param clrParameterType The candidate's closed parameter type.
        /// @returns True when the erased match is spurious.
        internal func IsErasedArgumentApplicabilityMismatch(
            sourceType TypeSymbol?,
            clrParameterType Type?,
            isReceiver bool = false
        ) bool {
            if sourceType == nil ||
                clrParameterType == nil ||
                clrParameterType.IsPointer ||
                clrParameterType.ContainsGenericParameters {
                return false
            }
            // Issue #7353: a source enum projects to `int32` for lookup. A parameter that `System.Enum`
            // does not convert to matched that projection. Applicability keeps such a candidate, and
            // ranks it after the candidates that need no projection.
            if sourceType.UnwrapAnyNullability() is EnumSymbol {
                let slotType Type? = if clrParameterType.IsByRef {
                    clrParameterType.GetElementType()
                } else {
                    clrParameterType
                }
                return !ClrTypeUtilities.IsAssignableByName(slotType, typeof(Enum))
            }
            // Only an argument that HAS an erasure can have matched through one.
            if !TypeSymbol.ContainsTypeParameter(sourceType) &&
                !TypeSymbol.ContainsSameCompilationUserType(sourceType) {
                return false
            }
            if clrParameterType.IsByRef {
                return sourceType is ByRefTypeSymbol
            }
            // An erasure can only be MISTAKEN for the parameter where the parameter
            // has an erasure SURROGATE in the position the erasure filled — that
            // is, nested inside a constructed generic (or an array element).
            // (`object` was the only surrogate this test knew about until #4006;
            // see below.) A parameter that
            // genuinely is `object` accepts the argument for real; and a parameter
            // with no surrogate in it at all (`System.Array`, the non-generic
            // `IEnumerable`/`ICollection`/`IList`/`IDictionary`, `int`,
            // `Exception`, `IComparable`) was matched on the argument's own CLR
            // shape, which erasure did not invent — a `map[string, Pair]` really is
            // an `IDictionary` and a user `enum` really is an `int`, whatever their
            // elements are. Only the nested position is suspect, which is exactly
            // the invariant-generic-over-an-erased-element shape the issue reports.
            //
            // One limit of this test, measured, not costing a program: it is per
            // PARAMETER where the precise unit is per POSITION. A parameter
            // declared `Dictionary[T, List[object]]` is exempted whole, though its
            // nested `List<object>` is genuine. Reading the candidate's OPEN
            // declaration position by position was implemented and REVERTED —
            // `Task.ContinueWith[TResult](Func[Task, TResult])` has the identical
            // shape, one concrete nested position beside one open one, so it
            // rejected every lambda passed to such a slot. Suspicion can be made
            // per position; the VERDICT below cannot, because `Conversion.Classify`
            // answers on the whole parameter. The exempted case is refused a few
            // steps later by `BindClrParameterConversions` (`GS0155`) and emits
            // nothing, so the imprecision is diagnostic quality, not soundness.
            //
            // Issue #4006 closed two gaps this comment used to describe as one
            // unreachable hole.
            //
            // FIRST, `object` is not the only erasure surrogate: a same-compilation
            // CLASS erases to its IMPORTED BASE, so a `map[string, Derived]`
            // presents as `Dictionary<string, ImportedBase>` and matched a
            // parameter that GENUINELY is `Dictionary<string, ImportedBase>` by
            // IDENTITY — a nested position with no `object` anywhere in it, which
            // this test used to wave through. The surrogate set is therefore
            // derived from the ARGUMENT rather than hard-wired to `object`. A
            // `map[string, ImportedBase]` that really holds imported bases has no
            // erased element, so it never reaches this test at all (the erasure
            // precondition above declines it), and a parameter carrying an imported
            // type this argument did not erase into is still exempt.
            //
            // SECOND, the reported `List[Derived]` repro never reached this check
            // at all, and widening the surrogate set alone would NOT have closed
            // it: `ClassifyImplicit(List<ImportedBase>, List<object>)` came back
            // `None`, and this check is consulted only where the CLR comparison
            // ALREADY matched. It was admitted by the `conv == None` fallback
            // instead — the ADR-0148 `structuralProjectionArgumentCheck`, which
            // asks `StructuralProjectionPlanner.CanProject` directly and gets a
            // nonsense yes (two `List`s share a parameterless constructor and a
            // `Capacity`) for a pair `Conversion` refuses outright, so nothing was
            // emitted and the raw list was pushed. `ClrOverloadResolution` now asks
            // this same question on that arm too.
            //
            // Narrowing the ADR-0148 callback itself was tried first and REVERTED:
            // requiring `Conversion.Classify(...).Exists` there also refused
            // `enumAction(List[Mode]{…})` at a `System.Action[List[Mode]]`, whose
            // `Invoke` parameter erases to `List<int>` — a slot that DID come from
            // erasure, and exactly what `IsErasedGenericParameterSlot` exists to
            // exempt. A callback sees only `(argumentIndex, closedParameterType)`
            // and so cannot apply that exemption; the verdict has to be asked at
            // the SLOT, which is where this check is asked from.
            if !ContainsNestedErasureSurrogate(clrParameterType, CollectErasureSurrogates(sourceType)) {
                return false
            }
            let targetType TypeSymbol? = TypeSymbol.FromClrTypeWithoutNullability(
                clrParameterType,
                NullabilityFreeReason.IdentityComparison
            )
            if targetType == nil {
                return false
            }
            // `StructuralProjectionPlanner.CanProject` is deliberately NOT consulted.
            // A projection is only ever PLANNED from the `conv == None` arm of
            // applicability (that is what `structuralProjectionArgumentCheck` is
            // for); once the CLR comparison has already answered, no projection node
            // is produced and the raw value is pushed. Treating "a projection would
            // have been possible" as acceptance here would therefore accept exactly
            // the pairs that emit the invalid IL this check exists to stop.
            // `targetType` was built via `FromClrTypeWithoutNullability`, which strips
            // inner reference annotations (e.g. `IProvider[string, object?]` -> `IProvider[string, object]`).
            // Do not mistake an inner-nullability-only difference for a runtime erasure mismatch;
            // `symbolicArgumentConversionClassifier` and `BindClrParameterConversions` validate
            // inner nullability against the real explicit/inferred type arguments.
            return !ReceiverOrArgumentApplies(sourceType, targetType, isReceiver)
        }

        /// Issue #3989 / #4006: whether [`type`](paramref) carries one of
        /// [`surrogates`](paramref) in a NESTED position — a constructed
        /// generic's type argument, or an array's element — at any depth.
        /// @remarks This is the shape an erased argument can be confused with. An element
        /// with no CLR identity erases to a SURROGATE inside the argument's own
        /// constructed shape (`List[Pair]` presents as
        /// `List<object>`, `[]Pair` as `object[]`,
        /// `map[string, Derived]` as
        /// `Dictionary<string, ImportedBase>`), so only a parameter with
        /// that surrogate in the matching position can have been reached by the
        /// erasure rather than by the argument's real shape.
        /// @param type The candidate parameter type.
        /// @param surrogates The argument's erasure surrogates.
        /// @returns True when a surrogate appears nested inside the type.
        private func ContainsNestedErasureSurrogate(type Type, surrogates IReadOnlyCollection[Type]) bool {
            if type.IsArray {
                let element Type? = type.GetElementType()
                return element != nil &&
                    (IsErasureSurrogate(element, surrogates) || ContainsNestedErasureSurrogate(element, surrogates))
            }
            if !type.IsGenericType || type.IsGenericTypeDefinition {
                return false
            }
            for argument in type.GetGenericArguments() {
                if IsErasureSurrogate(argument, surrogates) || ContainsNestedErasureSurrogate(argument, surrogates) {
                    return true
                }
            }
            return false
        }

        /// Issue #4006: whether [`candidate`](paramref) is one of the CLR
        /// types the argument's erased elements could have presented as.
        /// @param candidate A nested position of the parameter type.
        /// @param surrogates The argument's erasure surrogates.
        /// @returns True when the position could have been filled by an erasure.
        private func IsErasureSurrogate(candidate Type, surrogates IReadOnlyCollection[Type]) bool {
            for surrogate in surrogates {
                if ClrTypeUtilities.AreSame(candidate, surrogate) {
                    return true
                }
            }
            return false
        }

        /// Issue #4006: the CLR types [`sourceType`](paramref)'s own erased
        /// elements present as.
        /// @remarks `object` is always in the set: it is what an in-scope type
        /// parameter and a same-compilation struct/interface/delegate erase to, and
        /// it is the only surrogate #3989 knew about. A same-compilation CLASS
        /// erases to its IMPORTED BASE instead
        /// (`MemberLookup.TryProjectErasedClrType`), which is how a
        /// `map[string, Derived]` reached a genuine
        /// `Dictionary<string, ImportedBase>` parameter by identity with
        /// no `object` in sight.
        ///
        /// In practice the set is exactly
        /// `{ object } ∪ { the imported base of each same-compilation CLASS in
        /// the argument }`: an in-scope type parameter, a same-compilation
        /// struct, interface or named delegate all erase to `object`, which is
        /// already present. A same-compilation ENUM is deliberately EXCLUDED: it
        /// erases to `int`, and treating every nested `int` position as
        /// suspect is both far too broad and unnecessary — a `List[MyEnum]` at
        /// a `List<int>` parameter is already refused by
        /// `MemberLookup.ExcludeErasureOnlyEnumCandidates`, which drops those
        /// candidates before applicability runs.
        ///
        /// Deriving it from the ARGUMENT rather than from a fixed list is
        /// what keeps the suspicion as narrow as the erasure that caused it: a
        /// parameter mentioning an imported type this argument did not erase into
        /// is untouched.
        ///
        /// Suspicion is not a verdict. A `[]Derived` trips this test at
        /// an `ImportedBase[]` parameter just as a `map[string, Derived]`
        /// does at a `Dictionary<string, ImportedBase>` one — and keeps
        /// binding, because CLR arrays are COVARIANT and
        /// `Conversion.Classify` therefore finds a real conversion to emit.
        /// Invariance is what makes the map case unsound, not the erasure.
        /// @param sourceType The argument's real (symbolic) type.
        /// @returns The erasure surrogates, always including `object`.
        private func CollectErasureSurrogates(sourceType TypeSymbol?) IReadOnlyCollection[Type] {
            let surrogates = List[Type]{typeof(object)}
            let Collect = func(type TypeSymbol) {
                // A same-compilation CLASS, and only that: it is the one leaf whose
                // surrogate is a REAL imported type rather than `object`, so it is
                // the one that can make a genuine parameter look like an erasure.
                // A same-compilation ENUM erases to `int`, and adding `int` to the
                // set would make every nested `int` position suspect for any
                // argument that happens to carry a user enum — measured to break
                // `Issue2889`'s `enumAction(List[Mode]{…})`, an imported delegate
                // whose invocation is not this gate's business at all.
                if type is EnumSymbol {
                    surrogates.Add(typeof(int32))
                    return
                }
                if type is StructSymbol &&
                    type.IsClass == true &&
                    !MetadataTypeSymbolQueries.IsImportedAggregate(type) &&
                    MemberLookup.TryProjectErasedClrType(type, out var erased) &&
                    !ClrTypeUtilities.AreSame(erased, typeof(object)) {
                    surrogates.Add(erased)
                    return
                }
                for inner in TypeSymbol.GetWrappedTypes(type) {
                    Collect(inner)
                }
            }
            if sourceType != nil {
                Collect(sourceType)
            }
            return surrogates
        }

        /// Issue #3992: whether [`sourceType`](paramref) would be applicable
        /// at the imported parameter [`targetType`](paramref) once the
        /// deliberate CLR-boundary leniency about a REFERENCE annotation is
        /// applied — i.e. whether the argument's non-nullable form is applicable.
        /// @remarks Applicability ALREADY ignores the annotation on the CLR path:
        /// `NullableTypeSymbol.ClrType` relays its underlying, so a
        /// `chan[int32]?` argument is presented to
        /// `ClrOverloadResolution` as `Chan<int>` and reaches a
        /// `Channel[int32]` parameter by ordinary CLR assignability, exactly
        /// as a `string?` reaches a `string` parameter. Only the ADR-0148
        /// SYMBOLIC fallback — the callback above, which exists because CLR
        /// surrogates cannot see a G# argument's structural shape — re-asked the
        /// question on the still-annotated symbol, and so re-introduced an
        /// annotation the rest of the boundary had already dropped.
        ///
        /// That mattered only where no CLR relation links the two shapes,
        /// which is precisely the ADR-0174 D2 channel view: no base class or
        /// interface links `Chan<T>` to `ChannelWriter<T>`,
        /// so a NON-GENERIC `Plain.W(ChannelWriter[int32])` was ranked only
        /// here. The annotation-dropping conversion the boundary then applies is
        /// classified EXPLICIT on purpose (that is what keeps a G#-DECLARED
        /// `chan[int32]` parameter reporting GS0154), and this callback asked
        /// for an IMPLICIT one — so the candidate was dropped before the
        /// conversion was ever reached, and `Plain.W(c)` reported GS0159 for a
        /// `chan[int32]?` while binding for a `chan[int32]`. The generic
        /// half of the same asymmetry was fixed by #3995's
        /// `ChannelViewAppliesAtErasedGenericSlot`, which never sees the
        /// annotation because it works on erased CLR shapes — which is why #3992
        /// was narrowed to the non-generic parameter rather than closed.
        ///
        /// Scope is deliberately narrow. Only a REFERENCE nullable is
        /// peeled, so a value-type `Nullable<T>` keeps its own lifted
        /// rules (#3673); `StructuralProjectionPlanner.CanProject` is NOT
        /// re-asked; and nothing becomes applicable whose non-nullable form was
        /// not already applicable. `BindClrParameterConversions` passes
        /// `allowExplicit: true` for CLR arguments, so the conversion this
        /// admits is one that call path was always willing to perform, and the
        /// leniency stays confined to CLR boundaries.
        /// @param sourceType The bound argument's type.
        /// @param targetType The imported parameter's type.
        /// @returns `true` when only a reference annotation stood in the way.
        internal func IsApplicableIgnoringReferenceNullability(
            sourceType TypeSymbol?,
            targetType TypeSymbol?
        ) bool -> sourceType != nil &&
            sourceType.TryGetStatedNullableUnderlying(out var referenceNullableUnderlying) &&
            targetType != nil &&
            !targetType.IsStatedNullable &&
            Conversion.IsReferenceLikeTarget(referenceNullableUnderlying) &&
            Conversion.ClassifyNonStructural(referenceNullableUnderlying, targetType).IsImplicit

        /// Issue #6705: identifies function-literal arguments for imported overload ranking, with the same
        /// resolver-slot layout as `MakeDelegateArgumentCheck`.
        /// @param boundArguments The bound call arguments.
        /// @param receiver The receiver of a reduced extension call, which is resolver slot 0.
        /// @returns A callback that reports whether a resolver slot holds a function literal.
        internal func MakeAnonymousFunctionArgumentCheck(
            boundArguments IReadOnlyList[BoundExpression]?,
            receiver BoundExpression? = nil
        )((int32) -> bool)? {
            if boundArguments == nil {
                return nil
            }
            let argumentOffset = if receiver != nil { 1 } else { 0 }
            return (index int32) -> index >= argumentOffset &&
                index - argumentOffset < boundArguments.Count &&
                IsAnonymousFunctionArgument(boundArguments[index - argumentOffset])
        }

        /// Whether a call argument is an anonymous function: a bound function literal, or a lambda whose
        /// binding is deferred until a candidate supplies its delegate type.
        internal func IsAnonymousFunctionArgument(argument BoundExpression?) bool {
            return argument is BoundFunctionLiteralExpression ||
                argument is BoundErrorExpression &&
                argument.Syntax is LambdaExpressionSyntax
        }

        /// Issue #5536: the delegate-parameter callback that every imported overload resolution with bound
        /// arguments registers, for methods, constructors and base constructors.
        /// @param boundArguments The bound call arguments.
        /// @param receiver The receiver of a reduced extension call. When present, it is resolver slot 0 and the
        /// call arguments follow it, so the receiver's `this` parameter gets the same check.
        /// @returns A callback that answers (cref:ClrOverloadResolution.ImplicitConversionKind.None) when a
        /// function value cannot keep its delegate, and
        /// (cref:ClrOverloadResolution.ImplicitConversionKind.DelegateRefKindMismatch) for different ref kinds.
        internal func MakeDelegateArgumentCheck(
            boundArguments IReadOnlyList[BoundExpression]?,
            receiver BoundExpression? = nil
        )((int32, Type) -> ClrOverloadResolution.ImplicitConversionKind?)? {
            if boundArguments == nil {
                return nil
            }
            let argumentOffset = if receiver != nil { 1 } else { 0 }
            return (index int32, clrParameterType Type?) -> {
                let argIndex = index - argumentOffset
                if argIndex >= boundArguments.Count || clrParameterType == nil {
                    return nil
                }
                let argument BoundExpression? = if argIndex >= 0 {
                    boundArguments[argIndex]
                } else if index == 0 {
                    receiver
                } else {
                    nil
                }
                if argument == nil {
                    return nil
                }
                // An ordinary argument at an `in` parameter is passed by readonly reference to its pointee. An
                // explicit address keeps the exact-storage rules of the resolver.
                var delegateType Type = clrParameterType
                if delegateType.IsByRef &&
                    !(argument is BoundAddressOfExpression or BoundConditionalAddressExpression) {
                    delegateType = delegateType.GetElementType() ?? delegateType
                }
                if !ClrTypeUtilities.IsDelegateType(delegateType) {
                    return nil
                }
                if argument is not BoundFunctionLiteralExpression &&
                    argument.Type.StripToBareShape() is not FunctionTypeSymbol &&
                    MemberLookup.TryProjectErasedClrType(argument.Type, out var sourceDelegate) &&
                    ClrOverloadResolution.IsDelegateReturnNumericWidening(delegateType, sourceDelegate) {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                // Issue #5536: a function value keeps its delegate, so a parameter that needs a new body is not
                // applicable. A function literal binds its body to the parameter and keeps return adaptation.
                if !ConversionClassifier.KeepsConvertedDelegate(
                    argument,
                    TypeSymbol.FromClrTypeWithoutNullability(delegateType, NullabilityFreeReason.IdentityComparison)
                ) {
                    return ClrOverloadResolution.ImplicitConversionKind.None
                }
                if clrParameterType.IsByRef ||
                    !DelegateRefKindUtilities.TryGetSourceParameterRefKinds(argument, out var sourceRefKinds) {
                    return nil
                }
                let targetInvoke MethodInfo? = delegateType.GetMethodSafe("Invoke")
                if targetInvoke == nil {
                    return nil
                }
                let targetRefKinds = DelegateRefKindUtilities.GetParameterRefKinds(targetInvoke)
                if sourceRefKinds.Length == targetRefKinds.Length &&
                    !RefCapabilities.DeclarationSlotRefKindsCompatible(sourceRefKinds, targetRefKinds) {
                    return ClrOverloadResolution.ImplicitConversionKind.DelegateRefKindMismatch
                }
                return nil
            }
        }
    }
}
