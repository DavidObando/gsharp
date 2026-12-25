// <copyright file="Issue3673NullableReceiverExtensionInferenceTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests.Fixtures
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import Xunit

/// Issue #3673: an imported generic extension method whose `this`
/// parameter is `Nullable<T>` must infer `T` from a value-typed
/// nullable receiver even when no user argument mentions `T`. The
/// extension-call argument vector presents slot 0 as
/// `NullableTypeSymbol.ClrType`, which is the *underlying* CLR type, so
/// the binder additionally retries with the lifted `Nullable<T>`
/// shape. This is what `Gsharp.Extensions.Optional.OrThrow` needs.
open class Issue3673NullableReceiverExtensionInferenceTests {
    @Fact
    func ReceiverOnlyInference_ValueTypedNullable_Binds() {
        const source = `package Probe
import GSharp.Core.Tests.Fixtures

func Run() {
    let v int32? = 7
    let unwrapped = v.UnwrapOrThrow3673("missing")
}`
        AssertBindsWithoutErrors(source)
    }

    @Fact
    func ReceiverOnlyInference_ReferenceTypedNullable_Binds() {
        const source = `package Probe
import GSharp.Core.Tests.Fixtures

func Run() {
    let s string? = "x"
    let unwrapped = s.UnwrapOrThrow3673("missing")
}`
        AssertBindsWithoutErrors(source)
    }

    @Fact
    func ArgumentDrivenInference_ValueTypedNullable_StillBinds() {
        const source = `package Probe
import GSharp.Core.Tests.Fixtures

func Run() {
    let v int32? = 7
    let value = v.UnwrapOrElse3673(1)
}`
        AssertBindsWithoutErrors(source)
    }

    /// Issue #6743: like C# (CS1929), an extension over the underlying value type does
    /// not apply to a nullable-value receiver. The old binding unwrapped the receiver
    /// and threw at run time on nil.
    @Fact
    func UnderlyingTypedExtension_OnNullableReceiver_IsRejected() {
        const source = `package Probe
import GSharp.Core.Tests.Fixtures

func Run() {
    let v int32? = 7
    let doubled = v.Double3673()
}`
        AssertRejected(source, "GS0159")
    }

    /// Issue #6743: a source extension over the underlying value type is rejected too; its
    /// receiver conversion reports the missing cast. This guards the shared rule: source
    /// receivers already reported GS0156 on main.
    @Fact
    func UnderlyingTypedSourceExtension_OnNullableReceiver_IsRejected() {
        const source = `package Probe

func (self int32) Twice6743() int32 -> self * 2

func Run() {
    let v int32? = 7
    let doubled = v.Twice6743()
}`
        AssertRejected(source, "GS0156")
    }

    /// Issue #6743: the explicit spellings still bind: `?.` lifts the call and `!!`
    /// unwraps the receiver where the author asks for it.
    /// These guard the accepted spellings, which main also bound.
    @Theory
    @InlineData("let doubled int32? = v?.Double3673()")
    @InlineData("let doubled int32 = v!!.Double3673()")
    @InlineData("let doubled int32? = v?.Twice6743()")
    @InlineData("let doubled int32 = v!!.Twice6743()")
    func ExplicitLiftOrUnwrap_OnNullableReceiver_Binds(statement string) {
        AssertBindsWithoutErrors(
            "package Probe\nimport GSharp.Core.Tests.Fixtures\n\nfunc (self int32) Twice6743() int32 -> self * 2\n\n" +
                "func Run() {\n    let v int32? = 7\n    " +
                statement +
                "\n}"
        )
    }

    /// Issue #6743: a boxing receiver still applies to `int?`, as in C#. This guards the
    /// accepted shape; main already bound it the same way.
    @Fact
    func BoxingReceiver_OnNullableReceiver_Binds() {
        AssertBindsWithoutErrors(
            "package Probe\nimport GSharp.Core.Tests.Fixtures\n\nfunc Run() {\n    let v int32? = 7\n    let text string = v.Describe6743()\n}"
        )
    }

    /// Issue #6743: the change is limited to `T?` on `T`. Implicit receiver conversions
    /// that C# allows (array covariance, implicit numeric and nullable widening) still
    /// bind through an imported extension.
    @Theory
    @InlineData("let a []string = []string{\"x\"}\n    let k string = a.Kind6743()")
    @InlineData("let n int32 = 7\n    let w int64? = n.Widen6743()")
    @InlineData("let n int32? = 7\n    let w int64? = n.Widen6743()")
    func ImplicitReceiverConversions_StillBind(statement string) {
        AssertBindsWithoutErrors(
            "package Probe\nimport GSharp.Core.Tests.Fixtures\n\nfunc Run() {\n    " + statement + "\n}"
        )
    }

    /// Issue #6743: an unconstrained `this T` infers `T` from the real receiver type
    /// `int32?`, as in C#, so the result can be compared with nil. Main inferred `int32`
    /// from the unwrapped receiver, which threw on nil.
    @Fact
    func GenericReceiver_OnNullableReceiver_InfersNullableType() {
        AssertBindsWithoutErrors(
            "package Probe\nimport GSharp.Core.Tests.Fixtures\n\nfunc Run() {\n    let v int32? = nil\n    let same = v.Echo6743()\n    let isNil bool = same == nil\n}"
        )
    }

    @Fact
    func UnknownExtensionName_OnNullableReceiver_StillReportsError() {
        const source = `package Probe
import GSharp.Core.Tests.Fixtures

func Run() {
    let v int32? = 7
    let missing = v.NoSuchExtension3673("missing")
}`
        Assert.Contains(BindDiagnostics(source), (d Diagnostic) -> d.IsError)
    }

    shared {
        private func AssertRejected(source string, id string) {
            let diagnostics = BindDiagnostics(source)
            Assert.True(
                diagnostics.Any((d Diagnostic) -> d.IsError && d.Id == id),
                string.Join("\n", diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
        }

        private func AssertBindsWithoutErrors(source string) -> Assert.DoesNotContain(
            BindDiagnostics(source),
            (d Diagnostic) -> d.IsError
        )

        private func BindDiagnostics(source string) ImmutableArray[Diagnostic] {
            // Load the test assembly (which carries the issue #3673 fixture) plus
            // the BCL through a MetadataLoadContext, matching how the migrated
            // Extensions.Tests app sees Gsharp.Extensions.dll.
            let paths List[string] = List[string]{typeof(Issue3673NullableReceiverExtensions).Assembly.Location}
            if AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") is string tpa && !string.IsNullOrEmpty(tpa) {
                paths.AddRange(
                    tpa.Split(Path.PathSeparator).Where((p string) -> !string.IsNullOrWhiteSpace(p) && File.Exists(p))
                )
            }
            using let resolver = ReferenceResolver.WithReferences(paths.Distinct(StringComparer.OrdinalIgnoreCase))
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let globalScope = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree), resolver)
            let program = Binder.BindProgram(globalScope, resolver)
            return globalScope.Diagnostics.AddRange(program.Diagnostics)
        }
    }
}
