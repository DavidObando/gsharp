package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Reflection

internal shared class TrimIntrinsicUseSite {
    // See dotnet/runtime v10.0.16 and v11.0.0: Intrinsics.cs and HandleCallAction.cs.
    func ReplacesRequiresUnreferencedCode(method MethodInfo, call BoundCallOperationExpression?) bool {
        if method.DeclaringType is not{} owner {
            return false
        }
        let identity = AssemblyIdentity.Of(owner.Assembly)
        if !identity.IsSharedFramework {
            return false
        }
        let parameters = method.GetParameters()
        return switch (owner.FullName, method.Name) {
            case {Item1: "System.Type", Item2: "GetType"}:
            method.IsStatic && !method.IsGenericMethod && IsTypeGetType(parameters)
            case {Item1: "System.Activator", Item2: "CreateInstance" or "CreateInstanceFrom"}:
            method.IsStatic && !method.IsGenericMethod && StartsWithTwoStrings(parameters)
            case {
                Item1: "System.AppDomain",
                Item2: "CreateInstance" or
                    "CreateInstanceAndUnwrap" or
                    "CreateInstanceFrom" or
                    "CreateInstanceFromAndUnwrap"
            }:
            !method.IsStatic && StartsWithTwoStrings(parameters)
            case {Item1: "System.Reflection.Assembly", Item2: "CreateInstance"}:
            !method.IsStatic && parameters.Length >= 1 && ParameterIs(parameters, 0, typeof(string))
            case {Item1: "System.Reflection.Assembly", Item2: "GetType"}:
            // Only the .NET 11 target contract selects a linker with this rule. Host types are not target evidence.
            identity.Name == "System.Runtime" &&
                identity.Version.Major == 11 &&
                identity.Version.Minor == 0 &&
                !method.IsStatic &&
                parameters.Length >= 1 &&
                parameters.Length <= 3 &&
                ParameterIs(parameters, 0, typeof(string)) &&
                (parameters.Length < 2 || ParameterIs(parameters, 1, typeof(bool))) &&
                (parameters.Length < 3 || ParameterIs(parameters, 2, typeof(bool))) &&
                call is BoundImportedInstanceCallExpression instance &&
                HasKnownAssemblyTypeLookup(instance)
            case {Item1: "System.Type", Item2: "MakeGenericType"}:
            !method.IsStatic && parameters.Length == 1 && ParameterIs(parameters, 0, typeof([]Type))
            case {Item1: "System.Reflection.MethodInfo", Item2: "MakeGenericMethod"}:
            !method.IsStatic && parameters.Length == 1 && ParameterIs(parameters, 0, typeof([]Type))
            case {Item1: "System.Linq.Expressions.Expression", Item2: "Call"}:
            method.IsStatic && parameters.Length == 4 && ParameterIs(parameters, 0, typeof(Type))
            case {Item1: "System.Linq.Expressions.Expression", Item2: "Property"}:
            method.IsStatic && parameters.Length == 2 && ParameterIs(parameters, 1, typeof(MethodInfo))
            case {Item1: "System.Runtime.CompilerServices.RuntimeHelpers", Item2: "RunClassConstructor"}:
            method.IsStatic && parameters.Length == 1 && ParameterIs(parameters, 0, typeof(RuntimeTypeHandle))
            case {
                Item1: "System.Runtime.InteropServices.TypeMapping",
                Item2: "GetOrCreateExternalTypeMapping" or "GetOrCreateProxyTypeMapping"
            }:
            method.IsStatic &&
                method.IsGenericMethod &&
                method.GetGenericArguments().Length == 1 &&
                parameters.Length == 0
            default: false
        }
    }

    private func HasKnownAssemblyTypeLookup(call BoundImportedInstanceCallExpression) bool {
        if call.Arguments.IsDefaultOrEmpty ||
            !HasKnownTypeName(call.Arguments[0]) ||
            (call.Arguments.Length == 3 && call.Arguments[2].ConstantValue is not{HasValue: true, Value: false}) ||
            !(
                call.Receiver is BoundClrPropertyAccessExpression{
                    Member: PropertyInfo{Name: "Assembly", DeclaringType: {FullName: "System.Type"} declaringType},
                    Receiver: BoundTypeOfExpression typeOf_
                }
            ) ||
            !AssemblyIdentity.Of(declaringType.Assembly).IsSharedFramework {
            return false
        }
        let operand = typeOf_.OperandType
        // ILLink does not infer an assembly for type specifications or System.Array.
        return operand is not(
            ArrayTypeSymbol or
                SliceTypeSymbol or
                RectangularArrayTypeSymbol or
                MetadataArrayTypeSymbol or
                PointerTypeSymbol or
                ByRefTypeSymbol or
                FunctionPointerTypeSymbol or
                MetadataFunctionPointerTypeSymbol
        ) &&
            !operand.IsValueTypeNullable &&
            operand.ClrType?.FullName != "System.Array" &&
            !TypeSymbol.ContainsTypeParameter(operand)
    }

    private func HasKnownTypeName(argument BoundExpression) bool ->
    argument.ConstantValue is {HasValue: true, Value: string} ||
        (
            argument is BoundFieldAccessExpression{Field: {IsConst: true}} &&
                ConstantExpressionEvaluator.TryEvaluate(argument, out var value) &&
                value is string
        )

    private func IsTypeGetType(parameters []ParameterInfo) bool {
        if parameters.Length < 1 || parameters.Length > 5 || !ParameterIs(parameters, 0, typeof(string)) {
            return false
        }
        if parameters.Length == 1 || ParameterIs(parameters, 1, typeof(bool)) {
            return parameters.Length <= 3 && (parameters.Length != 3 || ParameterIs(parameters, 2, typeof(bool)))
        }
        return parameters.Length >= 3 &&
            ParameterIs(parameters, 1, typeof(Func[AssemblyName, Assembly])) &&
            ParameterIs(parameters, 2, typeof(Func[Assembly, string, bool, Type])) &&
            (parameters.Length < 4 || ParameterIs(parameters, 3, typeof(bool))) &&
            (parameters.Length < 5 || ParameterIs(parameters, 4, typeof(bool)))
    }

    private func StartsWithTwoStrings(parameters []ParameterInfo) bool -> parameters.Length >= 2 &&
        ParameterIs(parameters, 0, typeof(string)) &&
        ParameterIs(parameters, 1, typeof(string))

    private func ParameterIs(parameters []ParameterInfo, index int32, expected Type) bool ->
    ClrTypeUtilities.AreSame(parameters[index].ParameterType, expected)
}
