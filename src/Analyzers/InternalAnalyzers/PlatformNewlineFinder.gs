// <copyright file="PlatformNewlineFinder.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System.Collections.Generic
import System.Collections.Immutable

/// Finds `Environment.NewLine` in the value of a text, for GSA0012. It follows concatenations,
/// conditional texts, the framework calls that keep a newline, locals and fields. Each finder
/// judges one text, because it follows every local value and field only once.
/// @param sources The values assigned to each local of the body.
/// @param packageStatements The statements of the package, which declare its variables.
class PlatformNewlineFinder(
    sources Dictionary[Symbol, List[BoundExpression]],
    packageStatements ImmutableArray[BoundStatement]
) {
    private let visited HashSet[object] = HashSet[object](ReferenceEqualityComparer.Instance)

    /// Whether [`text`](paramref) can hold `Environment.NewLine`. A conversion that names it does
    /// not count, because it is reported itself. Depth-first search, O(n) time in the expression
    /// and the values that it follows, and O(a²) for a local with a assignments.
    func Holds(text BoundExpression) bool {
        let value = ProgramOutputNormalizationAnalyzer.Unwrap(text)
        if value is BoundPropertyReferenceOperationExpression property {
            let referenced = property.ReferencedProperty
            return referenced != nil &&
                referenced.Name == "NewLine" &&
                ProgramOutputNormalizationAnalyzer.IsType(referenced.ContainingType, "System", "Environment")
        }
        if value is BoundBinaryOperationExpression binary {
            // The other operators, such as `==`, do not give a text.
            return (
                binary.BinaryOperatorKind == BoundBinaryOperatorKind.Sum ||
                    binary.BinaryOperatorKind == BoundBinaryOperatorKind.NullCoalesce
            ) &&
                (Holds(binary.Left) || Holds(binary.Right))
        }
        if value is BoundInterpolatedStringExpression interpolated {
            for part in interpolated.Parts {
                let hole = part.Value
                if hole != nil && Holds(hole) {
                    return true
                }
            }
            return false
        }
        if value is BoundConditionalExpression conditional {
            return Holds(conditional.WhenTrue) || Holds(conditional.WhenFalse)
        }
        if value is BoundSwitchExpression choice {
            for arm in choice.Arms {
                if Holds(arm.Result) {
                    return true
                }
            }
            return false
        }
        if value is BoundBlockExpression block {
            return Holds(block.Expression) || AppendsPlatformNewline(block)
        }
        if value is BoundVariableExpression variable {
            return ReachingValueHolds(variable)
        }
        if value is BoundFieldAccessExpression field {
            return InitializerHolds(field)
        }
        if value is BoundCallOperationExpression call {
            return CallHolds(call)
        }
        return value is BoundArrayCreationExpression array && AnyHolds(array.Elements)
    }

    private func AnyHolds(texts ImmutableArray[BoundExpression]) bool {
        for text in texts {
            if Holds(text) {
                return true
            }
        }
        return false
    }

    /// gsc emits before it runs the analyzers, and emitting replaces an interpolated text in the initializer
    /// of a field by a block that appends each hole to a string handler.
    private func AppendsPlatformNewline(block BoundBlockExpression) bool {
        for statement in block.Statements {
            if statement is BoundExpressionStatement step &&
                step.Expression is BoundCallOperationExpression call &&
                call.CalledFunction.Name == "AppendFormatted" &&
                ProgramOutputNormalizationAnalyzer.IsType(
                    call.CalledFunction.ContainingType,
                    "System.Runtime.CompilerServices",
                    "DefaultInterpolatedStringHandler"
                ) &&
                AnyHolds(call.Arguments) {
                return true
            }
        }
        return false
    }

    /// The calls are compared by their type too: another method with one of these names can give any text.
    private func CallHolds(call BoundCallOperationExpression) bool {
        let method = call.CalledFunction
        if method.Name == "GetBytes" {
            return (
                ProgramOutputNormalizationAnalyzer.IsType(method.ContainingType, "System.Text", "Encoding") ||
                    ProgramOutputNormalizationAnalyzer.IsType(method.ContainingType, "System.Text", "UTF8Encoding")
            ) &&
                AnyHolds(call.Arguments)
        }
        if !ProgramOutputNormalizationAnalyzer.IsType(method.ContainingType, "System", "String") {
            return false
        }
        if method.Name == "ReplaceLineEndings" {
            return call.Arguments.IsEmpty &&
                (call is not BoundImportedInstanceCallExpression instance || CanHoldNewline(instance.Receiver))
        }
        if method.Name == "Join" && HasOneValue(call) {
            return Holds(call.Arguments[1])
        }
        return (method.Name == "Join" || method.Name == "Concat") && AnyHolds(call.Arguments)
    }

    /// Whether `ReplaceLineEndings` can find a newline in [`text`](paramref): always, unless it is a constant
    /// without one of the characters that the method replaces.
    private func CanHoldNewline(text BoundExpression) bool {
        let constant = ProgramOutputNormalizationAnalyzer.ConstantText(ProgramOutputNormalizationAnalyzer.Unwrap(text))
        return constant == nil || constant.IndexOfAny("\r\n\u000C\u0085\u2028\u2029".ToCharArray()) >= 0
    }

    /// Whether `string.Join` gets an array with at most one element, and so does not use its separator. An
    /// array that is created by its length has no elements in the tree, but can hold several.
    private func HasOneValue(join BoundCallOperationExpression) bool {
        if join.Arguments.Length != 2 {
            return false
        }
        let values = ProgramOutputNormalizationAnalyzer.Unwrap(join.Arguments[1])
        if values is BoundCallOperationExpression call {
            return call.CalledFunction.Name == "Empty" &&
                ProgramOutputNormalizationAnalyzer.IsType(call.CalledFunction.ContainingType, "System", "Array")
        }
        return values is BoundArrayCreationExpression array &&
            array.LengthExpression == nil &&
            array.DimensionExpressions.IsDefaultOrEmpty &&
            array.Elements.Length <= 1
    }

    private func ReachingValueHolds(variable BoundVariableExpression) bool {
        if !sources.TryGetValue(variable.Variable, out var assigned) {
            return PackageInitializerHolds(variable.Variable)
        }
        if ProgramOutputNormalizationAnalyzer.ArgumentIndex(variable.Variable) >= 0 {
            // The syntax of the read is that of the argument itself, so its place says nothing.
            return visited.Add(assigned[0]) && Holds(assigned[0])
        }
        for source in assigned {
            if AssignmentFlow.Reaches(source.Syntax, variable.Syntax, assigned) &&
                visited.Add(source) &&
                Holds(source) {
                return true
            }
        }
        return false
    }

    /// A variable of the package that the body does not assign is judged by its initializer. Assignments in
    /// other bodies are not followed. O(n) time in the statements of the package.
    private func PackageInitializerHolds(variable VariableSymbol) bool {
        if variable is not GlobalVariableSymbol {
            return false
        }
        for statement in packageStatements {
            if statement is BoundVariableDeclaration declaration &&
                object.ReferenceEquals(declaration.Variable, variable) {
                let initializer = declaration.Initializer
                return initializer != nil && visited.Add(initializer) && Holds(initializer)
            }
        }
        return false
    }

    /// An initializer is no part of the body that reads the field. The type that declares the field, which can
    /// be a base class of the one in the access, keeps its bound form.
    private func InitializerHolds(access BoundFieldAccessExpression) bool {
        let declaring = access.InterfaceType
        if declaring != nil {
            return InitializerHolds(access.Field, declaring.StaticFieldInitializers)
        }
        var type = access.StructType
        while type != nil {
            if InitializerHolds(access.Field, type.InstanceFieldInitializers) ||
                InitializerHolds(access.Field, type.StaticFieldInitializers) {
                return true
            }
            type = type.BaseClass
        }
        return false
    }

    private func InitializerHolds(
        field FieldSymbol,
        initializers ImmutableDictionary[FieldSymbol, BoundExpression]
    ) bool -> initializers.TryGetValue(field, out var initializer) && visited.Add(initializer) && Holds(initializer)
}
