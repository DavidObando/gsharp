// <copyright file="Issue6830DynamicallyAccessedMembersTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import Xunit

/// ADR-0241 slice 2 (issue #6830): build-time IL2067 and IL2070 for bare parameter sources. The
/// build-time set must stay a subset of ILLink's, so every indirect operand reports nothing.
open class Issue6830DynamicallyAccessedMembersTests {
    shared {
        private let Fixture string = `using System;
using System.Diagnostics.CodeAnalysis;
namespace DamFixture;
public static class Sink {
    public static void Need([DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)] Type t) {}
    public static void Plain(Type t) {}
}
`

        private let Source string = `package Dam
import System
import System.Diagnostics.CodeAnalysis
import System.Reflection
import DamFixture

func Create(t Type) object? -> Activator.CreateInstance(t)
func Methods(t Type) []MethodInfo -> t.GetMethods()
func Imported(t Type) { Sink.Need(t) }
func Partial(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicFields) p Type) { Sink.Need(p) }
func Lambda() {
    let f = func(u Type) { Sink.Need(u) }
    f(typeof(Object))
}
func ViaSource(s Type) { Use(s) }
func Use(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) {}
func Enough(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) []MethodInfo {
    Sink.Need(t)
    return t.GetMethods()
}
func Everything(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.All) t Type) { Sink.Need(t) }
func Unannotated(t Type) { Sink.Plain(t) }
func FromLocal(t Type) object? {
    let local = t
    return Activator.CreateInstance(local)
}
func Either(a Type, b Type, first bool) object? -> Activator.CreateInstance(if first { a } else { b })
func OrDefault(t Type?) object? -> Activator.CreateInstance(t ?? typeof(Object))
func Known() object? -> Activator.CreateInstance(typeof(Object))
func Captured(t Type) {
    let f = func() { Sink.Need(t) }
    f()
}
func Returned() Type -> typeof(Object)
func FromReturn() { Sink.Need(Returned()) }
@RequiresUnreferencedCode("caller")
func InRequires(t Type) { Sink.Need(t) }
@UnconditionalSuppressMessage("Trimming", "IL2067")
func Suppressed(t Type) { Sink.Need(t) }
@RequiresUnreferencedCode("caller")
func RequiresLambda() {
    let f = func(u Type) { Sink.Need(u) }
    f(typeof(Object))
}
`

        private func Compile(
            source string,
            mode MetadataModelMode,
            trim bool,
            severity DiagnosticSeverityOptions? = nil
        ) ImmutableArray[Diagnostic] {
            using let modeOverride = MetadataModel.Override(mode)
            using let fixture = CSharpFixture(Fixture)
            using let resolver = fixture.RuntimeReferences()
            let compilation = Compilation(resolver, SyntaxTree.Parse(SourceText.From(source)))
            compilation.EnableTrimAnalyzer = trim
            compilation.SeverityOptions = severity
            return compilation.GetDiagnostics()
        }

        private func CallCount(counters IReadOnlyDictionary[string, int64]) int64 {
            return if counters.TryGetValue("trim-dataflow.calls", out var value) { value } else { 0 }
        }

        private func Sites(diagnostics ImmutableArray[Diagnostic], source string) []string -> diagnostics
            .Where((d Diagnostic) -> d.Id == "IL2067" || d.Id == "IL2070")
            .Select(
                (d Diagnostic) -> "${d.Id}:${source.Substring(d.Location.Span.Start, d.Location.Span.Length)}@" +
                    "${source.LastIndexOf("func ", d.Location.Span.Start, StringComparison.Ordinal)}"
            )
            .ToArray()

        private func At(source string, id string, operand string, function string) string {
            let start = source.IndexOf(function, StringComparison.Ordinal)
            Assert.True(start >= 0, function)
            return "${id}:${operand}@${source.LastIndexOf("func ", start + 5, StringComparison.Ordinal)}"
        }
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func DirectParameterOperands_ReportOnlyTheUnsatisfiedRequirements(mode MetadataModelMode) {
        let diagnostics = Compile(Source, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let expected = []string{
            At(Source, "IL2067", "t", "func Create("),
            At(Source, "IL2070", "t", "func Methods("),
            At(Source, "IL2067", "t", "func Imported("),
            At(Source, "IL2067", "p", "func Partial("),
            At(Source, "IL2067", "u", "func Lambda("),
            At(Source, "IL2067", "s", "func ViaSource(")
        }
        Assert.Equal(expected, Sites(diagnostics, Source))
        let partial = diagnostics.Single(
            (d Diagnostic) -> d.Id == "IL2067" &&
                d.Location.Span.Start > Source.IndexOf("func Partial(", StringComparison.Ordinal) &&
                d.Location.Span.Start < Source.IndexOf("func Lambda(", StringComparison.Ordinal)
        )
        Assert.Equal(DiagnosticSeverity.Warning, partial.Severity)
        Assert.Equal(
            "'t' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'DamFixture.Sink.Need(Type)'. The parameter 'p' of method 'Partial(Type)' does not have matching " +
                "annotations. The source value must declare at least the same requirements as those declared on " +
                "the target location it is assigned to.",
            partial.Message
        )
        let methods = diagnostics.Single((d Diagnostic) -> d.Id == "IL2070")
        Assert.StartsWith(
            "'this' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'System.Type.GetMethods()'.",
            methods.Message
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GateOff_ReportsNothingAndDoesNoWork(mode MetadataModelMode) {
        var off = ImmutableArray[Diagnostic].Empty
        let offCounters = CompilerEventRecorder.Measure(
            "issue6830-gate-off",
            () -> {
                off = Compile(Source, mode, trim: false)
            }
        )
        Assert.DoesNotContain(off, (d Diagnostic) -> d.Id == "IL2067" || d.Id == "IL2070")
        Assert.Equal(0L, CallCount(offCounters))
        let onCounters = CompilerEventRecorder.Measure(
            "issue6830-gate-on",
            () -> {
                let _ = Compile(Source, mode, trim: true)
            }
        )
        // One visit per bound call whose target or `this` is annotated: Create, Methods, Imported, Partial,
        // the lambda, ViaSource, Enough (2), Everything, FromLocal, Either, OrDefault, Known, Captured,
        // FromReturn, InRequires, Suppressed and the RequiresLambda lambda.
        Assert.Equal(18L, CallCount(onCounters))
    }

    @Fact
    func BuildOnlySuppressions_SilenceTheBuildCopy() {
        let source = `import System
func Create(t Type) object? -> Activator.CreateInstance(t)
@SuppressDiagnostic("IL2067")
func Silenced(t Type) object? -> Activator.CreateInstance(t)
`
        let reported = Compile(source, MetadataModelMode.Handles, trim: true)
        let single = Assert.Single(reported, (d Diagnostic) -> d.Id == "IL2067")
        Assert.Equal(source.IndexOf("(t)", StringComparison.Ordinal) + 1, single.Location.Span.Start)
        let noWarn = Compile(
            source,
            MetadataModelMode.Handles,
            trim: true,
            DiagnosticSeverityOptions.FromCommandLineArguments([]string{"/nowarn:IL2067"})
        )
        Assert.DoesNotContain(noWarn, (d Diagnostic) -> d.Id == "IL2067")
        let asError = Compile(
            source,
            MetadataModelMode.Handles,
            trim: true,
            DiagnosticSeverityOptions.FromCommandLineArguments([]string{"/gsdiag:IL2067=error"})
        )
        Assert.Equal(DiagnosticSeverity.Error, Assert.Single(asError, (d Diagnostic) -> d.Id == "IL2067").Severity)
    }
}
