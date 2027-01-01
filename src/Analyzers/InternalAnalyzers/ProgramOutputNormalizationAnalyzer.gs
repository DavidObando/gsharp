// <copyright file="ProgramOutputNormalizationAnalyzer.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable

/// GSA0011 (issue #6769): a test compares a program's raw console output
/// with an expected string that holds `\n`. `Console.WriteLine` writes
/// `Environment.NewLine`, so the comparison fails on Windows (#1011, #6659,
/// #6755, #6758). Wrap the output in `ProgramOutput.Text(...)` first.
///
/// The rule reports the actual argument of an xUnit `Assert.Equal`,
/// `NotEqual`, `StartsWith`, `EndsWith`, `Contains` or `DoesNotContain`
/// call whose expected argument is a constant string that holds `\n`, when
/// the actual argument is raw program output:
/// - `Output` or `ErrorOutput` of `EmittedOracleResult`;
/// - a property or a call to a method marked `@RawProgramOutput` (issue
/// #6836);
/// - `ReadToEnd()` (or an awaited `ReadToEndAsync()`) of a
/// `Process.StandardOutput` / `Process.StandardError` stream;
/// - `Trim`, `TrimEnd` or `TrimStart` of raw output;
/// - a local or parameter whose every assignment in the body is raw output.
/// The expected argument is a literal, a `const`, or a local whose every
/// assignment in the body is one.
///
/// Limitations: the rule reads one body, so output returned by an unmarked
/// helper or captured through `Console.SetOut` is not seen. Such helpers
/// normalize at their return (see `ProgramOutput`) or carry
/// `@RawProgramOutput`. The attribute is read from same-compilation members
/// only; imported members do not expose their CLR attributes here.
///
/// GSA0012 enforces the style that this comparison needs: tests write
/// expected text in `\n` on every platform. It reports the expected argument
/// of the same assertions when it holds `Environment.NewLine`, also where the
/// actual text holds it too, and every conversion of a text to
/// `Environment.NewLine`. An expectation that a helper takes as a parameter
/// or returns is not seen.
@GSharpDiagnosticAnalyzer
class ProgramOutputNormalizationAnalyzer : GSharpDiagnosticAnalyzer {
    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    private var _supportedDiagnostics ImmutableArray[DiagnosticDescriptor] = ImmutableArray.Create(
        DiagnosticDescriptors.ProgramOutputNotNormalized,
        DiagnosticDescriptors.PlatformNewlineInTestText
    )

    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> _supportedDiagnostics

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override func Initialize(context AnalysisContext) {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None)
        context.EnableConcurrentExecution()
        context.ConfigureScope(AnalyzerScope.MemberBody)
        context.RegisterBoundBodyAction(AnalyzeBlock)
    }

    shared {
        private const RawOutputAttributeName string = "RawProgramOutputAttribute"

        private func AnalyzeBlock(context BoundBodyAnalysisContext) {
            var sources Dictionary[Symbol, List[BoundExpression]]? = nil
            for block in context.Bodies {
                for node in block.DescendantsAndSelf() {
                    if node is not BoundCallOperationExpression call {
                        continue
                    }
                    let isAssertion = IsStringAssertion(call)
                    if !isAssertion && !IsStringReplacement(call) {
                        continue
                    }
                    sources = sources ?? CollectSources(context)
                    let platformText = if isAssertion { ArgumentSyntax(call, 0) } else { call.Syntax }
                    let holdsPlatformNewline = if isAssertion {
                        HoldsPlatformNewline(call.Arguments[0], sources)
                    } else {
                        ConvertsToPlatformNewline(call, sources)
                    }
                    if platformText != nil && holdsPlatformNewline {
                        context.ReportDiagnostic(
                            Diagnostic.Create(DiagnosticDescriptors.PlatformNewlineInTestText, platformText.Location)
                        )
                    }
                    if !isAssertion {
                        continue
                    }
                    let actual = call.Arguments[1]
                    if !HoldsLineFeed(call.Arguments[0], sources, HashSet[Symbol](SymbolEqualityComparer.Default)) {
                        continue
                    }
                    let syntax = ArgumentSyntax(call, 1)
                    if syntax != nil && IsRawOutput(actual, sources, HashSet[Symbol](SymbolEqualityComparer.Default)) {
                        context.ReportDiagnostic(
                            Diagnostic.Create(DiagnosticDescriptors.ProgramOutputNotNormalized, syntax.Location)
                        )
                    }
                }
            }
        }

        private func IsStringAssertion(call BoundCallOperationExpression) bool {
            let method = call.CalledFunction
            let type Symbol? = method.ContainingType
            if !IsType(type, "Xunit", "Assert") || call.Arguments.Length < 2 {
                return false
            }
            switch method.Name {
                case "Equal", "NotEqual", "StartsWith", "EndsWith", "Contains", "DoesNotContain" {
                    return true
                }
                default {
                    return false
                }
            }
        }

        /// Whether [`call`](paramref) is `string.ReplaceLineEndings` or `string.Replace`.
        private func IsStringReplacement(call BoundCallOperationExpression) bool -> (
            call.CalledFunction.Name == "ReplaceLineEndings" || call.CalledFunction.Name == "Replace"
        ) &&
            IsType(call.CalledFunction.ContainingType, "System", "String")

        /// Whether a string replacement turns newlines into `Environment.NewLine`, which its last
        /// text argument then holds. `ReplaceLineEndings()` does so too, but tests of raw bytes may
        /// use it, so only `HoldsPlatformNewline` counts it.
        private func ConvertsToPlatformNewline(
            call BoundCallOperationExpression,
            sources Dictionary[Symbol, List[BoundExpression]]
        ) bool {
            let index = if call.CalledFunction.Name == "Replace" { 1 } else { 0 }
            return call.Arguments.Length > index && HoldsPlatformNewline(call.Arguments[index], sources)
        }

        private func HoldsPlatformNewline(
            text BoundExpression,
            sources Dictionary[Symbol, List[BoundExpression]]
        ) bool -> HoldsPlatformNewline(text, sources, HashSet[Symbol](SymbolEqualityComparer.Default))

        /// Whether [`text`](paramref) is built with `Environment.NewLine`. A conversion that names it
        /// does not count, because it is reported itself. O(n) time in the expression and its locals.
        private func HoldsPlatformNewline(
            text BoundExpression,
            sources Dictionary[Symbol, List[BoundExpression]],
            visited HashSet[Symbol]
        ) bool {
            let value = Unwrap(text)
            if value is BoundPropertyReferenceOperationExpression property {
                let referenced = property.ReferencedProperty
                return referenced != nil &&
                    referenced.Name == "NewLine" &&
                    IsType(referenced.ContainingType, "System", "Environment")
            }
            if value is BoundBinaryOperationExpression binary {
                return HoldsPlatformNewline(binary.Left, sources, visited) ||
                    HoldsPlatformNewline(binary.Right, sources, visited)
            }
            if value is BoundInterpolatedStringExpression interpolated {
                for part in interpolated.Parts {
                    let hole = part.Value
                    if hole != nil && HoldsPlatformNewline(hole, sources, visited) {
                        return true
                    }
                }
                return false
            }
            if value is BoundVariableExpression variable {
                return AllSources(
                    variable.Variable,
                    sources,
                    visited,
                    (source BoundExpression) -> HoldsPlatformNewline(source, sources, visited)
                )
            }
            if value is BoundFieldAccessExpression field {
                return NamesPlatformNewline(field.Field)
            }
            if value is BoundCallOperationExpression call {
                switch call.CalledFunction.Name {
                    case "ReplaceLineEndings" {
                        return call.Arguments.IsEmpty
                    }
                    case "Join", "Concat", "GetBytes" {
                        return AnyHoldsPlatformNewline(call.Arguments, sources, visited)
                    }
                }
            }
            return value is BoundArrayCreationExpression array &&
                AnyHoldsPlatformNewline(array.Elements, sources, visited)
        }

        private func AnyHoldsPlatformNewline(
            texts ImmutableArray[BoundExpression],
            sources Dictionary[Symbol, List[BoundExpression]],
            visited HashSet[Symbol]
        ) bool {
            for text in texts {
                if HoldsPlatformNewline(text, sources, visited) {
                    return true
                }
            }
            return false
        }

        /// Whether [`field`](paramref) is a string whose initializer names `NewLine`. The initializer is a body of
        /// its own, so only its syntax can be read here.
        private func NamesPlatformNewline(field FieldSymbol) bool {
            let initializer = (field.Declaration as FieldDeclarationSyntax)?.Initializer
            if initializer == nil || field.Type != TypeSymbol.String {
                return false
            }
            for node in initializer.DescendantNodesAndSelf() {
                if node is NameExpressionSyntax name && name.IdentifierToken.Text == "NewLine" {
                    return true
                }
            }
            return false
        }

        /// Whether [`expected`](paramref) is a constant string that holds `\n`: a literal, a
        /// `const`, or a local whose every assignment in the body is one.
        private func HoldsLineFeed(
            expected BoundExpression,
            sources Dictionary[Symbol, List[BoundExpression]],
            visited HashSet[Symbol]
        ) bool {
            let value = Unwrap(expected)
            var constant object? = nil
            if value.ConstantValue.HasValue {
                constant = value.ConstantValue.Value
            } else if value is BoundFieldAccessExpression field {
                constant = field.Field.ConstantValue
            } else if value is BoundVariableExpression variable {
                if variable.Variable is GlobalVariableSymbol global && global.ConstantValue != nil {
                    constant = global.ConstantValue
                } else {
                    return AllSources(
                        variable.Variable,
                        sources,
                        visited,
                        (source BoundExpression) -> HoldsLineFeed(source, sources, visited)
                    )
                }
            }
            return constant is string text && text.Contains('\n')
        }

        private func AllSources(
            variable Symbol,
            sources Dictionary[Symbol, List[BoundExpression]],
            visited HashSet[Symbol],
            predicate(BoundExpression) -> bool
        ) bool {
            if !visited.Add(variable) || !sources.TryGetValue(variable, out var assigned) {
                return false
            }
            for source in assigned {
                if !predicate(source) {
                    return false
                }
            }
            return true
        }

        private func CollectSources(context BoundBodyAnalysisContext) Dictionary[Symbol, List[BoundExpression]] {
            let sources = Dictionary[Symbol, List[BoundExpression]](SymbolEqualityComparer.Default)
            for block in context.Bodies {
                for node in block.DescendantsAndSelf() {
                    if node is BoundVariableDeclaration declaration {
                        let initializer BoundExpression? = declaration.Initializer
                        if initializer != nil {
                            AddSource(sources, declaration.Variable, initializer)
                        }
                    } else if node is BoundAssignmentExpression assignment {
                        AddSource(sources, assignment.Variable, assignment.Value)
                    }
                }
            }
            return sources
        }

        private func AddSource(
            sources Dictionary[Symbol, List[BoundExpression]],
            variable Symbol,
            value BoundExpression
        ) {
            if !sources.TryGetValue(variable, out var list) {
                list = List[BoundExpression]()
                sources[variable] = list
            }
            list.Add(value)
        }

        private func IsRawOutput(
            expression BoundExpression,
            sources Dictionary[Symbol, List[BoundExpression]],
            visited HashSet[Symbol]
        ) bool {
            let value = Unwrap(expression)
            if value is BoundPropertyReferenceOperationExpression property {
                let referenced = property.ReferencedProperty
                return referenced != nil &&
                    (
                        IsType(referenced.ContainingType, "GSharp.Tests", "EmittedOracleResult") &&
                            (referenced.Name == "Output" || referenced.Name == "ErrorOutput") ||
                            IsMarkedRaw(referenced)
                    )
            }
            if value is BoundCallOperationExpression marked && IsMarkedRaw(marked.CalledFunction) {
                return true
            }
            if value is BoundAwaitExpression awaited {
                return Unwrap(awaited.Expression) is BoundImportedInstanceCallExpression asyncRead &&
                    asyncRead.Method.Name == "ReadToEndAsync" &&
                    IsProcessStream(asyncRead.Receiver)
            }
            if value is BoundImportedInstanceCallExpression call {
                switch call.Method.Name {
                    case "ReadToEnd" {
                        return IsProcessStream(call.Receiver)
                    }
                    case "Trim", "TrimEnd", "TrimStart" {
                        // Compare by name: imported methods come from a MetadataLoadContext in real builds.
                        return call.Method.DeclaringType?.FullName == "System.String" &&
                            IsRawOutput(call.Receiver, sources, visited)
                    }
                    default {
                        return false
                    }
                }
            }
            if value is BoundVariableExpression variable {
                // `output = output.Trim()` keeps raw output raw when an assignment before this read
                // proves it raw. Without a self-trim, every assignment must be raw, as before.
                let local = variable.Variable
                if !visited.Add(local) || !sources.TryGetValue(local, out var assigned) {
                    return false
                }
                let readStart = variable.Syntax?.Span.Start ?? -1
                var selfTrimmed = false
                var groundedBeforeRead = false
                for source in assigned {
                    if IsTrimOf(source, local) {
                        selfTrimmed = true
                        continue
                    }
                    if !IsRawOutput(source, sources, visited) {
                        return false
                    }
                    let sourceStart = source.Syntax?.Span.Start ?? -1
                    if sourceStart >= 0 && sourceStart < readStart {
                        groundedBeforeRead = true
                    }
                }
                return assigned.Count > 0 && (!selfTrimmed || groundedBeforeRead)
            }
            return false
        }

        /// Whether [`source`](paramref) is `Trim`, `TrimEnd` or `TrimStart`, possibly repeated, of
        /// [`variable`](paramref) itself.
        private func IsTrimOf(source BoundExpression, variable Symbol) bool {
            var current = Unwrap(source)
            while current is BoundImportedInstanceCallExpression call &&
                (call.Method.Name == "Trim" || call.Method.Name == "TrimEnd" || call.Method.Name == "TrimStart") &&
                call.Method.DeclaringType?.FullName == "System.String" {
                current = Unwrap(call.Receiver)
            }
            return current is BoundVariableExpression self &&
                SymbolEqualityComparer.Default.Equals(self.Variable, variable)
        }

        private func IsMarkedRaw(member Symbol) bool {
            for attribute in member.GetAttributes() {
                if attribute.AttributeClass?.Name == RawOutputAttributeName {
                    return true
                }
            }
            return false
        }

        private func IsProcessStream(receiver BoundExpression) bool {
            let referenced = (Unwrap(receiver) as BoundPropertyReferenceOperationExpression)?.ReferencedProperty
            return referenced != nil &&
                IsType(referenced.ContainingType, "System.Diagnostics", "Process") &&
                (referenced.Name == "StandardOutput" || referenced.Name == "StandardError")
        }

        /// Whether [`type`](paramref) is `ns.name`. An imported type's `Name` is its full name.
        private func IsType(type Symbol?, ns string, name string) bool -> type != nil &&
            type.ContainingNamespace == ns &&
            (type.Name == name || type.Name == ns + "." + name)

        /// The syntax of argument [`index`](paramref) of [`call`](paramref). A bound argument's own
        /// syntax can be the whole call.
        private func ArgumentSyntax(call BoundCallOperationExpression, index int32) SyntaxNode? {
            var syntax SyntaxNode? = call.Syntax
            while syntax != nil && syntax is not CallExpressionSyntax {
                syntax = if syntax is AccessorExpressionSyntax accessor { accessor.RightPart } else { nil }
            }
            if syntax is CallExpressionSyntax callSyntax && callSyntax.Arguments.Count == call.Arguments.Length {
                return callSyntax.Arguments[index]
            }
            return nil
        }

        private func Unwrap(expression BoundExpression) BoundExpression {
            var current = expression
            while current is BoundConversionExpression conversion {
                current = conversion.Expression
            }
            return current
        }
    }
}
