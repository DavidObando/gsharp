// <copyright file="Issue6831DynamicallyAccessedMembersReturnTests.cs" company="GSharp">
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

/// ADR-0241 slice 3 (issue #6831): build-time IL2072 and IL2075 when the operand is the return value of a
/// call. Locals, casts, generic sources and ILLink intrinsics report nothing, so the build-time set stays a
/// subset of ILLink's.
open class Issue6831DynamicallyAccessedMembersReturnTests {
    shared {
        private let Fixture string = `using System;
using System.Diagnostics.CodeAnalysis;
namespace DamReturnFixture;
public static class Sink {
    public static void Need([DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)] Type t) {}
}
public static class Source {
    public static Type Plain() => typeof(object);
    public static object Boxed() => typeof(object);
    [return: DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)]
    public static Type Annotated() => typeof(object);
    [return: DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicFields)]
    public static Type Fields() => typeof(object);
    public static T Same<T>(T value) => value;
    public static Type PickFrom(System.Collections.Generic.List<string> names) => typeof(object);
    public static Type PickFromArray(System.Collections.Generic.List<string>[] names) => typeof(object);
}
public static class Holder<T> {
    public static Type Get() => typeof(T);
}
`

        private let Source string = `package DamReturn
import System
import System.Diagnostics.CodeAnalysis
import System.Reflection
import DamReturnFixture

func Pick() Type -> typeof(Object)
@return:DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods)
func Good() Type -> typeof(Object)
func Create() object? -> Activator.CreateInstance(Source.Plain())
func Methods() []MethodInfo -> Source.Plain().GetMethods()
func FromSource() { Sink.Need(Pick()) }
func Partial() { Sink.Need(Source.Fields()) }
func InLambda() {
    let f = func() { Sink.Need(Source.Plain()) }
    f()
}
func Annotated() { Sink.Need(Source.Annotated()) }
func AnnotatedSource() []MethodInfo -> Good().GetMethods()
func Intrinsic(o Object) []MethodInfo -> o.GetType().GetMethods()
func ByName() { Sink.Need(Type.GetType("System.Object")) }
func Generic() { Sink.Need(Source.Same(typeof(Object))) }
func GenericOwner() { Sink.Need(Holder[Object].Get()) }
func FromLocal() {
    let t = Source.Plain()
    Sink.Need(t)
}
func Cast() { Sink.Need(cast[Type](Source.Boxed())) }
@RequiresUnreferencedCode("caller")
func InRequires() { Sink.Need(Source.Plain()) }
@UnconditionalSuppressMessage("Trimming", "IL2072")
func Suppressed() { Sink.Need(Source.Plain()) }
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

        private func IsDataflow(d Diagnostic) bool -> d.Id == "IL2067" ||
            d.Id == "IL2070" ||
            d.Id == "IL2072" ||
            d.Id == "IL2075"

        private func Sites(diagnostics ImmutableArray[Diagnostic], source string) []string -> diagnostics
            .Where((d Diagnostic) -> IsDataflow(d))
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

        private func CallCount(counters IReadOnlyDictionary[string, int64]) int64 {
            return if counters.TryGetValue("trim-dataflow.calls", out var value) { value } else { 0 }
        }
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func DirectReturnOperands_ReportOnlyTheUnsatisfiedRequirements(mode MetadataModelMode) {
        let diagnostics = Compile(Source, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let expected = []string{
            At(Source, "IL2072", "Plain()", "func Create("),
            At(Source, "IL2075", "Plain()", "func Methods("),
            At(Source, "IL2072", "Pick()", "func FromSource("),
            At(Source, "IL2072", "Fields()", "func Partial("),
            At(Source, "IL2072", "Plain()", "func InLambda(")
        }
        Assert.Equal(expected, Sites(diagnostics, Source))
        let partial = diagnostics.Single(
            (d Diagnostic) -> d.Id == "IL2072" &&
                d.Location.Span.Start > Source.IndexOf("func Partial(", StringComparison.Ordinal) &&
                d.Location.Span.Start < Source.IndexOf("func InLambda(", StringComparison.Ordinal)
        )
        Assert.Equal(DiagnosticSeverity.Warning, partial.Severity)
        Assert.Equal(
            "'t' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'DamReturnFixture.Sink.Need(Type)'. The return value of method 'DamReturnFixture.Source.Fields()' " +
                "does not have matching annotations. The source value must declare at least the same requirements " +
                "as those declared on the target location it is assigned to.",
            partial.Message
        )
        Assert.StartsWith(
            "'this' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'System.Type.GetMethods()'. The return value of method 'DamReturnFixture.Source.Plain()'",
            diagnostics.Single((d Diagnostic) -> d.Id == "IL2075").Message
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GateOff_ReportsNothingAndDoesNoWork(mode MetadataModelMode) {
        var off = ImmutableArray[Diagnostic].Empty
        let offCounters = CompilerEventRecorder.Measure(
            "issue6831-gate-off",
            () -> {
                off = Compile(Source, mode, trim: false)
            }
        )
        Assert.DoesNotContain(off, (d Diagnostic) -> IsDataflow(d))
        Assert.Equal(0L, CallCount(offCounters))
        var first = ImmutableArray[Diagnostic].Empty
        let onCounters = CompilerEventRecorder.Measure(
            "issue6831-gate-on",
            () -> {
                first = Compile(Source, mode, trim: true)
            }
        )
        // One visit per bound call whose target or `this` is annotated; a source call is not counted again.
        // Sink.Need: FromSource, Partial, the lambda, Annotated, ByName, Generic, GenericOwner, FromLocal, Cast,
        // InRequires, Suppressed; Activator.CreateInstance: Create; Type.GetMethods: Methods, AnnotatedSource,
        // Intrinsic.
        Assert.Equal(15L, CallCount(onCounters))
        Assert.Equal(Sites(first, Source), Sites(Compile(Source, mode, trim: true), Source))
    }

    @Fact
    func BuildOnlySuppressions_SilenceTheBuildCopy() {
        let source = `import System
import System.Reflection
func Pick() Type -> typeof(Object)
func Methods() []MethodInfo -> Pick().GetMethods()
@SuppressDiagnostic("IL2075")
func Silenced() []MethodInfo -> Pick().GetMethods()
`
        let reported = Compile(source, MetadataModelMode.Handles, trim: true)
        let single = Assert.Single(reported, (d Diagnostic) -> d.Id == "IL2075")
        Assert.Equal(source.IndexOf("Pick().GetMethods()", StringComparison.Ordinal), single.Location.Span.Start)
        let noWarn = Compile(
            source,
            MetadataModelMode.Handles,
            trim: true,
            DiagnosticSeverityOptions.FromCommandLineArguments([]string{"/nowarn:IL2075"})
        )
        Assert.DoesNotContain(noWarn, (d Diagnostic) -> d.Id == "IL2075")
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func TopLevelStatements_ReportReturnSources(mode MetadataModelMode) {
        let source = `package DamReturn
import System
import System.Reflection
func Pick() Type -> typeof(Object)
class Outer {
    class Inner {
        func Pick() Type -> typeof(Object)
    }
}
let created = Activator.CreateInstance(Pick())
let methods = Pick().GetMethods()
let nested = Activator.CreateInstance(Outer.Inner().Pick())
`
        let diagnostics = Compile(source, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let suffix = " does not have matching annotations. The source value must declare at least the same " +
            "requirements as those declared on the target location it is assigned to."
        let created = diagnostics.Single(
            (d Diagnostic) -> d.Id == "IL2072" &&
                d.Location.Span.Start == source.IndexOf("Pick())", StringComparison.Ordinal)
        )
        Assert.Equal(
            "'type' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicParameterlessConstructor' in call " +
                "to 'System.Activator.CreateInstance(Type)'. The return value of method 'DamReturn.<Program>.Pick()'" +
                suffix,
            created.Message
        )
        let methods = Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "IL2075")
        Assert.Equal(source.IndexOf("Pick().GetMethods()", StringComparison.Ordinal), methods.Location.Span.Start)
        Assert.Equal(
            "'this' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicMethods' in call to " +
                "'System.Type.GetMethods()'. The return value of method 'DamReturn.<Program>.Pick()'" +
                suffix,
            methods.Message
        )
        Assert.Contains(
            diagnostics,
            (d Diagnostic) -> d.Id == "IL2072" &&
                d.Message.Contains("The return value of method 'DamReturn.Outer.Inner.Pick()'")
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GenericOwnerSources_AreNotClassifiedInSourceOrMetadata(mode MetadataModelMode) {
        let source = `package DamReturn
import System
import DamReturnFixture

class SourceHolder[T] {
    shared {
        func Get() Type -> typeof(T)
    }
}
func FromSource() object? -> Activator.CreateInstance(SourceHolder[Object].Get())
func FromMetadata() object? -> Activator.CreateInstance(Holder[Object].Get())
`
        let diagnostics = Compile(source, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> IsDataflow(d))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GenericParameterTypesOfReturnSources_KeepTheirArguments(mode MetadataModelMode) {
        let source = `package DamReturn
import System
import System.Collections.Generic
import DamReturnFixture
func Pick(names List[string]) Type -> typeof(Object)
func FromSource() object? -> Activator.CreateInstance(Pick(List[string]()))
func FromMetadata() object? -> Activator.CreateInstance(Source.PickFrom(List[string]()))
`
        let diagnostics = Compile(source, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let prefix = "'type' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicParameterlessConstructor' " +
            "in call to 'System.Activator.CreateInstance(Type)'. The return value of method "
        let suffix = " does not have matching annotations. The source value must declare at least the same " +
            "requirements as those declared on the target location it is assigned to."
        let messages = diagnostics
            .Where((d Diagnostic) -> d.Id == "IL2072")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal(
            []string{
                prefix + "'DamReturn.<Program>.Pick(List<String>)'" + suffix,
                prefix + "'DamReturnFixture.Source.PickFrom(List<String>)'" + suffix
            },
            messages
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GenericArrayParameterTypes_UseTheElementMetadataName(mode MetadataModelMode) {
        let source = `package DamReturn
import System
import System.Collections.Generic
import DamReturnFixture
func Pick(names []List[string]) Type -> typeof(Object)
func FromSource() object? -> Activator.CreateInstance(Pick([]List[string]{}))
func FromMetadata() object? -> Activator.CreateInstance(Source.PickFromArray([]List[string]{}))
`
        let diagnostics = Compile(source, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        let prefix = "'type' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicParameterlessConstructor' " +
            "in call to 'System.Activator.CreateInstance(Type)'. The return value of method "
        let suffix = " does not have matching annotations. The source value must declare at least the same " +
            "requirements as those declared on the target location it is assigned to."
        Assert.Equal(
            []string{
                prefix + "'DamReturn.<Program>.Pick(List`1[])'" + suffix,
                prefix + "'DamReturnFixture.Source.PickFromArray(List`1[])'" + suffix
            },
            diagnostics.Where((d Diagnostic) -> d.Id == "IL2072").Select((d Diagnostic) -> d.Message).ToArray()
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func RectangularGenericArrayParameterTypes_KeepTheirRank(mode MetadataModelMode) {
        let source = `package DamReturn
import System
import System.Collections.Generic
func Pick(names [,]List[string]) Type -> typeof(Object)
func FromSource(names [,]List[string]) object? -> Activator.CreateInstance(Pick(names))
`
        let diagnostics = Compile(source, mode, trim: true)
        Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
        Assert.Equal(
            "'type' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicParameterlessConstructor' in call " +
                "to 'System.Activator.CreateInstance(Type)'. The return value of method " +
                "'DamReturn.<Program>.Pick(List`1[,])' does not have matching annotations. The source value must " +
                "declare at least the same requirements as those declared on the target location it is assigned to.",
            Assert.Single(diagnostics, (d Diagnostic) -> d.Id == "IL2072").Message
        )
    }
}
