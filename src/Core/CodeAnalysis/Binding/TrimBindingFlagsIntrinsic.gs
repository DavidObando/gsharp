// <copyright file="TrimBindingFlagsIntrinsic.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.Reflection

/// Computes the `this` requirement of the `System.Type` reflection intrinsics that take `BindingFlags`, as ILLink
/// does (issue #7200, ADR-0241). ILLink replaces the metadata annotation of these calls with a requirement that it
/// derives from the flags argument. See dotnet/runtime v10.0.16 and v11.0.0: Intrinsics.cs and HandleCallAction.cs.
internal shared class TrimBindingFlagsIntrinsic {
    private let BindingFlagsFullName string = "System.Reflection.BindingFlags"
    private let ConstructorMembers int32 = cast[int32](DynamicallyAccessedMemberTypes.PublicConstructors) |
        cast[int32](DynamicallyAccessedMemberTypes.NonPublicConstructors)
    private let PublicConstructors int32 = cast[int32](DynamicallyAccessedMemberTypes.PublicConstructors)
    private let PublicParameterlessConstructor int32 = cast[int32](
        DynamicallyAccessedMemberTypes.PublicParameterlessConstructor
    )
    private let PublicFlag int64 = cast[int64](BindingFlags.Public)
    private let NonPublicFlag int64 = cast[int64](BindingFlags.NonPublic)
    private let DefaultFlags int64 = cast[int64](BindingFlags.Public) |
        cast[int64](BindingFlags.Instance) |
        cast[int64](BindingFlags.Static)
    private let DefaultInstanceFlags int64 = cast[int64](BindingFlags.Public) | cast[int64](BindingFlags.Instance)
    // ILLink's understood flags and the flags that do not affect binding outside InvokeMember.
    private let SupportedFlags int64 = cast[int64](BindingFlags.DeclaredOnly) |
        cast[int64](BindingFlags.Instance) |
        cast[int64](BindingFlags.Static) |
        cast[int64](BindingFlags.Public) |
        cast[int64](BindingFlags.NonPublic) |
        cast[int64](BindingFlags.FlattenHierarchy) |
        cast[int64](BindingFlags.ExactBinding) |
        cast[int64](BindingFlags.InvokeMethod) |
        cast[int64](BindingFlags.CreateInstance) |
        cast[int64](BindingFlags.GetField) |
        cast[int64](BindingFlags.SetField) |
        cast[int64](BindingFlags.GetProperty) |
        cast[int64](BindingFlags.SetProperty)

    /// Gets the `this` requirement of a call to a `System.Type` `BindingFlags` intrinsic.
    /// @param method The called method.
    /// @param arguments The value sources of the bound arguments of the call, without the receiver
    /// (cref:DynamicallyAccessedMembersDataflow.ValueSource).
    /// @param required The required member types.
    /// @returns `true` when the method is one of these intrinsics and the analysis knows its requirement. When the
    /// result is `false`, the metadata annotation of `this` applies.
    func TryGetThisRequirement(method MethodBase, arguments ImmutableArray[BoundExpression], out required int32) bool {
        required = 0
        if method.IsStatic || method.DeclaringType?.FullName != "System.Type" {
            return false
        }
        let parameters = method.GetParameters()
        if parameters.Length != arguments.Length {
            return false
        }
        switch method.Name {
            case "GetConstructors" or
                "GetMethods" or
                "GetFields" or
                "GetProperties" or
                "GetEvents" or
                "GetNestedTypes" or
                "GetMembers" {
                return parameters.Length == 1 &&
                    IsBindingFlags(parameters, 0) &&
                    Compute(arguments[0], Members(method.Name), out required)
            }
            case "GetConstructor" {
                let found = if parameters.Length >= 1 && IsBindingFlags(parameters, 0) {
                    Compute(arguments[0], ConstructorMembers, out required)
                } else {
                    Compute(DefaultInstanceFlags, ConstructorMembers, out required)
                }
                if !found {
                    return false
                }
                // ILLink requires only the parameterless constructor when it knows that the `Type[]` is empty.
                let typesIndex = switch parameters.Length {
                    case 1: 0
                    case 2: 1
                    case 4: 2
                    case 5: 3
                    default: -1
                }
                if required == PublicConstructors && typesIndex >= 0 && IsEmptyArray(arguments[typesIndex]) {
                    required = PublicParameterlessConstructor
                }
                return true
            }
            case "GetMethod" {
                if parameters.Length < 1 || !IsString(parameters, 0) {
                    return false
                }
                return if parameters.Length >= 2 && IsBindingFlags(parameters, 1) {
                    Compute(arguments[1], MethodMembers(), out required)
                } else if parameters.Length >= 3 && IsBindingFlags(parameters, 2) {
                    Compute(arguments[2], MethodMembers(), out required)
                } else {
                    Compute(DefaultFlags, MethodMembers(), out required)
                }
            }
            case "GetField" or "GetProperty" or "GetEvent" or "GetNestedType" {
                if parameters.Length < 1 || !IsString(parameters, 0) {
                    return false
                }
                let members = Members(method.Name)
                return if parameters.Length >= 2 && IsBindingFlags(parameters, 1) {
                    Compute(arguments[1], members, out required)
                } else {
                    Compute(DefaultFlags, members, out required)
                }
            }
            case "GetMember" {
                if parameters.Length < 1 || !IsString(parameters, 0) {
                    return false
                }
                if parameters.Length == 1 {
                    return Compute(DefaultInstanceFlags, AllMembers(), out required)
                }
                let flagsIndex = parameters.Length - 1
                return parameters.Length <= 3 &&
                    IsBindingFlags(parameters, flagsIndex) &&
                    Compute(arguments[flagsIndex], AllMembers(), out required)
            }
            default {
                return false
            }
        }
    }

    /// Gets the constant integral value of an argument. This is the one constant query of the trim dataflow
    /// analysis. It finds literals, enum members, `const` locals, fields and globals, and the bitwise operators
    /// on them. It runs on the bound tree before the emit pipeline folds the operators (issue #7199), and both
    /// use (cref:ConstantExpressionEvaluator), so they get the same value.
    /// @param argument The bound argument.
    /// @param value The constant value on success.
    /// @returns `true` when the argument has a constant integral value.
    func TryGetConstantInteger(argument BoundExpression, out value int64) bool {
        value = 0
        if !ConstantExpressionEvaluator.TryEvaluate(argument, out var constant) ||
            constant is not IConvertible convertible {
            return false
        }
        switch convertible.GetTypeCode() {
            case TypeCode.SByte or
                TypeCode.Byte or
                TypeCode.Int16 or
                TypeCode.UInt16 or
                TypeCode.Int32 or
                TypeCode.UInt32 or
                TypeCode.Int64 {
                value = convertible.ToInt64(CultureInfo.InvariantCulture)
                return true
            }
            case TypeCode.UInt64 {
                value = unchecked(int64(convertible.ToUInt64(CultureInfo.InvariantCulture)))
                return true
            }
            default {
                return false
            }
        }
    }

    private func Compute(argument BoundExpression, members int32, out required int32) bool {
        if TryGetConstantInteger(argument, out var flags) {
            return Compute(flags, members, out required)
        }
        // ILLink does not know the value of a parameter, so it requires both halves. For other values, the
        // analysis does not know what ILLink finds; the metadata annotation applies (issue #7200).
        required = members
        return DynamicallyAccessedMembersDataflow.IsParameter(argument)
    }

    private func Compute(flags int64, members int32, out required int32) bool {
        if (flags & ~SupportedFlags) != 0 {
            required = members
            return true
        }
        let publicMembers = PublicHalf(members)
        required = 0
        if (flags & PublicFlag) != 0 {
            required |= publicMembers
        }
        if (flags & NonPublicFlag) != 0 {
            required |= members & ~publicMembers
        }
        return true
    }

    private func Members(name string) int32 -> switch name {
        case "GetConstructors": ConstructorMembers
        case "GetMethods": MethodMembers()
        case "GetFields" or "GetField": FieldMembers()
        case "GetProperties" or "GetProperty": PropertyMembers()
        case "GetEvents" or "GetEvent": EventMembers()
        case "GetNestedTypes" or "GetNestedType": NestedTypeMembers()
        default: AllMembers()
    }

    private func PublicHalf(members int32) int32 -> members &
        (
            cast[int32](DynamicallyAccessedMemberTypes.PublicConstructors) |
                cast[int32](DynamicallyAccessedMemberTypes.PublicMethods) |
                cast[int32](DynamicallyAccessedMemberTypes.PublicFields) |
                cast[int32](DynamicallyAccessedMemberTypes.PublicNestedTypes) |
                cast[int32](DynamicallyAccessedMemberTypes.PublicProperties) |
                cast[int32](DynamicallyAccessedMemberTypes.PublicEvents)
        )

    private func MethodMembers() int32 -> cast[int32](DynamicallyAccessedMemberTypes.PublicMethods) |
        cast[int32](DynamicallyAccessedMemberTypes.NonPublicMethods)

    private func FieldMembers() int32 -> cast[int32](DynamicallyAccessedMemberTypes.PublicFields) |
        cast[int32](DynamicallyAccessedMemberTypes.NonPublicFields)

    private func PropertyMembers() int32 -> cast[int32](DynamicallyAccessedMemberTypes.PublicProperties) |
        cast[int32](DynamicallyAccessedMemberTypes.NonPublicProperties)

    private func EventMembers() int32 -> cast[int32](DynamicallyAccessedMemberTypes.PublicEvents) |
        cast[int32](DynamicallyAccessedMemberTypes.NonPublicEvents)

    private func NestedTypeMembers() int32 -> cast[int32](DynamicallyAccessedMemberTypes.PublicNestedTypes) |
        cast[int32](DynamicallyAccessedMemberTypes.NonPublicNestedTypes)

    private func AllMembers() int32 -> ConstructorMembers |
        MethodMembers() |
        FieldMembers() |
        PropertyMembers() |
        EventMembers() |
        NestedTypeMembers()

    // Returns whether an array is empty for certain: an array that the method creates with no elements and no
    // length or a zero length, `Type.EmptyTypes`, or `Array.Empty[T]()`. Every other array keeps the larger
    // requirement.
    private func IsEmptyArray(argument BoundExpression) bool {
        let operand = DynamicallyAccessedMembersDataflow.Operand(argument)
        if operand is BoundArrayCreationExpression creation {
            return creation.DimensionExpressions.IsDefaultOrEmpty &&
                creation.Elements.IsDefaultOrEmpty &&
                (
                    creation.LengthExpression == nil ||
                        (TryGetConstantInteger(creation.LengthExpression, out var length) && length == 0)
                )
        }
        if operand is BoundClrPropertyAccessExpression{Receiver: nil, Member: FieldInfo field} {
            return field.Name == "EmptyTypes" && field.DeclaringType?.FullName == "System.Type"
        }
        return DynamicallyAccessedMembersDataflow.CalledMethod(operand) is MethodInfo{
            Name: "Empty",
            IsGenericMethod: true
        } empty &&
            empty.DeclaringType?.FullName == "System.Array" &&
            empty.GetParameters().Length == 0
    }

    private func IsBindingFlags(parameters []ParameterInfo, index int32) bool ->
    parameters[index].ParameterType.FullName == BindingFlagsFullName

    private func IsString(parameters []ParameterInfo, index int32) bool ->
    parameters[index].ParameterType.FullName == "System.String"
}
