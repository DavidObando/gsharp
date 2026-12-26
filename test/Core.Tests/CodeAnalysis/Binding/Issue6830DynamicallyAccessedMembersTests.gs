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
    public static void NeedOf<T>([DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)] Type t) {}
    public static void NeedWith(System.Collections.Generic.List<string> names, [DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)] Type t) {}
    public static void NeedT<T>([DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)] T x) where T : Type {}
}
public static class GenericSink<T> where T : Type {
    public static void Need([DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)] T x) {}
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

        // Shapes from the #6873 review: an annotation on `object`, `this` of a Type-derived source method,
        // a nested call and generic targets.
        private let ReviewSource string = `package Dam
import System
import System.Diagnostics.CodeAnalysis
import System.Reflection
import DamFixture

func Loose(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) x object) {}
func Bad(p object) { Loose(p) }
class Derived : TypeDelegator {
    init(t Type) : base(t) {}
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)
    func Need() {}
}
func ThisSource(p Derived) { p.Need() }
func Wrap(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) Type -> t
func Both(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) a Type,
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) b Type
) {}
func Order(o Type) { Both(Wrap(o), o) }
func GSink[T](@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) {}
func SourceGeneric(g Type) { GSink[Object](g) }
func ImportedGeneric(h Type) { Sink.NeedOf[Object](h) }
`

        // #6873 re-review: generic-parameter targets (open and closed) and a nested source owner.
        private let GenericParameterSource string = `package Dam
import System
import System.Diagnostics.CodeAnalysis
import DamFixture

func GNeed[T Type](@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) x T) {}
func OpenSource[T Type](p T) { GNeed(p) }
func ClosedSource(p Type) { GNeed[Type](p) }
func ClosedImported(p Type) { Sink.NeedT[Type](p) }
func ClosedImportedOwner(p Type) { GenericSink[Type].Need(p) }
class Outer {
    class Inner {
        func Sink(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) {}
    }
}
func Nested(i Outer.Inner, n Type) { i.Sink(n) }
`

        // #6873 re-review: enclosing generic arguments, closed and open, in both message arguments.
        private let GenericOwnerSource string = `package Dam
import System
import System.Collections.Generic
import System.Diagnostics.CodeAnalysis
import DamFixture

class Box[T] {
    class Slot {
        func Sink(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) {}
    }
    func Open(s Slot, o Type) { s.Sink(o) }
}
func Closed(s Box[Object].Slot, c Type) { s.Sink(c) }
class Bag[T] {
    interface ISlot {
        func Sink(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type);
    }
}
func ClosedInterface(s Bag[Object].ISlot, q Type) { s.Sink(q) }
func ListParam(items List[Type], b Type) { Sink.Need(b) }
func ReflectedList(r Type) { Sink.NeedWith(List[string](), r) }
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
                "'DamFixture.Sink.Need(Type)'. The parameter 'p' of method 'Dam.<Program>.Partial(Type)' does not have matching " +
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

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func AnnotationOnAnUninterestingType_IsIgnored(mode MetadataModelMode) {
        let diagnostics = Compile(ReviewSource, mode, trim: true)
        Assert.DoesNotContain(
            diagnostics,
            (d Diagnostic) -> d.Location.Span.Start > ReviewSource.IndexOf("func Bad(", StringComparison.Ordinal) &&
                d.Location.Span.Start < ReviewSource.IndexOf("class Derived", StringComparison.Ordinal)
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func SourceInstanceMethodOfATypeDerivedType_AnnotatesThis(mode MetadataModelMode) {
        let diagnostics = Compile(ReviewSource, mode, trim: true)
        let site = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "IL2070")
        Assert.Equal(ReviewSource.IndexOf("p.Need()", StringComparison.Ordinal), site.Location.Span.Start)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func NestedCallSites_AreReportedInSourceOrder(mode MetadataModelMode) {
        let diagnostics = Compile(ReviewSource, mode, trim: true)
        let order = ReviewSource.IndexOf("func Order(", StringComparison.Ordinal)
        let starts = diagnostics
            .Where(
                (d Diagnostic) -> d.Id == "IL2067" &&
                    d.Location.Span.Start > order &&
                    d.Location.Span.Start < ReviewSource.IndexOf("func GSink", StringComparison.Ordinal)
            )
            .Select((d Diagnostic) -> d.Location.Span.Start)
            .ToArray()
        Assert.Equal(
            []int32{
                ReviewSource.IndexOf("Wrap(o)", StringComparison.Ordinal) + 5,
                ReviewSource.IndexOf(", o)", StringComparison.Ordinal) + 2
            },
            starts
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GenericTargets_NameTheirGenericParameters(mode MetadataModelMode) {
        let diagnostics = Compile(ReviewSource, mode, trim: true)
        Assert.Contains(
            "in call to 'Dam.<Program>.GSink<T>(Type)'",
            diagnostics.Single((d Diagnostic) -> d.Message.Contains("parameter 'g'")).Message
        )
        Assert.Contains(
            "in call to 'DamFixture.Sink.NeedOf<T>(Type)'",
            diagnostics.Single((d Diagnostic) -> d.Message.Contains("parameter 'h'")).Message
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GenericParameterTargets_AreIgnoredOpenOrClosed(mode MetadataModelMode) {
        let diagnostics = Compile(GenericParameterSource, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let nested = GenericParameterSource.IndexOf("class Outer", StringComparison.Ordinal)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.Id == "IL2067" && d.Location.Span.Start < nested)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func NestedSourceOwners_AreQualifiedByTheirOuterTypes(mode MetadataModelMode) {
        let diagnostics = Compile(GenericParameterSource, mode, trim: true)
        let site = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "IL2067")
        Assert.Contains("in call to 'Dam.Outer.Inner.Sink(Type)'", site.Message)
        Assert.Contains("of method 'Dam.<Program>.Nested(Outer.Inner, Type)'", site.Message)
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GenericEnclosingOwners_KeepTheirGenericArguments(mode MetadataModelMode) {
        let diagnostics = Compile(GenericOwnerSource, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let suffix = " does not have matching annotations. The source value must declare at least the same " +
            "requirements as those declared on the target location it is assigned to."
        Assert.Equal(
            "'t' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'Dam.Box<T>.Slot.Sink(Type)'. The parameter 'o' of method 'Dam.Box<T>.Open(Box<T>.Slot, Type)'" +
                suffix,
            diagnostics.Single((d Diagnostic) -> d.Message.Contains("parameter 'o'")).Message
        )
        Assert.Equal(
            "'t' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'Dam.Box<Object>.Slot.Sink(Type)'. The parameter 'c' of method 'Dam.<Program>.Closed(Box<Object>.Slot, Type)'" +
                suffix,
            diagnostics.Single((d Diagnostic) -> d.Message.Contains("parameter 'c'")).Message
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func NestedInterfaceOwners_KeepTheReceiverArguments(mode MetadataModelMode) {
        let diagnostics = Compile(GenericOwnerSource, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let suffix = " does not have matching annotations. The source value must declare at least the same " +
            "requirements as those declared on the target location it is assigned to."
        Assert.Equal(
            "'t' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'Dam.Bag<Object>.ISlot.Sink(Type)'. The parameter 'q' of method " +
                "'Dam.<Program>.ClosedInterface(Bag<Object>.ISlot, Type)'" +
                suffix,
            diagnostics.Single((d Diagnostic) -> d.Message.Contains("parameter 'q'")).Message
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ImportedGenericParameterTypes_KeepTheirArguments(mode MetadataModelMode) {
        let diagnostics = Compile(GenericOwnerSource, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let suffix = " does not have matching annotations. The source value must declare at least the same " +
            "requirements as those declared on the target location it is assigned to."
        Assert.Equal(
            "'t' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'DamFixture.Sink.Need(Type)'. The parameter 'b' of method " +
                "'Dam.<Program>.ListParam(List<Type>, Type)'" +
                suffix,
            diagnostics.Single((d Diagnostic) -> d.Message.Contains("parameter 'b'")).Message
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ReflectedGenericParameterTypes_KeepTheirArguments(mode MetadataModelMode) {
        let diagnostics = Compile(GenericOwnerSource, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let suffix = " does not have matching annotations. The source value must declare at least the same " +
            "requirements as those declared on the target location it is assigned to."
        Assert.Equal(
            "'t' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'DamFixture.Sink.NeedWith(List<String>, Type)'. The parameter 'r' of method " +
                "'Dam.<Program>.ReflectedList(Type)'" +
                suffix,
            diagnostics.Single((d Diagnostic) -> d.Message.Contains("parameter 'r'")).Message
        )
    }
}
