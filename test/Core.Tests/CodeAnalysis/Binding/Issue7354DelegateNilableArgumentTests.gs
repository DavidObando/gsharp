// <copyright file="Issue7354DelegateNilableArgumentTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import System
import System.Collections.Immutable
import System.Linq
import Xunit

/// Issue #7354: a call through a CLR delegate value rejects a nilable argument at a non-nil parameter.
class Issue7354DelegateNilableArgumentTests {
    @Theory
    @InlineData("func F(h Func[string, int32], x string?) int32 -> h(x)")
    @InlineData("func F(h Func[string, int32], x string?) int32 -> h.Invoke(x)")
    @InlineData("func F(h Func[string, int32]?, x string?) int32? -> h?.Invoke(x)")
    @InlineData("func F(h Func[string, int32]?, x string?) int32? -> h?(x)")
    @InlineData("func F(h Action[string], x string?) { h(x) }")
    @InlineData("func F(h Predicate[string], x string?) bool -> h(x)")
    @InlineData("func F(h Func[string, string, int32], x string?) int32 -> h(\"a\", x)")
    @InlineData("func F(h Func[string, int32], x string?) int32 -> h(arg: x)")
    @InlineData("func F(h []Func[string, int32], x string?) int32 -> h[0](x)")
    @InlineData("class C { var H Func[string, int32] }\nfunc F(c C, x string?) int32 -> c.H(x)")
    func NilableArgumentReportsGs0155(declaration string) {
        let source = "import System\n" + declaration
        let diagnostic = Assert.Single(Errors(source))
        Assert.Equal("GS0155", diagnostic.Id)
        Assert.Equal(source.Split('\n').Length, diagnostic.Location.StartLine + 1)
    }

    @Fact
    func NilableParameterAndNarrowedArgumentCompile() {
        Assert.Empty(Errors(`import System
import System.Collections.Generic
func A(h Func[string?, int32], x string?) int32 -> h(x)
func B[T class](h Func[T?, int32], x T?) int32 -> h(x)
func C(h Func[List[string?], int32], x List[string?]) int32 -> h(x)
func D(h Func[string, int32], x string?) int32 {
    if x != nil {
        return h(x)
    }
    return h(x!!)
}`))
    }

    @Fact
    func ImportedDelegatesKeepTheirStatedNullability() {
        const librarySource = `using System;
namespace Issue7354.Library;

#nullable disable
public delegate int Oblivious(string value);

public static class Legacy
{
    public static Func<string, int> Function => value => 0;
    public static Oblivious Named => value => 0;
}

#nullable enable
public delegate int Strict(string value);

public delegate int Lenient(string? value);

public static class Annotated
{
    public static Func<string, int> Function => value => 0;
    public static Func<string?, int> NilableFunction => value => 0;
    public static Strict Named => value => 0;
    public static Lenient NilableNamed => value => 0;
}`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let diagnostics = Errors(`import Issue7354.Library
func A(x string?) int32 -> Legacy.Function(x)
func B(x string?) int32 -> Legacy.Named(x)
func C(h Oblivious, x string?) int32 -> h.Invoke(x)
func D(x string?) int32 -> Annotated.NilableFunction(x)
func E(x string?) int32 -> Annotated.NilableNamed(x)
func F(x string?) int32 -> Annotated.Function(x)
func G(x string?) int32 -> Annotated.Named(x)
func H(h Strict, x string?) int32 -> h.Invoke(x)`, resolver)
        Assert.Equal([]string{"GS0155", "GS0155", "GS0155"}, diagnostics.Select((d Diagnostic) -> d.Id))
        Assert.Equal([]int32{7, 8, 9}, diagnostics.Select((d Diagnostic) -> d.Location.StartLine + 1).Order())
    }

    @Fact
    func TupleElementDelegatesKeepTheirElementNullability() {
        const librarySource = `#nullable enable
using System;
namespace Issue7354.Tuples;

public static class Source
{
    public static ValueTuple<Func<string?, int>, int> Nilable => (value => 0, 1);
    public static (Func<string?, int> First, int Count) Named => (value => 0, 1);
    public static (int Count, (Func<string?, int>, int) Inner) Nested => (1, (value => 0, 1));
    public static ValueTuple<Func<string, int>, int> Strict => (value => 0, 1);
}`
        using let library = CSharpFixture(librarySource)
        using let resolver = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let diagnostics = Errors(`import Issue7354.Tuples
func A(x string?) int32 -> Source.Nilable.Item1(x)
func B(x string?) int32 -> Source.Named.Item1(x)
func C(x string?) int32 -> Source.Nested.Item2.Item1(x)
func D(x string?) int32? -> Source.Nilable.Item1?(x)
func E(x string?) int32 {
    let pair = (Source.Nilable.Item1, 1)
    return pair.Item1(x)
}
func F(x string?) int32 -> Source.Strict.Item1(x)`, resolver)
        let diagnostic = Assert.Single(diagnostics)
        Assert.Equal("GS0155", diagnostic.Id)
        Assert.Equal(10, diagnostic.Location.StartLine + 1)
    }

    shared {
        private func Errors(source string) ImmutableArray[Diagnostic] {
            using let resolver = ReferenceResolver.Default()
            return Errors(source, resolver)
        }

        private func Errors(source string, resolver ReferenceResolver) ImmutableArray[Diagnostic] {
            let compilation = Compilation(resolver, SyntaxTree.Parse(SourceText.From(source))){
                Nullability = NullabilityMode.PlatformTypes
            }
            return compilation
                .GlobalScope
                .Diagnostics
                .AddRange(compilation.BoundProgram.Diagnostics)
                .Where((d Diagnostic) -> d.IsError)
                .ToImmutableArray()
        }
    }
}
