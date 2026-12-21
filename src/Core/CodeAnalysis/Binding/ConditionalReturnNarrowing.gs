// <copyright file="ConditionalReturnNarrowing.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Immutable
import System.Reflection
import System.Reflection.Metadata

/// Issue #3802: applies the `[return: NotNullIfNotNull(nameof(p))]`
/// conditional post-condition of an imported (CLR) method at a CALL SITE.
///
/// The BCL declares members such as
/// `[return: NotNullIfNotNull(nameof(path))] static string? ChangeExtension(string? path, string? extension)`.
/// The declared return type really is nullable — narrowing it in the
/// declaration reader would restore the imported-nullability unsoundness that
/// #3705 family 2 removed — but at any call whose `path` argument is known
/// non-null, the result is known non-null too. That makes this a FLOW FACT
/// about one call, which is why it lives here and is applied to the bound call
/// node's type rather than to (cref:ImportedFunctionSymbol.Type).
///
/// The narrowing is deliberately conservative: it fires only when the argument
/// bound at the named parameter's position has a statically non-nullable type.
/// A nullable argument (including one that has not been flow-narrowed to
/// non-null) leaves the declared nullable return in place, so
/// `Path.ChangeExtension(maybeNil, ".gs")` is still rejected where a
/// non-nullable `string` is required.
internal shared class ConditionalReturnNarrowing {
    /// Returns [`declaredReturn`](paramref) stripped of its top-level
    /// nullable annotation when [`method`](paramref) carries a
    /// `[return: NotNullIfNotNull]` naming a parameter whose argument at
    /// this call site is known non-null; otherwise returns
    /// [`declaredReturn`](paramref) unchanged.
    /// @param method The imported method being called.
    /// @param arguments The bound arguments, in parameter order.
    /// @param declaredReturn The declared (reader-derived) return type.
    /// @returns The call-site return type.
    func Apply(method MethodInfo?, arguments ImmutableArray[BoundExpression], declaredReturn TypeSymbol) TypeSymbol {
        // Only a declared-nullable reference return has anything to narrow.
        if method == nil || !declaredReturn.TryGetReferenceNullableUnderlying(out var returnUnderlying) {
            return declaredReturn
        }
        if arguments.IsDefaultOrEmpty {
            return declaredReturn
        }
        let names = ClrNullability.GetNotNullIfNotNullParameters(method)
        if names.Count == 0 {
            return declaredReturn
        }
        let parameters = method.GetParameters()
        for name in names {
            for var i = 0; i < parameters.Length && i < arguments.Length; i++ {
                if !string.Equals(parameters[i].Name, name, StringComparison.Ordinal) {
                    continue
                }
                if IsKnownNonNull(arguments[i]) {
                    return returnUnderlying
                }
                break
            }
        }
        return declaredReturn
    }

    /// Applies `[return: NotNullIfNotNull]` for a single-parameter imported operator
    /// when its operand type is statically proven non-null.
    /// @param method The imported conversion operator.
    /// @param operandType The operand's static type.
    /// @param declaredReturn The declared (reader-derived) return type.
    /// @returns The narrowed return type when the post-condition holds; otherwise [`declaredReturn`](paramref).
    internal func ApplyForOperandType(
        method MethodInfo?,
        operandType TypeSymbol,
        declaredReturn TypeSymbol
    ) TypeSymbol {
        if method == nil || !declaredReturn.TryGetReferenceNullableUnderlying(out var returnUnderlying) {
            return declaredReturn
        }
        if !IsKnownNonNullType(operandType) {
            return declaredReturn
        }
        let names = ClrNullability.GetNotNullIfNotNullParameters(method)
        if names.Count == 0 {
            return declaredReturn
        }
        let parameters = method.GetParameters()
        if parameters.Length != 1 {
            return declaredReturn
        }
        for name in names {
            if string.Equals(parameters[0].Name, name, StringComparison.Ordinal) {
                return returnUnderlying
            }
        }
        return declaredReturn
    }

    /// Applies `[return: NotNullIfNotNull]` for a handle-backed single-parameter imported operator
    /// when its operand type is statically proven non-null (ADR-0209 PR 6e-i).
    internal func ApplyForOperandType(
        method MetadataMethodSymbol?,
        operandType TypeSymbol,
        declaredReturn TypeSymbol
    ) TypeSymbol {
        if method == nil || !declaredReturn.TryGetReferenceNullableUnderlying(out var returnUnderlying) {
            return declaredReturn
        }
        if !IsKnownNonNullType(operandType) {
            return declaredReturn
        }
        let parameters = method.Signature.Parameters
        if parameters.Length != 1 {
            return declaredReturn
        }
        let paramName = parameters[0].Name
        if string.IsNullOrEmpty(paramName) {
            return declaredReturn
        }
        let reader = method.Owner.Module.Reader
        let methodDef = reader.GetMethodDefinition(method.Handle)
        var returnParamHandle = default(ParameterHandle)
        for handle in methodDef.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == 0 {
                returnParamHandle = handle
                break
            }
        }
        if returnParamHandle.IsNil {
            return declaredReturn
        }
        for attrHandle in reader.GetParameter(returnParamHandle).GetCustomAttributes() {
            let attr = reader.GetCustomAttribute(attrHandle)
            if !MetadataAttributes.IsAttribute(
                reader,
                attr,
                MetadataAttributes.CodeAnalysisNamespace,
                "NotNullIfNotNullAttribute"
            ) {
                continue
            }
            if attr.Value.IsNil {
                continue
            }
            try {
                var blob = reader.GetBlobReader(attr.Value)
                if blob.RemainingBytes < 3 || blob.ReadUInt16() != uint16(0x0001) {
                    continue
                }
                let targetParamName = blob.ReadSerializedString()
                if string.Equals(paramName, targetParamName, StringComparison.Ordinal) {
                    return returnUnderlying
                }
            } catch (BadImageFormatException) {
                continue
            }
        }
        return declaredReturn
    }

    /// Builds the method-parameter-order input type vector for a CLR method group
    /// (prepending the reduced extension receiver type at slot 0 when present).
    /// @param receiverType The reduced extension receiver's static type, or `nil` for non-extension groups.
    /// @param delegateParameterTypes The delegate's input parameter types.
    /// @returns The input types aligned with the CLR method's parameter list.
    internal func BuildMethodGroupInputTypes(
        receiverType TypeSymbol?,
        delegateParameterTypes ImmutableArray[TypeSymbol]
    ) ImmutableArray[TypeSymbol] {
        if receiverType == nil {
            return delegateParameterTypes
        }
        let count = 1 +
            (
                if delegateParameterTypes.IsDefault {
                    0
                } else {
                    delegateParameterTypes.Length
                }
            )
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](count)
        builder.Add(receiverType)
        if !delegateParameterTypes.IsDefaultOrEmpty {
            for paramType in delegateParameterTypes {
                builder.Add(paramType)
            }
        }
        return builder.MoveToImmutable()
    }

    /// Applies `[return: NotNullIfNotNull]` for an imported method given the
    /// static input types supplied to its parameters (including the reduced
    /// extension receiver at slot 0 when present). Unlike direct call-site
    /// narrowing where a platform-typed argument has already been coerced,
    /// a `PlatformTypeSymbol` (`T!`) delegate input is NOT treated as proven
    /// non-null here because the callee parameter may be `T?` and accept `nil`
    /// without a runtime check.
    /// @param method The imported method.
    /// @param inputParameterTypes The static input types in method-parameter order.
    /// @param declaredReturn The declared (reader-derived) return type.
    /// @returns The narrowed return type when the post-condition holds; otherwise [`declaredReturn`](paramref).
    internal func ApplyForParameterTypes(
        method MethodInfo?,
        inputParameterTypes ImmutableArray[TypeSymbol],
        declaredReturn TypeSymbol
    ) TypeSymbol {
        if method == nil || !declaredReturn.TryGetReferenceNullableUnderlying(out var returnUnderlying) {
            return declaredReturn
        }
        if inputParameterTypes.IsDefaultOrEmpty {
            return declaredReturn
        }
        let names = ClrNullability.GetNotNullIfNotNullParameters(method)
        if names.Count == 0 {
            return declaredReturn
        }
        let parameters = method.GetParameters()
        for name in names {
            for var i = 0; i < parameters.Length && i < inputParameterTypes.Length; i++ {
                if !string.Equals(parameters[i].Name, name, StringComparison.Ordinal) {
                    continue
                }
                if !(parameters[i].IsOut && !parameters[i].IsIn) && IsStrictlyNonNullInputType(inputParameterTypes[i]) {
                    return returnUnderlying
                }
                break
            }
        }
        return declaredReturn
    }

    private func IsStrictlyNonNullInputType(type TypeSymbol?) bool {
        var current = type
        while current is ByRefTypeSymbol byRef {
            current = byRef.PointeeType
        }
        if current == nil ||
            current == TypeSymbol.Error ||
            current.ReferenceNullability == ReferenceNullabilityKind.Platform {
            return false
        }
        return Binder.SatisfiesNotNullConstraint(current)
    }

    private func IsKnownNonNull(argument BoundExpression) bool {
        var argument = argument
        if StatementBinder.IsNilLiteral(argument) {
            return false
        }
        while argument is BoundConversionExpression conversion && conversion.Type.TryGetStatedNullableUnderlying(
            out var widenedUnderlying
        ) &&
            conversion.Expression.Type != nil &&
            widenedUnderlying == conversion.Expression.Type {
            argument = conversion.Expression
        }
        return IsKnownNonNullType(argument.Type)
    }

    private func IsKnownNonNullType(type TypeSymbol?) bool {
        var current = type
        // A `ref`/`out` argument's nullability is the POINTEE's — issue #3727's
        // `Volatile.Read(&r)` is annotated `[return: NotNullIfNotNull(nameof(location))]`
        // and passes `ref Result?`, which must NOT narrow: the location holds
        // nil. Reading the byref wrapper as "not a NullableTypeSymbol" would
        // narrow every such call and re-break `Volatile.Read(&r) != nil`.
        while current is ByRefTypeSymbol byRef {
            current = byRef.PointeeType
        }
        return Binder.SatisfiesNotNullConstraint(current)
    }
}
