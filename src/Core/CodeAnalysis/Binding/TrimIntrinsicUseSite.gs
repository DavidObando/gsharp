package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Reflection

internal shared class TrimIntrinsicUseSite {
    // Match the RUC-annotated intrinsics that never report IL2026 on a direct call.
    // See dotnet/runtime v10.0.16 and v11.0.0: Intrinsics.cs and HandleCallAction.cs.
    // Do not match Assembly.GetType. In v11.0.0 it can still report IL2026.
    func ReplacesRequiresUnreferencedCode(method MethodInfo) bool {
        if method.DeclaringType is not{} owner || !AssemblyIdentity.Of(owner.Assembly).IsSharedFramework {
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
